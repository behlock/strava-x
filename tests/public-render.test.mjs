import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs } from './load-ts.mjs'
const { preparePublicPreview } = loadTs('src/lib/public-render.ts')
const { boundsOf } = loadTs('src/lib/geo-utils.ts')
const route = (n = 100_001) => ({
  id: 'one',
  type: 'running',
  distance: 1,
  elevationGain: 0,
  date: '2026-01-01',
  feature: {
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      coordinates: Array.from({ length: n }, (_, i) => [-0.1 + Math.sin(i) * 0.01, 51.5 + Math.cos(i) * 0.01]),
    },
  },
})
const row = { athlete_id: 1, revision: 'a', snapshot_path: 'private/a', active: true }
function server({
  payload = { version: 1, activities: [route(5)] },
  onRead = () => {},
  readRow = async () => row,
  mocks = {},
} = {}) {
  let reads = 0
  const { servePublicRender, publicActivities } = loadTs('src/lib/public-render-server.ts', {
    './sharing-db': { findShareBySlug: readRow },
    './local-map': { loadLocalMap: async () => null },
    './sharing-storage': {
      readPrivateSnapshot: async () => {
        reads++
        onRead()
        return { statusCode: 200, stream: new Blob([JSON.stringify(payload)]).stream() }
      },
    },
    ...mocks,
  })
  return {
    serve: (query = 'view=render') => servePublicRender('owner', new URLSearchParams(query)),
    full: () => publicActivities('owner'),
    reads: () => reads,
  }
}
test('small libraries keep full geometry; large previews retain framing extrema and navigation midpoint', () => {
  assert.equal(preparePublicPreview([route(10)]), undefined)
  const original = route(),
    preview = preparePublicPreview([original])[0]
  assert.ok(preview.feature.geometry.coordinates.length < 45)
  assert.deepEqual(boundsOf(preview.feature.geometry.coordinates), boundsOf(original.feature.geometry.coordinates))
  assert.deepEqual(preview.feature.geometry.coordinates[0], original.feature.geometry.coordinates[0])
  assert.deepEqual(
    preview.navigationCoordinate,
    original.feature.geometry.coordinates[Math.floor(original.feature.geometry.coordinates.length / 2)],
  )
  assert.ok(
    preview.feature.geometry.coordinates.includes(
      original.feature.geometry.coordinates[Math.floor(original.feature.geometry.coordinates.length / 2)],
    ),
  )
})
test('immutable storage is reused, but live access is checked on every cache hit', async () => {
  let live = row
  const s = server({ readRow: async () => live })
  assert.equal((await s.serve()).status, 200)
  assert.equal((await s.serve()).status, 200)
  assert.equal(s.reads(), 1)
  live = null
  const revoked = await s.serve()
  assert.equal(revoked.status, 404)
  assert.equal(revoked.headers.get('cache-control'), 'private, no-store, max-age=0')
})
test('revocation or reassignment during render preparation fails closed', async () => {
  for (const replacement of [
    null,
    { ...row, athlete_id: 2 },
    { ...row, revision: 'b' },
    { ...row, snapshot_path: 'private/b' },
  ]) {
    let live = row
    const s = server({
      readRow: async () => live,
      onRead: () => {
        live = replacement
      },
    })
    assert.equal((await s.serve()).status, 404)
  }
})
test('tiles retain route metadata, reject invalid coordinates and cannot serve old revisions', async () => {
  const s = server()
  assert.equal((await s.serve('tile=12/2046/1362&revision=old')).status, 404)
  assert.equal(s.reads(), 0)
  assert.equal((await s.serve('tile=17/0/0')).status, 400)
  assert.equal((await s.serve('tile=1/2/0')).status, 400)
  const response = await s.serve('tile=12/2046/1362&revision=a')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/vnd.mapbox-vector-tile')
  assert.equal(response.headers.get('vercel-cdn-cache-control'), 'no-store')
  const { VectorTile } = await import('@mapbox/vector-tile')
  const { default: Pbf } = await import('pbf')
  const tile = new VectorTile(new Pbf(new Uint8Array(await response.arrayBuffer())))
  assert.equal(tile.layers.routes.feature(0).properties.id, 'one')
  assert.equal(tile.layers.routes.feature(0).properties.type, 'running')
})
test('repeat tiles skip geojson-vt; the index rebuilds only after 256 newly generated tiles', async () => {
  const { default: geojsonvt } = await import('geojson-vt')
  let builds = 0,
    generated = 0
  const counting = (data, options) => {
    builds++
    const index = geojsonvt(data, options)
    return { getTile: (...args) => (generated++, index.getTile(...args)) }
  }
  const s = server({ mocks: { 'geojson-vt': { __esModule: true, default: counting } } })
  const response = await s.serve('tile=12/2046/1362')
  assert.equal(response.status, 200)
  const first = new Uint8Array(await response.arrayBuffer())
  assert.ok(first.byteLength > 0)
  for (let i = 0; i < 300; i++) await s.serve('tile=12/2046/1362')
  assert.deepEqual(new Uint8Array(await (await s.serve('tile=12/2046/1362')).arrayBuffer()), first)
  assert.equal(generated, 1)
  assert.equal(builds, 1)
  for (let x = 0; x < 256; x++) await s.serve(`tile=16/${x}/0`)
  assert.equal(generated, 257)
  assert.equal(builds, 2)
  assert.equal(s.reads(), 1)
})

test('large manifests bind full precision comparisons to the same published revision as the tiles', async () => {
  let live = row
  const activities = [route()]
  const s = server({ payload: { version: 1, activities }, readRow: async () => live })
  const manifest = await (await s.serve()).json()
  assert.ok(manifest.tiles)
  assert.equal(manifest.heatTiles, undefined)
  assert.ok(manifest.fullUrl.endsWith('view=full&revision=a'))
  assert.ok(manifest.activities[0].feature.geometry.coordinates.length < 45)
  const query = new URL(manifest.fullUrl, 'http://localhost').search.slice(1)
  live = { ...row, revision: 'b' }
  assert.equal((await s.serve(query)).status, 404)
})
test('server-side previews get full geometry from the shared cache behind the same live gate', async () => {
  let live = row
  const activities = [route()]
  const s = server({ payload: { version: 1, activities }, readRow: async () => live })
  assert.equal((await s.full())[0].feature.geometry.coordinates.length, 100_001)
  assert.ok((await (await s.serve()).json()).activities[0].feature.geometry.coordinates.length < 45)
  assert.equal(s.reads(), 1)
  live = null
  assert.equal(await s.full(), 404)
  for (const replacement of [null, { ...row, revision: 'b' }]) {
    live = row
    const racing = server({
      readRow: async () => live,
      onRead: () => {
        live = replacement
      },
    })
    assert.equal(await racing.full(), 404)
  }
  assert.equal(await server({ readRow: async () => Promise.reject(new Error('down')) }).full(), 503)
})
test('snapshot preparation bounds concurrent downloads while cached maps stay available', async () => {
  const releases = []
  const { servePublicRender } = loadTs('src/lib/public-render-server.ts', {
    './sharing-db': { findShareBySlug: async (slug) => ({ ...row, snapshot_path: `private/${slug}` }) },
    './local-map': { loadLocalMap: async () => null },
    './sharing-storage': {
      readPrivateSnapshot: async (path, signal) => {
        assert.ok(signal instanceof AbortSignal)
        if (path !== 'private/cached') await new Promise((resolve) => releases.push(resolve))
        return { statusCode: 200, stream: new Blob([JSON.stringify({ version: 1, activities: [] })]).stream() }
      },
    },
  })
  const query = new URLSearchParams('view=render')
  assert.equal((await servePublicRender('cached', query)).status, 200)
  const inFlight = Array.from({ length: 4 }, (_, i) => servePublicRender(`pending-${i}`, query))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(releases.length, 4)
  assert.equal((await servePublicRender('overflow', query)).status, 503)
  assert.equal((await servePublicRender('cached', query)).status, 200)
  releases.forEach((release) => release())
  assert.ok((await Promise.all(inFlight)).every((response) => response.status === 200))
})
