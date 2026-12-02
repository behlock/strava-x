import { type NextRequest } from 'next/server'
import { authenticateAthlete, enforceRateLimit, isAccessToken, jsonError, readJsonBody } from '@/lib/api'
import { serializeActivities } from '@/lib/activities-serialize'
import { ensureShare, shareState } from '@/lib/sharing-db'
import { canonicalSnapshot, publicActivities, type ShareState, type VerifiedSnapshot } from '@/lib/share-snapshot'
import { digest, signProof } from '@/lib/sharing-proof'
import { fetchActivitiesById, fetchAllActivities } from '@/lib/strava'
import type { Activity } from '@/models/activity'
import type { ActivitySyncEvent, ActivitySyncResult } from '@/lib/activity-sync-stream'
import { createdActivitiesSince, getActivityVersionInfo } from '@/lib/activity-sync-db'
import { athleteIdForJson } from '@/lib/strava-id'

export const runtime = 'nodejs'
export const maxDuration = 300

// Beyond this, per-activity lookups cost more Strava quota than one full sync.
const MAX_CREATED_LOOKUPS = 50

function syncResultForJson<T extends Omit<ActivitySyncResult, 'activities'>>(
  result: T,
  omitSnapshotActivities = false,
) {
  // The stream already carries every activity; the client rebuilds snapshot.activities from batches.
  const snapshot =
    result.snapshot && omitSnapshotActivities ? { ...result.snapshot, activities: undefined } : result.snapshot
  return {
    ...athleteIdForJson(result),
    share: result.share ? athleteIdForJson(result.share) : null,
    snapshot: snapshot ? athleteIdForJson(snapshot) : null,
  }
}

/** Nothing is committed until every Strava page has succeeded. */
export async function POST(req: NextRequest) {
  const limited = enforceRateLimit(req, 'activities-sync', { windowMs: 60_000, max: 6 })
  if (limited) return limited
  const body = await readJsonBody<{ accessToken?: unknown; after?: unknown; since?: unknown }>(req)
  if (!isAccessToken(body?.accessToken)) return jsonError('missing_access_token')
  const accessToken = body.accessToken
  const incremental =
    typeof body.after === 'number' &&
    Number.isFinite(body.after) &&
    body.after > 0 &&
    typeof body.since === 'string' &&
    /^\w{1,32}:\d{1,18}$/.test(body.since)
      ? { after: Math.floor(body.after), since: body.since }
      : undefined
  const auth = await authenticateAthlete(accessToken)
  if (!auth.ok) return jsonError(auth.error, auth.status)
  if (req.headers.get('Accept')?.includes('application/x-ndjson')) {
    const abort = new AbortController()
    const signal = AbortSignal.any([req.signal, abort.signal])
    let cancelled = false
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: ActivitySyncEvent) => {
          const wire =
            event.type === 'start'
              ? athleteIdForJson(event)
              : event.type === 'complete'
                ? { ...event, result: syncResultForJson(event.result, true) }
                : event
          controller.enqueue(encoder.encode(JSON.stringify(wire) + '\n'))
        }
        try {
          send({ type: 'start', athleteId: auth.athlete.athleteId })
          const result = await syncLibrary(accessToken, auth.athlete.athleteId, signal, incremental, (batch) => {
            signal.throwIfAborted()
            send({ type: 'batch', activities: serializeActivities(batch) })
          })
          signal.throwIfAborted()
          const { activities, ...metadata } = result
          send({ type: 'complete', result: metadata, count: activities.length })
        } catch (error) {
          if (!cancelled) send({ type: 'error', error: syncErrorCode(error) })
        } finally {
          if (!cancelled) controller.close()
        }
      },
      cancel() {
        cancelled = true
        abort.abort()
      },
    })
    // Next.js strips Content-Encoding from route responses. Return plain JSON;
    // no-transform keeps intermediaries from buffering the progressive batches.
    return new Response(stream, {
      headers: {
        'Content-Type': 'application/x-ndjson',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      },
    })
  }
  try {
    const result = await syncLibrary(accessToken, auth.athlete.athleteId, req.signal, incremental)
    const json = JSON.stringify(syncResultForJson(result))
    // Keep large libraries streamed; the HTTP server owns transport compression.
    const stream = new Blob([json]).stream()
    return new Response(stream, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
    })
  } catch (error) {
    return jsonError(syncErrorCode(error), 502)
  }
}

function syncErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  return ['strava_unauthorized', 'strava_rate_limited', 'strava_library_too_large'].includes(code)
    ? code
    : 'sync_failed'
}

async function syncLibrary(
  accessToken: string,
  athleteId: string,
  signal: AbortSignal,
  requested?: { after: number; since: string },
  onBatch?: (batch: Activity[]) => void,
): Promise<ActivitySyncResult> {
  const info = await getActivityVersionInfo(athleteId).catch(() => null)
  const version = info?.version ?? null
  // Any doubt about which activities were created since the cache means a full sync: a newer
  // delete or edit (possibly after the client's status poll), a new subscription, or a lookup error.
  const [prefix, seq] = requested?.since.split(':') ?? []
  const comparable = info && seq && prefix === info.version.split(':')[0] && BigInt(seq) >= BigInt(info.fullSyncVersion)
  const created = comparable ? await createdActivitiesSince(athleteId, seq).catch(() => null) : null
  const after = created && created.length <= MAX_CREATED_LOOKUPS ? requested!.after : undefined
  // Capture the revision BEFORE fetching, not after: a concurrent stop or
  // rename must invalidate this sync, even if the activity download is slow.
  let share: ShareState | null = null
  try {
    share = shareState(await ensureShare(athleteId))
  } catch {
    // Personal sync can proceed, but no public proof is issued without a revision.
  }
  const byId = new Map<string, Activity>()
  await fetchAllActivities(accessToken, {
    signal,
    after,
    onBatch: (batch) => {
      for (const activity of batch) byId.set(activity.id, activity)
      onBatch?.(batch)
    },
  })
  if (after !== undefined) {
    // Late or back-dated uploads start before `after`; fetch only those the pages missed.
    const missing = created!.filter((id) => !byId.has(`strava-${id}`))
    const late = await fetchActivitiesById(accessToken, missing, signal)
    for (const activity of late) byId.set(activity.id, activity)
    if (late.length) onBatch?.(late)
  }
  const activities = [...byId.values()]
  let snapshot: VerifiedSnapshot | null = null
  // Only a complete library fetch can mint a signed publication proof.
  if (share && after === undefined) {
    try {
      const publicSnapshot = publicActivities(activities)
      const canonical = canonicalSnapshot(publicSnapshot)
      if (Buffer.byteLength(canonical) <= 25 * 1024 * 1024) {
        const fingerprint = digest(canonical)
        const expiresAt = Date.now() + 10 * 60_000
        const proof = signProof(
          'snapshot',
          athleteIdForJson({ athleteId: share.athleteId, revision: share.revision, fingerprint, policy: 1 }),
          expiresAt,
        )
        snapshot = {
          activities: publicSnapshot,
          proof,
          fingerprint,
          athleteId: share.athleteId,
          revision: share.revision,
          expiresAt,
        }
      }
    } catch {
      // Sharing validation/configuration must not discard a complete personal sync.
    }
  }
  return {
    athleteId,
    activities: serializeActivities(activities),
    share,
    snapshot,
    sync: { version, syncedAt: Date.now(), fingerprint: snapshot?.fingerprint ?? null },
    incremental: after !== undefined,
  }
}
