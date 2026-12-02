import geojsonvt from 'geojson-vt'
import { fromGeojsonVt } from 'vt-pbf'
import { findShareBySlug } from './sharing-db'
import { readPrivateBlob } from './private-blob'
import { loadLocalMap } from './local-map'
import { activitiesToGeoData } from './activities'
import { deserializeActivities } from './activities-serialize'
import { preparePublicPreview, type PublicSnapshot } from './public-render'

const PUBLIC_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
}
interface Asset {
  payload: PublicSnapshot
  preview: PublicSnapshot
  routeIndex?: ReturnType<typeof geojsonvt>
  estimatedBytes: number
  expires: number
  generatedTiles: number
  /** Encoded tiles in least-recently-used order, keyed `z/x/y`. */
  tiles: Map<string, Uint8Array>
  tileBytes: number
}
// Internal immutable-path cache, NOT an access/slug cache. Every response has a
// live authorization gate, including hits. Bound estimated retained heap.
const cache = new Map<string, Asset>()
const localAssets = new WeakMap<PublicSnapshot, Asset>()
const pending = new Map<string, Promise<Asset>>()
const LIMIT = 96 * 1024 * 1024
const TILE_CACHE_LIMIT = 8 * 1024 * 1024
function prepare(payload: PublicSnapshot, size: number): Asset {
  if (!Array.isArray(payload.activities) || payload.version !== 1) throw new Error('invalid_snapshot')
  const preview = size * 8 <= LIMIT ? preparePublicPreview(payload.activities) : undefined
  return {
    payload,
    preview: { version: 1, updatedAt: payload.updatedAt, activities: preview ?? payload.activities },
    estimatedBytes: size * 8,
    expires: Date.now() + 60_000,
    generatedTiles: 0,
    tiles: new Map(),
    tileBytes: 0,
  }
}
/** Evicts the oldest snapshots, never `keep`, until snapshots plus their encoded tiles fit. */
function trimCache(keep: Asset) {
  let total = 0
  for (const asset of cache.values()) total += asset.estimatedBytes + asset.tileBytes
  for (const [key, asset] of cache) {
    if (total <= LIMIT) break
    if (asset === keep) continue
    total -= asset.estimatedBytes + asset.tileBytes
    cache.delete(key)
  }
}
async function assetFor(path: string): Promise<{ asset: Asset; fromCache: boolean }> {
  const now = Date.now()
  for (const [key, value] of cache) if (value.expires <= now) cache.delete(key)
  const hit = cache.get(path)
  if (hit) return { asset: hit, fromCache: true }
  const existing = pending.get(path)
  if (existing) return { asset: await existing, fromCache: false }
  // Avoid accumulating arbitrary numbers of in-flight snapshot downloads.
  if (pending.size >= 4) throw new Error('render_busy')
  const request = (async () => {
    const raw = await readPrivateBlob(path, 32 * 1024 * 1024)
    const asset = prepare(JSON.parse(raw.toString('utf8')), raw.byteLength)
    if (asset.estimatedBytes <= LIMIT) {
      cache.set(path, asset)
      trimCache(asset)
    }
    return asset
  })().finally(() => pending.delete(path))
  pending.set(path, request)
  return { asset: await request, fromCache: false }
}
const TILE_OPTIONS = { maxZoom: 16, indexMaxZoom: 5, indexMaxPoints: 50_000, tolerance: 2, buffer: 256 }
type Opened = { asset: Asset; local: boolean; revision: string; current: () => Promise<boolean> }
async function open(slug: string, revision: string | null): Promise<Opened | number> {
  const local = await loadLocalMap(slug)
  const row = local ? null : await findShareBySlug(slug)
  if (!local && !row?.snapshot_path) return 404
  const current = local ? 'local' : row!.revision
  if (revision !== null && revision !== current) return 404
  if (local) {
    const hit = localAssets.get(local)
    const asset = hit && hit.expires > Date.now() ? hit : prepare(local, JSON.stringify(local).length)
    localAssets.set(local, asset)
    return { asset, local: true, revision: current, current: async () => true }
  }
  const { asset, fromCache } = await assetFor(row!.snapshot_path!)
  return {
    asset,
    local: false,
    revision: current,
    // Recheck after storage I/O so revocation/reassignment during the wait fails closed.
    // Warm in-memory cache hits already passed the live findShareBySlug gate above.
    current: async () => {
      if (fromCache) return true
      const now = await findShareBySlug(slug)
      return (
        !!now &&
        now.athlete_id === row!.athlete_id &&
        now.revision === row!.revision &&
        now.snapshot_path === row!.snapshot_path
      )
    },
  }
}
/** Full-resolution activities behind the same live gate as the map, or the status to fail with. */
export async function publicActivities(slug: string): Promise<PublicSnapshot['activities'] | number> {
  try {
    const opened = await open(slug, null)
    if (typeof opened === 'number') return opened
    return (await opened.current()) ? opened.asset.payload.activities : 404
  } catch {
    return 503
  }
}
export async function servePublicRender(slug: string, query: URLSearchParams): Promise<Response> {
  try {
    const tile = query.get('tile')
    const numbers = tile?.split('/').map(Number)
    if (
      numbers &&
      (numbers.length !== 3 ||
        numbers.some((n) => !Number.isInteger(n)) ||
        numbers[0] < 0 ||
        numbers[0] > 16 ||
        numbers[1] < 0 ||
        numbers[2] < 0 ||
        numbers[1] >= 2 ** numbers[0] ||
        numbers[2] >= 2 ** numbers[0])
    )
      return new Response(null, { status: 400, headers: PUBLIC_HEADERS })
    const opened = await open(slug, query.get('revision'))
    if (typeof opened === 'number') return new Response(null, { status: opened, headers: PUBLIC_HEADERS })
    const { asset, local, revision } = opened

    let body: string | Uint8Array
    let contentType = 'application/json'
    if (numbers) {
      if (asset.estimatedBytes > LIMIT) throw new Error('snapshot_too_large')
      // Tiles are no-store so revocation is immediate, which makes this the only tile cache.
      const key = numbers.join('/')
      let encoded = asset.tiles.get(key)
      if (encoded) asset.tiles.delete(key)
      else {
        // geojson-vt retains every tile it generates; rebuild periodically to bound it.
        if (++asset.generatedTiles > 256) {
          asset.routeIndex = undefined
          asset.generatedTiles = 1
        }
        asset.routeIndex ??= geojsonvt(
          activitiesToGeoData(deserializeActivities(asset.payload.activities)),
          TILE_OPTIONS,
        )
        const result = asset.routeIndex.getTile(numbers[0], numbers[1], numbers[2])
        // @types/vt-pbf incorrectly describes values as indexes rather than tiles.
        encoded = result
          ? fromGeojsonVt({ routes: result } as unknown as Parameters<typeof fromGeojsonVt>[0], { version: 2 })
          : new Uint8Array()
        asset.tileBytes += encoded.byteLength
        for (const [oldest, tile] of asset.tiles) {
          if (asset.tileBytes <= TILE_CACHE_LIMIT) break
          asset.tiles.delete(oldest)
          asset.tileBytes -= tile.byteLength
        }
      }
      if (encoded.byteLength <= TILE_CACHE_LIMIT) asset.tiles.set(key, encoded)
      else asset.tileBytes -= encoded.byteLength
      if (!local) trimCache(asset)
      body = encoded
      contentType = 'application/vnd.mapbox-vector-tile'
    } else {
      const tiled = asset.preview.activities !== asset.payload.activities
      const base = `/api/maps/${encodeURIComponent(slug)}?revision=${encodeURIComponent(revision)}&tile={z}/{x}/{y}`
      body = JSON.stringify({
        ...asset.preview,
        ...(tiled
          ? {
              tiles: base,
              fullUrl: `/api/maps/${encodeURIComponent(slug)}?view=full&revision=${encodeURIComponent(revision)}`,
            }
          : {}),
      })
    }
    if (!(await opened.current())) return new Response(null, { status: 404, headers: PUBLIC_HEADERS })
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
    let offset = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) controller.close()
        else {
          controller.enqueue(bytes.subarray(offset, offset + 64 * 1024))
          offset += 64 * 1024
        }
      },
    })
    return new Response(stream, {
      headers: { ...PUBLIC_HEADERS, 'Content-Type': contentType },
    })
  } catch {
    return new Response(null, { status: 503, headers: PUBLIC_HEADERS })
  }
}
