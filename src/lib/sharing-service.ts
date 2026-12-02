import { topRunningCity } from './top-running-city'
import { renderMapThumbnail } from './map-thumbnail'
import type { ShareRow, ShareWrite } from './sharing-db'
import { parseCanonicalSnapshot } from './share-snapshot'
import { digest, readProof, type SnapshotProof } from './sharing-proof'
import { normalizeStravaId } from './strava-id'
import type { SerializedActivity } from './activities-serialize'

export class SharingError extends Error {
  constructor(code: string) {
    super(code)
  }
}
export interface SharingStore {
  read: (athleteId: string) => Promise<ShareRow>
  commit: (expected: ShareRow, next: ShareWrite) => Promise<ShareRow | null>
  upload: (athleteId: string, body: string) => Promise<string>
  uploadThumbnail: (athleteId: string, svg: string) => Promise<string>
  discard: (path: string) => Promise<void>
}
interface Mutation {
  athleteId: string
  displayName: string | null
  revision: string
  action: 'create' | 'update' | 'rename' | 'stop'
  slug?: string
  activities?: unknown
  proof?: unknown
}
function existingValues(row: ShareRow): ShareWrite {
  return {
    slug: row.slug,
    active: row.active,
    displayName: row.athlete_display_name,
    snapshotPath: row.snapshot_path,
    thumbnailPath: row.thumbnail_path,
    fingerprint: row.fingerprint,
    activityCount: row.activity_count,
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
    topCity: row.top_city ?? null,
  }
}

/** A thumbnail upload failure only disables the thumbnail fast path; the snapshot is authoritative. */
export async function writeSnapshotFiles(
  store: Pick<SharingStore, 'upload' | 'uploadThumbnail'>,
  athleteId: string,
  snapshot: { canonical: string; activities: SerializedActivity[]; fingerprint: string },
) {
  const topCity = await topRunningCity(snapshot.activities)
  const updatedAt = new Date().toISOString()
  const body = `{"version":1,"updatedAt":${JSON.stringify(updatedAt)},"activities":${snapshot.canonical}}`
  const [snapshotPath, thumbnailPath] = await Promise.all([
    store.upload(athleteId, body),
    store.uploadThumbnail(athleteId, renderMapThumbnail(snapshot.activities, false)).catch(() => null),
  ])
  return {
    snapshotPath,
    thumbnailPath,
    fingerprint: snapshot.fingerprint,
    topCity,
    updatedAt,
    activityCount: snapshot.activities.length,
    sizeBytes: Buffer.byteLength(body),
  }
}

export async function mutateShare(store: SharingStore, input: Mutation): Promise<ShareRow> {
  if (input.action === 'create' && !input.slug) throw new SharingError('invalid_slug')
  const current = await store.read(input.athleteId)
  if (current.revision !== input.revision) throw new SharingError('publication_changed')
  const next = existingValues(current)
  if (input.action === 'stop') {
    Object.assign(next, {
      active: false,
      slug: null,
      snapshotPath: null,
      thumbnailPath: null,
      fingerprint: null,
      activityCount: 0,
      sizeBytes: 0,
      topCity: null,
    })
  } else if (input.action === 'rename') {
    if (!current.active || !input.slug) throw new SharingError('publication_changed')
    next.slug = input.slug
  } else {
    if (input.action === 'update' && !current.active) throw new SharingError('publication_changed')
    if (input.action === 'create' && current.active) throw new SharingError('publication_changed')
    const proof = readProof<SnapshotProof>('snapshot', input.proof)
    // Existing signed proofs may contain safe numeric IDs. Normalize only after
    // verifying the signature; unsafe numbers must never authorize an account.
    if (
      !proof ||
      proof.policy !== 1 ||
      normalizeStravaId(proof.athleteId) !== input.athleteId ||
      proof.revision !== current.revision
    ) {
      throw new SharingError('sync_required')
    }
    // The signed hash alone proves an unchanged update; don't retransmit or
    // reserialize a large library just to confirm that nothing changed.
    if (current.active && current.snapshot_path && current.fingerprint === proof.fingerprint) {
      const saved = await store.commit(current, next)
      if (!saved) throw new SharingError('publication_changed')
      return saved
    }
    const { canonical, activities } = parseCanonicalSnapshot(input.activities)
    if (Buffer.byteLength(canonical) > 25 * 1024 * 1024) throw new SharingError('payload_too_large')
    const fingerprint = digest(canonical)
    if (proof.fingerprint !== fingerprint) throw new SharingError('invalid_snapshot')
    const { snapshotPath, thumbnailPath, ...files } = await writeSnapshotFiles(store, input.athleteId, {
      canonical,
      activities,
      fingerprint,
    })
    Object.assign(next, files, {
      active: true,
      slug: input.action === 'update' ? current.slug : input.slug,
      snapshotPath,
      thumbnailPath,
      displayName: input.displayName,
    })
    try {
      const saved = await store.commit(current, next)
      if (!saved) throw new SharingError('publication_changed')
      return saved
    } catch (error) {
      // Only a definite rejected CAS can discard immediately. On an ambiguous
      // DB/network failure the write may have committed; keep the private file.
      if (error instanceof SharingError || (error as { code?: string })?.code === '23505') {
        await store.discard(snapshotPath).catch(() => {})
        if (thumbnailPath) await store.discard(thumbnailPath).catch(() => {})
      }
      throw error
    }
  }
  const saved = await store.commit(current, next)
  if (!saved) throw new SharingError('publication_changed')
  return saved
}
