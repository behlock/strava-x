import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { loadTs } from './load-ts.mjs'

const socket = process.env.SHARING_TEST_PG_SOCKET
const exec = promisify(execFile)
// This suite deliberately accepts only our disposable Unix socket, never a
// database URL or ambient POSTGRES_URL (which may be production credentials).
if (socket && !/^\/tmp\/strava-sharing-pg\.[a-zA-Z0-9]+$/.test(socket))
  throw new Error('Use a disposable test database socket')
const literal = (value) =>
  Array.isArray(value)
    ? `ARRAY[${value.map(literal).join(',')}]::text[]`
    : value == null
      ? 'NULL'
      : typeof value === 'boolean'
        ? String(value)
        : "'" + String(value).replaceAll("'", "''") + "'"
async function query(sql) {
  const result = await exec('psql', [
    '-X',
    '-q',
    '-A',
    '-t',
    '-v',
    'ON_ERROR_STOP=1',
    '-h',
    socket,
    '-p',
    '55439',
    '-U',
    'sharing_test',
    '-d',
    'postgres',
    '-c',
    sql,
  ])
  return (
    result.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      // Mirror the driver's int8-as-text behavior when psql returns row_to_json.
      .map((line) =>
        JSON.parse(line, (_key, value, context) =>
          typeof value === 'number' && !Number.isSafeInteger(value) ? context.source : value,
        ),
      )
  )
}
const sql = async (parts, ...values) => {
  let text = parts.reduce((out, part, index) => out + part + (index < values.length ? literal(values[index]) : ''), '')
  text = text
    .replace('SELECT slug FROM map_shares', "SELECT json_build_object('slug',slug) FROM map_shares")
    .replace(
      'SELECT version, full_sync_version FROM athlete_activity_versions',
      "SELECT json_build_object('version',version,'full_sync_version',full_sync_version) FROM athlete_activity_versions",
    )
    .replace(
      'RETURNING version, full_sync_version',
      "RETURNING json_build_object('version',version,'full_sync_version',full_sync_version)",
    )
    .replace(
      'SELECT snapshot_path, revision::text AS revision, active FROM stopped',
      "SELECT json_build_object('snapshot_path',snapshot_path,'revision',revision::text,'active',active) FROM stopped",
    )
    .replace(
      'SELECT activity_id FROM athlete_created_activities',
      "SELECT json_build_object('activity_id',activity_id) FROM athlete_created_activities",
    )
    .replace('SELECT * FROM changed', 'SELECT row_to_json(changed) FROM changed')
    .replaceAll('SELECT * FROM map_shares', 'SELECT row_to_json(map_shares) FROM map_shares')
    .replace(
      'SELECT pathname, store FROM sharing_blob_cleanup',
      'SELECT row_to_json(sharing_blob_cleanup) FROM sharing_blob_cleanup',
    )
  return query(text)
}
const db = loadTs('src/lib/sharing-db.ts', { '@neondatabase/serverless': { neon: () => sql } })
const syncDb = loadTs('src/lib/activity-sync-db.ts', { '@neondatabase/serverless': { neon: () => sql } })
const write = (slug, path) => ({
  slug,
  active: true,
  displayName: 'Test',
  snapshotPath: path,
  thumbnailPath: null,
  fingerprint: path,
  activityCount: 1,
  sizeBytes: 10,
  updatedAt: '2026-10-25T12:00:00Z',
})

test(
  'real Postgres: migration quarantine, competing CAS, tombstone, slug uniqueness, cleanup queue',
  { skip: !socket },
  async () => {
    await query('DROP TABLE IF EXISTS sharing_blob_cleanup, map_shares, published_maps CASCADE')
    await query(readFileSync('db/001_published_maps.sql', 'utf8'))
    await query(
      "INSERT INTO published_maps (slug,athlete_id,blob_url,blob_pathname,activity_count,size_bytes) VALUES ('legacy',1,'https://example.invalid/legacy.json','published/1/legacy.json',1,1)",
    )
    await query(readFileSync('db/003_safe_sharing.sql', 'utf8'))
    await query(readFileSync('db/006_map_gallery.sql', 'utf8'))
    await query(readFileSync('db/007_map_share_thumbnails.sql', 'utf8'))
    const legacy = await db.findShareBySlug('legacy')
    assert.equal(legacy.snapshot_path, null)
    assert.equal((await db.cleanupCandidates())[0].store, 'legacy')
    const initial = await db.ensureShare(2)
    const results = await Promise.all([
      db.compareAndSwapShare(initial, write('second', 'path-a')),
      db.compareAndSwapShare(initial, write('second', 'path-b')),
    ])
    assert.equal(results.filter(Boolean).length, 1)
    const winner = results.find(Boolean)
    assert.equal(winner.revision, '1')
    const other = await db.ensureShare(3)
    await assert.rejects(db.compareAndSwapShare(other, write('second', 'path-c')), /duplicate key/)
    const stopped = await db.compareAndSwapShare(winner, {
      ...write(null, null),
      active: false,
      fingerprint: null,
      activityCount: 0,
      sizeBytes: 0,
    })
    assert.equal(stopped.revision, '2')
    assert.equal(await db.findShareBySlug('second'), null)
    assert.equal(await db.compareAndSwapShare(winner, write('second', 'stale')), null)
    const queued = await db.cleanupCandidates()
    assert(queued.some((item) => item.pathname === winner.snapshot_path && item.store === 'private'))
    await db.queueBlobCleanup('orphan')
    await db.queueBlobCleanup('orphan')
    assert.equal((await db.cleanupCandidates()).filter((item) => item.pathname === 'orphan').length, 1)
    await db.acknowledgeCleanup('orphan')
    assert(!(await db.cleanupCandidates()).some((item) => item.pathname === 'orphan'))
    // A stopped address is available to someone else; its former owner cannot
    // recreate it using a request captured before stopping.
    assert(await db.compareAndSwapShare(other, write('second', 'path-c')))
    assert.equal(await db.compareAndSwapShare(winner, write('second', 'late')), null)

    await query('DROP TABLE IF EXISTS athlete_activity_versions, athlete_created_activities')
    await query(readFileSync('db/004_activity_sync_versions.sql', 'utf8'))
    await query(readFileSync('db/008_activity_full_sync.sql', 'utf8'))
    assert.equal((await syncDb.getActivityVersionInfo(2)).version, 'poll:0')
    await syncDb.recordActivityChange(2, 'event-a', false)
    assert.equal((await syncDb.getActivityVersionInfo(2)).version, 'poll:1')
    await syncDb.recordActivityChange(2, 'event-a', false)
    assert.equal((await syncDb.getActivityVersionInfo(2)).version, 'poll:1')
    await syncDb.recordActivityChange(2, 'event-b', false)
    assert.equal((await syncDb.getActivityVersionInfo(2)).version, 'poll:2')
    assert.equal((await syncDb.getActivityVersionInfo(4)).version, 'poll:0')
    // Revocation also covers published users who have not used the new cache yet.
    await syncDb.recordActivityChange(3, 'revoked', true)
    assert.equal(await db.findShareBySlug('second'), null)
    assert((await db.cleanupCandidates()).some((item) => item.pathname === 'path-c'))
    const pending = await db.ensureShare(5)
    await syncDb.recordActivityChange(5, 'revoked-before-publish', true)
    const revoked = await db.ensureShare(5)
    assert.equal(revoked.revision, '1')
    assert.equal(await db.compareAndSwapShare(pending, write('pending', 'pending-path')), null)
    await syncDb.recordActivityChange(5, 'revoked-before-publish', true)
    assert.equal((await db.ensureShare(5)).revision, revoked.revision)
    const racing = await db.ensureShare(6)
    const [, published] = await Promise.all([
      syncDb.recordActivityChange(6, 'revoked-during-publish', true),
      db.compareAndSwapShare(racing, write('racing', 'racing-path')),
    ])
    assert.equal(await db.findShareBySlug('racing'), null)
    if (published) assert((await db.cleanupCandidates()).some((item) => item.pathname === 'racing-path'))

    const fresh = await db.ensureShare(7)
    const visible = await db.compareAndSwapShare(fresh, write('deletion-test', 'before-deletion'))
    await syncDb.recordActivityChange(7, 'activity-deleted', false, true)
    const invalidated = await db.findShareBySlug('deletion-test')
    assert.equal(invalidated.active, true)
    assert.equal(invalidated.snapshot_path, null)
    assert.equal(invalidated.fingerprint, null)
    assert.notEqual(invalidated.revision, visible.revision)
    assert.equal(await db.compareAndSwapShare(visible, write('deletion-test', 'stale-proof')), null)
    assert((await db.cleanupCandidates()).some((item) => item.pathname === 'before-deletion'))
    await syncDb.recordActivityChange(7, 'activity-deleted', false, true)
    assert.equal((await db.ensureShare(7)).revision, invalidated.revision)
    assert(await db.compareAndSwapShare(invalidated, write('deletion-test', 'verified-new-snapshot')))

    // Exercise the actual PostgreSQL selection and array parameters, not just SQL shape.
    assert.equal(await db.randomPublishedMap(null), 'deletion-test')
    assert.equal(await db.randomPublishedMap(null, [], 'deletion-test'), null)
    assert.equal(await db.randomPublishedMap('deletion-test', ['deletion-test']), 'deletion-test')
    await db.compareAndSwapShare(await db.ensureShare(8), write('explore-second', 'explore-second-path'))
    await db.compareAndSwapShare(await db.ensureShare(9), write('explore-third', 'explore-third-path'))
    assert.equal(await db.randomPublishedMap('explore-second', [], 'deletion-test'), 'explore-third')
    assert.equal(await db.randomPublishedMap('explore-second', ['explore-third'], 'deletion-test'), 'explore-third')
    assert.equal(await db.randomPublishedMap('deletion-test', ['deletion-test', 'explore-second']), 'explore-third')
    assert.notEqual(
      await db.randomPublishedMap('deletion-test', ['deletion-test', 'explore-second', 'explore-third']),
      'deletion-test',
    )

    const cleanupMigration = readFileSync('db/005_drop_legacy_published_maps.sql', 'utf8')
    await query('DELETE FROM map_shares WHERE athlete_id=1')
    await assert.rejects(query(cleanupMigration), /accounts missing from map_shares/)
    await db.ensureShare(1)
    const sharesBeforeDrop = await query('SELECT row_to_json(map_shares) FROM map_shares ORDER BY athlete_id')
    const cleanupBeforeDrop = await db.cleanupCandidates()
    await query(cleanupMigration)
    assert.deepEqual(
      await query("SELECT json_build_object('exists', to_regclass('public.published_maps') IS NOT NULL)"),
      [{ exists: false }],
    )
    assert.deepEqual(
      await query('SELECT row_to_json(map_shares) FROM map_shares ORDER BY athlete_id'),
      sharesBeforeDrop,
    )
    assert.deepEqual(await db.cleanupCandidates(), cleanupBeforeDrop)
    await query(cleanupMigration)

    // Both IDs round to the same JavaScript Number; all SQL and app boundaries
    // must preserve their independent ownership, revisions, and invalidation.
    const firstId = '9007199254740992',
      secondId = '9007199254740993',
      maxId = '9223372036854775807'
    const first = await db.ensureShare(firstId)
    const second = await db.ensureShare(secondId)
    assert.equal(first.athlete_id, firstId)
    assert.equal(second.athlete_id, secondId)
    assert.equal((await db.ensureShare(maxId)).athlete_id, maxId)
    await db.compareAndSwapShare(first, write('large-first', 'large-first-path'))
    await db.compareAndSwapShare(second, write('large-second', 'large-second-path'))
    assert.equal((await db.findShareBySlug('large-first')).athlete_id, firstId)
    assert.equal((await db.findShareBySlug('large-second')).athlete_id, secondId)
    assert.equal((await syncDb.getActivityVersionInfo(firstId)).version, 'poll:0')
    assert.equal((await syncDb.getActivityVersionInfo(secondId)).version, 'poll:0')
    await syncDb.recordActivityChange(firstId, 'large-delete', false, true)
    assert.equal((await syncDb.getActivityVersionInfo(firstId)).version, 'poll:1')
    assert.equal((await syncDb.getActivityVersionInfo(secondId)).version, 'poll:0')
    assert.equal((await db.findShareBySlug('large-first')).snapshot_path, null)
    assert.equal((await db.findShareBySlug('large-second')).snapshot_path, 'large-second-path')
    await syncDb.recordActivityChange(firstId, 'large-delete', false, true)
    assert.equal((await db.ensureShare(firstId)).revision, '2')
    await syncDb.recordActivityChange(secondId, 'large-revocation', true)
    assert.equal(await db.findShareBySlug('large-second'), null)

    // A scrubbed delete fails closed now and hands the dropped file to the deferred rebuild.
    const run = { id: 'strava-1', type: 'running', date: '2026-10-27', distance: 5, elevationGain: 1, feature: null }
    const ride = { ...run, id: 'strava-2', type: 'cycling' }
    const blobs = new Map([['scrub-before', JSON.stringify({ version: 1, activities: [run, ride] })]])
    const rebuildDb = loadTs('src/lib/activity-sync-db.ts', {
      '@neondatabase/serverless': { neon: () => sql },
      './private-blob': { readPrivateBlob: async (path) => Buffer.from(blobs.get(path)) },
      './sharing-storage': {
        writePrivateSnapshot: async (_id, body) => (blobs.set('scrub-after', body), 'scrub-after'),
        writePrivateThumbnail: async () => 'scrub-after-thumb',
      },
    })
    const scrubbable = await db.compareAndSwapShare(await db.ensureShare(10), write('scrub-test', 'scrub-before'))
    const scrub = { scrubActivityId: 'strava-1' }
    const dropped = await syncDb.recordActivityChange(10, 'scrub-delete', false, true, scrub)
    assert.deepEqual(dropped, { snapshotPath: 'scrub-before', revision: String(BigInt(scrubbable.revision) + 1n) })
    assert.equal((await db.findShareBySlug('scrub-test')).snapshot_path, null)
    assert(!(await db.cleanupCandidates()).some((item) => item.pathname === 'scrub-before'))
    assert.equal(await syncDb.recordActivityChange(10, 'scrub-delete', false, true, scrub), null, 'Strava retry')
    await rebuildDb.rebuildWithoutActivity(10, 'strava-1', dropped)
    const rebuilt = await db.findShareBySlug('scrub-test')
    assert.equal(rebuilt.snapshot_path, 'scrub-after')
    assert.equal(rebuilt.thumbnail_path, 'scrub-after-thumb')
    assert.equal(rebuilt.activity_count, 1)
    assert.deepEqual(
      JSON.parse(blobs.get('scrub-after')).activities.map((activity) => activity.id),
      ['strava-2'],
    )
    assert((await db.cleanupCandidates()).some((item) => item.pathname === 'scrub-before'))
    // A stale rebuild (the share changed since the drop) leaves the newer state alone.
    await rebuildDb.rebuildWithoutActivity(10, 'strava-2', dropped)
    assert.equal((await db.findShareBySlug('scrub-test')).snapshot_path, 'scrub-after')
    // Webhooks for unknown athletes create neither shares nor versions.
    assert.equal(await syncDb.recordActivityChange(11, 'unknown-athlete', false, true, scrub), null)
    assert.deepEqual(await query("SELECT json_build_object('n', count(*)) FROM map_shares WHERE athlete_id=11"), [
      { n: 0 },
    ])

    // Creates allow incremental syncs and are fetched by ID; anything else forces a full sync.
    const create = (id) => ({ changeKind: 'create', createdActivityId: id })
    await syncDb.getActivityVersionInfo(12)
    await syncDb.recordActivityChange(12, 'create-a', false, false, create('111'))
    await syncDb.recordActivityChange(12, 'create-b', false, false, create('222'))
    assert.deepEqual(await syncDb.getActivityVersionInfo(12), { version: 'poll:2', fullSyncVersion: '0' })
    assert.deepEqual(await syncDb.createdActivitiesSince(12, '0'), ['111', '222'])
    assert.deepEqual(await syncDb.createdActivitiesSince(12, '1'), ['222'])
    await syncDb.recordActivityChange(12, 'update-c', false, false)
    assert.deepEqual(await syncDb.getActivityVersionInfo(12), { version: 'poll:3', fullSyncVersion: '3' })
    await query("UPDATE athlete_created_activities SET created_at=now()-interval '26 hours' WHERE activity_id='111'")
    await syncDb.recordActivityChange(12, 'create-d', false, false, create('333'))
    assert.deepEqual(await syncDb.createdActivitiesSince(12, '0'), ['222', '333'], 'prunes past reconciliation')
  },
)
