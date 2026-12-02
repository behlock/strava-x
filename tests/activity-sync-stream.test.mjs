import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs } from './load-ts.mjs'

const { readActivitySync } = loadTs('src/lib/activity-sync-stream.ts')
const start = { type: 'start', athleteId: 7 }
const batch = (activities) => ({ type: 'batch', activities })
const complete = (count = 1) => ({
  type: 'complete',
  count,
  result: { athleteId: 7, snapshot: null, share: null, sync: { version: '1', syncedAt: 123 } },
})
const activity = { id: 'one', type: 'running', date: '2026-10-27', name: 'café' }
const encoder = new TextEncoder()
function response(events, fragmented = false) {
  const bytes = encoder.encode(events.map((event) => JSON.stringify(event)).join('\n') + '\n')
  return new Response(
    new ReadableStream({
      start(controller) {
        if (fragmented) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        else controller.enqueue(bytes)
        controller.close()
      },
    }),
    { headers: { 'Content-Type': 'application/x-ndjson' } },
  )
}
const signal = () => new AbortController().signal

test('incremental decoder handles split UTF-8 and lines and deduplicates repeated activities', async () => {
  const previews = []
  const updated = { ...activity, type: 'walking' }
  const result = await readActivitySync(
    response([start, batch([activity]), batch([updated]), complete()], true),
    signal(),
    (id, activities) => previews.push({ id, activities }),
  )
  assert.equal(previews.length, 2)
  assert.equal(previews[0].id, '7')
  assert.equal(previews[0].activities[0].name, 'café')
  assert.deepEqual(result.activities, [updated])
})

test('truncation, errors, identity changes, and mismatched counts never return a completed library', async () => {
  for (const events of [
    [start, batch([activity])],
    [start, batch([activity]), { type: 'error', error: 'strava_unauthorized' }],
    [start, { ...start, athleteId: 8 }, batch([activity]), complete()],
    [start, batch([activity]), { ...complete(), result: { ...complete().result, athleteId: 8 } }],
    [start, batch([activity]), complete(2)],
    [start, batch([activity]), complete(), batch([activity])],
  ])
    await assert.rejects(readActivitySync(response(events), signal(), () => {}))
})

test('cancellation stops a blocked stream and cannot commit partial activity data', async () => {
  let cancelled = false
  const controller = new AbortController()
  const body = new ReadableStream({
    start(stream) {
      stream.enqueue(encoder.encode(JSON.stringify(start) + '\n' + JSON.stringify(batch([activity])) + '\n'))
    },
    cancel() {
      cancelled = true
    },
  })
  await assert.rejects(
    readActivitySync(
      new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } }),
      controller.signal,
      () => controller.abort(),
    ),
    { name: 'AbortError' },
  )
  await new Promise(setImmediate)
  assert.equal(cancelled, true)
})

test('a completed empty library replaces history; buffered JSON is rejected', async () => {
  const empty = await readActivitySync(response([start, complete(0)]), signal(), () => assert.fail())
  assert.deepEqual(empty.activities, [])
  await assert.rejects(
    readActivitySync(Response.json(empty), signal(), () => assert.fail()),
    /sync_failed/,
  )
})

test('streamed large IDs stay exact through sharing metadata and account guards', async () => {
  const athleteId = '9223372036854775807'
  const metadata = {
    ...complete().result,
    athleteId,
    share: { athleteId, revision: '1' },
    snapshot: { athleteId, revision: '1' },
  }
  const result = await readActivitySync(
    response([{ type: 'start', athleteId }, batch([activity]), { type: 'complete', count: 1, result: metadata }], true),
    signal(),
    (id) => assert.equal(id, athleteId),
  )
  assert.equal(result.athleteId, athleteId)
  assert.equal(result.snapshot.athleteId, athleteId)
  assert.equal(result.share.athleteId, athleteId)
  for (const field of ['share', 'snapshot']) {
    const bad = { ...metadata, [field]: { ...metadata[field], athleteId: '9223372036854775806' } }
    await assert.rejects(
      readActivitySync(
        response([{ type: 'start', athleteId }, batch([activity]), { type: 'complete', count: 1, result: bad }]),
        signal(),
        () => {},
      ),
      /sync_failed/,
    )
  }
  for (const athleteId of [0, '0', '1e3', Number.MAX_SAFE_INTEGER + 1, '9223372036854775808'])
    await assert.rejects(readActivitySync(response([{ type: 'start', athleteId }]), signal(), () => {}))
})

test('streamed complete reconstructs snapshot activities locally when omitted from the wire', async () => {
  const fullActivity = {
    id: 'strava-1',
    type: 'running',
    date: '2026-10-27T08:30:00.000Z',
    distance: 5,
    elevationGain: 42,
    feature: null,
  }
  const result = await readActivitySync(
    response([
      start,
      batch([fullActivity]),
      {
        type: 'complete',
        count: 1,
        result: {
          athleteId: 7,
          share: { athleteId: 7, slug: 'owner', revision: '1', fingerprint: null },
          snapshot: {
            athleteId: 7,
            revision: '1',
            proof: 'signed.proof',
            fingerprint: 'abc',
            expiresAt: 9999999999999,
          },
          sync: { version: '1', syncedAt: 123, fingerprint: 'abc' },
        },
      },
    ]),
    signal(),
    () => {},
  )
  assert.equal(result.snapshot.activities.length, 1)
  assert.equal(result.snapshot.activities[0].id, 'strava-1')
  assert.equal(result.snapshot.activities[0].date, '2026-10-27')
})

test('client-rebuilt snapshot matches the fingerprint the server signed', async () => {
  const { serializeActivities } = loadTs('src/lib/activities-serialize.ts')
  const { canonicalSnapshot, publicActivities } = loadTs('src/lib/share-snapshot.ts')
  const { digest } = loadTs('src/lib/sharing-proof.ts')
  const line = {
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: [
        [-122.4, 37.7],
        [-122.41, 37.71],
      ],
    },
  }
  const late = {
    id: 'strava-9',
    name: 'Late upload',
    type: 'cycling',
    date: new Date('2026-10-27T23:59:59.999Z'),
    distance: 30.5,
    elevationGain: 0,
    feature: { ...line, properties: { private: 'dropped' } },
    polyline: 'dropped',
  }
  const early = { ...late, id: 'strava-10', date: new Date('2026-10-26T00:00:00Z'), feature: null }
  const library = [late, early]
  const fingerprint = digest(canonicalSnapshot(publicActivities(library)))
  const result = await readActivitySync(
    response([
      start,
      batch(serializeActivities([early])),
      batch(serializeActivities([{ ...late, name: 'stale' }])),
      batch(serializeActivities([late])),
      {
        type: 'complete',
        count: 2,
        result: {
          athleteId: 7,
          share: { athleteId: 7, slug: 'owner', revision: '1', fingerprint: null },
          snapshot: { athleteId: 7, revision: '1', proof: 'signed.proof', fingerprint, expiresAt: 9999999999999 },
          sync: { version: '1', syncedAt: 123, fingerprint },
        },
      },
    ]),
    signal(),
    () => {},
  )
  assert.equal(digest(canonicalSnapshot(result.snapshot.activities)), fingerprint)
})
