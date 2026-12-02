import { type NextRequest, NextResponse } from 'next/server'
import { authenticateAthlete, enforceRateLimit, isAccessToken, jsonError, readJsonBody } from '@/lib/api'
import { getActivityVersionInfo } from '@/lib/activity-sync-db'
import { webhookSubscriptionId } from '@/lib/strava-webhook-config'
import { athleteIdForJson } from '@/lib/strava-id'

export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  const limited = enforceRateLimit(req, 'activities-status', { windowMs: 60_000, max: 30 })
  if (limited) return limited
  const body = await readJsonBody<{ accessToken?: unknown }>(req)
  if (!isAccessToken(body?.accessToken)) return jsonError('missing_access_token')
  const auth = await authenticateAthlete(body.accessToken)
  if (!auth.ok) return jsonError(auth.error, auth.status)
  const webhooksActive = webhookSubscriptionId() !== null
  let version: string | null = null
  let fullSyncVersion: string | undefined
  try {
    const info = await getActivityVersionInfo(auth.athlete.athleteId)
    version = info.version
    if (webhooksActive) fullSyncVersion = info.fullSyncVersion
  } catch {
    // Missing tracking metadata must trigger a sync, never validate a stale cache.
  }
  return NextResponse.json(
    athleteIdForJson({
      athleteId: auth.athlete.athleteId,
      version,
      webhooksActive,
      ...(fullSyncVersion !== undefined ? { fullSyncVersion } : {}),
    }),
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
}
