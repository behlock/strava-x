import { renderMapThumbnail, rethemeMapThumbnail } from './map-thumbnail'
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
  thumbnail?: Partial<Record<'light' | 'dark', string>>
  routeIndex?: ReturnType<typeof geojsonvt>
  estimatedBytes: number
  expires: number
  generatedTiles: number
  /** Encoded tiles in least-recently-used order, keyed `z/x/y`. */
  tiles: Map<string, Uint8Array>
  tileBytes: number
}
interface CachedThumbnail {
  svg: string
  estimatedBytes: number
  expires: number
}
// Internal immutable-path caches, NOT access/slug caches. Every response has a
// live authorization gate, including hits. Bound estimated retained heap.
const cache = new Map<string, Asset>()
const localAssets = new WeakMap<PublicSnapshot, Asset>()
const pending = new Map<string, Promise<Asset>>()
const thumbnailCache = new Map<string, CachedThumbnail>()
const pendingThumbnails = new Map<string, Promise<string>>()
const LIMIT = 96 * 1024 * 1024
const THUMBNAIL_CACHE_LIMIT = 16 * 1024 * 1024
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024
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
async function thumbnailFor(path: string): Promise<{ svg: string; fromCache: boolean }> {
  const now = Date.now()
  for (const [key, value] of thumbnailCache) if (value.expires <= now) thumbnailCache.delete(key)
  const hit = thumbnailCache.get(path)
  if (hit) return { svg: hit.svg, fromCache: true }
  const existing = pendingThumbnails.get(path)
  if (existing) return { svg: await existing, fromCache: false }
  if (pendingThumbnails.size >= 8) throw new Error('render_busy')
  const request = (async () => {
    const raw = await readPrivateBlob(path, THUMBNAIL_MAX_BYTES)
    const svg = raw.toString('utf8')
    const estimatedBytes = raw.byteLength * 2
    if (estimatedBytes <= THUMBNAIL_CACHE_LIMIT) {
      let total = [...thumbnailCache.values()].reduce((n, entry) => n + entry.estimatedBytes, 0)
      while (thumbnailCache.size && total + estimatedBytes > THUMBNAIL_CACHE_LIMIT) {
        const key = thumbnailCache.keys().next().value!
        total -= thumbnailCache.get(key)!.estimatedBytes
        thumbnailCache.delete(key)
      }
      thumbnailCache.set(path, { svg, estimatedBytes, expires: Date.now() + 60_000 })
    }
    return svg
  })().finally(() => pendingThumbnails.delete(path))
  pendingThumbnails.set(path, request)
  return { svg: await request, fromCache: false }
}
const TILE_OPTIONS = { maxZoom: 16, indexMaxZoom: 5, indexMaxPoints: 50_000, tolerance: 2, buffer: 256 }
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
    const dark = query.get('theme') === 'dark'
    const local = await loadLocalMap(slug)
    const row = local ? null : await findShareBySlug(slug)
    if (!local && !row?.snapshot_path) return new Response(null, { status: 404, headers: PUBLIC_HEADERS })
    const revision = local ? 'local' : row!.revision
    if (query.has('revision') && query.get('revision') !== revision)
      return new Response(null, { status: 404, headers: PUBLIC_HEADERS })

    let body: string | Uint8Array | undefined
    let contentType = 'application/json'
    let performedStorageIo = false

    // Fast path: serve the pre-rendered SVG without downloading the full snapshot.
    // A missing or corrupt file falls back to rendering; overload must not, since that costs more.
    if (query.get('view') === 'thumbnail' && !local && row?.thumbnail_path) {
      const stored = await thumbnailFor(row.thumbnail_path).catch((error: Error) => {
        if (error.message === 'render_busy') throw error
        performedStorageIo = true
        return null
      })
      if (stored) {
        performedStorageIo = !stored.fromCache
        body = rethemeMapThumbnail(stored.svg, dark)
        contentType = 'image/svg+xml'
      }
    }
    if (body === undefined) {
      let asset: Asset
      if (local) {
        const hit = localAssets.get(local)
        asset = hit && hit.expires > Date.now() ? hit : prepare(local, JSON.stringify(local).length)
        localAssets.set(local, asset)
      } else {
        const loaded = await assetFor(row!.snapshot_path!)
        asset = loaded.asset
        performedStorageIo = !loaded.fromCache
      }
      if (query.get('view') === 'thumbnail') {
        const theme = dark ? 'dark' : 'light'
        asset.thumbnail ??= {}
        asset.thumbnail[theme] ??= renderMapThumbnail(asset.payload.activities, dark)
        body = asset.thumbnail[theme]!
        contentType = 'image/svg+xml'
      } else if (numbers) {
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
    }
    // Recheck after storage I/O so revocation/reassignment during the wait fails closed.
    // Warm in-memory cache hits already passed the live findShareBySlug gate above.
    if (!local && performedStorageIo) {
      const current = await findShareBySlug(slug)
      if (
        !current ||
        current.athlete_id !== row!.athlete_id ||
        current.revision !== row!.revision ||
        current.snapshot_path !== row!.snapshot_path ||
        current.thumbnail_path !== row!.thumbnail_path
      )
        return new Response(null, { status: 404, headers: PUBLIC_HEADERS })
    }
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
