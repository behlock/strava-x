import { neon } from '@neondatabase/serverless'
import { readPrivateBlob } from './private-blob'
import { parseCanonicalSnapshot } from './share-snapshot'
import { compareAndSwapShare, findShareByAthlete, queueBlobCleanup } from './sharing-db'
import { digest } from './sharing-proof'
import { writeSnapshotFiles } from './sharing-service'
import { writePrivateSnapshot, writePrivateThumbnail } from './sharing-storage'
import { webhookSubscriptionId } from './strava-webhook-config'

const sql = () => neon(process.env.POSTGRES_URL || process.env.DATABASE_URL || '')

export interface ActivitySyncVersionInfo {
  version: string
  fullSyncVersion: string
}

export async function getActivityVersionInfo(athleteId: string): Promise<ActivitySyncVersionInfo> {
  const db = sql()
  const existing =
    await db`SELECT version, full_sync_version FROM athlete_activity_versions WHERE athlete_id=${athleteId}`
  const rows = existing[0]
    ? existing
    : await db`
        INSERT INTO athlete_activity_versions (athlete_id) VALUES (${athleteId})
        ON CONFLICT (athlete_id) DO UPDATE SET athlete_id=EXCLUDED.athlete_id RETURNING version, full_sync_version
      `
  const prefix = webhookSubscriptionId() ?? 'poll'
  return { version: `${prefix}:${rows[0].version}`, fullSyncVersion: String(rows[0].full_sync_version) }
}

/** Activities created by webhook after `sinceVersion`, including late uploads that `after` cannot see. */
export async function createdActivitiesSince(athleteId: string, sinceVersion: string): Promise<string[]> {
  const rows = await sql()`
    SELECT activity_id FROM athlete_created_activities
    WHERE athlete_id=${athleteId} AND version > ${sinceVersion}::bigint
    ORDER BY version
  `
  return rows.map((row) => String(row.activity_id))
}

export interface ActivityChangeOptions {
  changeKind?: 'create' | 'full'
  /** Strava object ID of a created activity. */
  createdActivityId?: string
  /** App activity ID to remove from a live snapshot instead of leaving the map unpublished. */
  scrubActivityId?: string
}

export interface DroppedSnapshot {
  snapshotPath: string
  revision: string
}

/**
 * Bumps the athlete's version and fails closed on deletes/privacy changes by dropping the live snapshot.
 * Returns the dropped snapshot when the caller should rebuild it without `scrubActivityId`; that file is
 * then not queued for cleanup until `rebuildWithoutActivity` is done with it.
 */
export async function recordActivityChange(
  athleteId: string,
  eventKey: string,
  revoked: boolean,
  invalidateSnapshot = false,
  options?: ActivityChangeOptions,
): Promise<DroppedSnapshot | null> {
  const dropSnapshot = revoked || invalidateSnapshot
  const keepSnapshotFile = !revoked && invalidateSnapshot && Boolean(options?.scrubActivityId)
  const needsFull = revoked || options?.changeKind !== 'create'
  const createdActivityId = options?.changeKind === 'create' ? (options.createdActivityId ?? null) : null
  const rows = await sql()`
    WITH changed AS (
      INSERT INTO athlete_activity_versions (athlete_id, version, full_sync_version, last_event_key)
      SELECT ${athleteId}, 1, CASE WHEN ${needsFull} THEN 1 ELSE 0 END, ${eventKey}
      WHERE EXISTS (SELECT 1 FROM athlete_activity_versions WHERE athlete_id=${athleteId})
         OR EXISTS (SELECT 1 FROM map_shares WHERE athlete_id=${athleteId})
      ON CONFLICT (athlete_id) DO UPDATE
      SET version=athlete_activity_versions.version+1,
          full_sync_version=CASE WHEN ${needsFull} THEN athlete_activity_versions.version+1 ELSE athlete_activity_versions.full_sync_version END,
          last_event_key=EXCLUDED.last_event_key
      WHERE athlete_activity_versions.last_event_key IS DISTINCT FROM EXCLUDED.last_event_key
      RETURNING athlete_id, version
    ), created AS (
      INSERT INTO athlete_created_activities (athlete_id, activity_id, version)
      SELECT athlete_id, ${createdActivityId}::text, version FROM changed WHERE ${createdActivityId}::text IS NOT NULL
      ON CONFLICT (athlete_id, activity_id) DO UPDATE SET version=EXCLUDED.version, created_at=now()
    ), pruned AS (
      DELETE FROM athlete_created_activities
      WHERE athlete_id IN (SELECT athlete_id FROM changed) AND created_at < now() - interval '25 hours'
    ), locked AS (
      SELECT athlete_id, snapshot_path, thumbnail_path FROM map_shares
      WHERE athlete_id IN (SELECT athlete_id FROM changed) AND ${dropSnapshot}
      FOR UPDATE
    ), stopped AS (
      UPDATE map_shares AS shares SET active=CASE WHEN ${revoked} THEN false ELSE shares.active END,
        revision=revision+1, snapshot_path=NULL, thumbnail_path=NULL,
        fingerprint=NULL, activity_count=0, size_bytes=0, updated_at=NULL
      FROM locked WHERE shares.athlete_id=locked.athlete_id
      RETURNING locked.snapshot_path, locked.thumbnail_path, shares.revision, shares.active
    ), cleanup_snapshot AS (
      INSERT INTO sharing_blob_cleanup (pathname, store)
      SELECT snapshot_path, 'private' FROM stopped WHERE snapshot_path IS NOT NULL AND NOT ${keepSnapshotFile}
      ON CONFLICT DO NOTHING
    ), cleanup_thumbnail AS (
      INSERT INTO sharing_blob_cleanup (pathname, store)
      SELECT thumbnail_path, 'private' FROM stopped WHERE thumbnail_path IS NOT NULL
      ON CONFLICT DO NOTHING
    )
    SELECT snapshot_path, revision::text AS revision, active FROM stopped
  `
  const row = rows[0] as { snapshot_path: string | null; revision: string; active: boolean } | undefined
  return keepSnapshotFile && row?.active && row.snapshot_path
    ? { snapshotPath: row.snapshot_path, revision: String(row.revision) }
    : null
}

/**
 * Runs after the webhook response: republishes the dropped snapshot without one activity.
 * Any publish, stop or scrub in the meantime wins. On failure the map stays unpublished
 * until the owner's next full sync, exactly as if no rebuild were attempted.
 */
export async function rebuildWithoutActivity(
  athleteId: string,
  activityId: string,
  dropped: DroppedSnapshot,
): Promise<void> {
  try {
    const current = await findShareByAthlete(athleteId)
    if (!current?.active || current.snapshot_path || current.revision !== dropped.revision) return
    const raw = await readPrivateBlob(dropped.snapshotPath, 32 * 1024 * 1024)
    const payload = JSON.parse(raw.toString('utf8')) as { version?: number; activities?: unknown }
    if (payload.version !== 1 || !Array.isArray(payload.activities)) return
    const { canonical, activities } = parseCanonicalSnapshot(
      payload.activities.filter(
        (entry) => !(entry && typeof entry === 'object' && (entry as { id?: unknown }).id === activityId),
      ),
    )
    const files = await writeSnapshotFiles(
      { upload: writePrivateSnapshot, uploadThumbnail: writePrivateThumbnail },
      athleteId,
      { canonical, activities, fingerprint: digest(canonical) },
    )
    const saved = await compareAndSwapShare(current, {
      ...files,
      slug: current.slug,
      active: true,
      displayName: current.athlete_display_name,
    })
    if (!saved) {
      await queueBlobCleanup(files.snapshotPath).catch(() => {})
      if (files.thumbnailPath) await queueBlobCleanup(files.thumbnailPath).catch(() => {})
    }
  } catch {
    // Fail closed: leave the map unpublished.
  } finally {
    await queueBlobCleanup(dropped.snapshotPath).catch(() => {})
  }
}
