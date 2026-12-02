import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { loadTs } from './load-ts.mjs'

const { renderRoutePreview } = loadTs('src/lib/map-preview.ts')
const line = (coordinates) => ({ id: 'a', feature: { geometry: { coordinates } } })
const home = [
  [-0.1, 51.5],
  [-0.11, 51.51],
]

test('previews frame the busiest area and skip empty, malformed or distant routes', () => {
  assert.equal(renderRoutePreview([], 1200, 630), null)
  assert.equal(renderRoutePreview([line([[NaN, Infinity]]), { id: 'b', feature: null }], 1200, 630), null)
  const svg = renderRoutePreview(
    [
      line(home),
      line(home),
      line([
        [139.7, 35.7],
        [139.71, 35.71],
      ]),
    ],
    1200,
    630,
  )
  assert.match(svg, /^<svg[^>]+width="1200" height="630"/)
  assert.equal(svg.match(/<path /g).length, 2, 'the distant single trip is outside the window')
  assert.doesNotMatch(svg, /NaN|Infinity/)
})

test('the Open Graph image follows public map access, so a stopped share stops serving', async () => {
  const { ImageResponse } = createRequire(import.meta.url)('next/og')
  let render = () => 404,
    renders = 0
  const { default: Image } = loadTs('src/app/[slug]/opengraph-image.tsx', {
    '@/lib/public-render-server': { publicActivities: async (slug) => render(slug) },
    'next/og': {
      ImageResponse: class extends ImageResponse {
        constructor(...args) {
          super(...args)
          renders++
        }
      },
    },
  })
  const image = (slug) => Image({ params: Promise.resolve({ slug }) })
  const missing = await image('owner')
  assert.equal(missing.status, 404)
  assert.match(missing.headers.get('cache-control'), /no-store/)
  assert.equal((await image('API')).status, 404, 'reserved slugs never reach storage')
  const snapshot = [line(home)]
  render = (slug) => (slug === 'owner' || slug === 'renamed' ? snapshot : 404)
  const served = await image('owner')
  assert.equal(served.status, 200)
  assert.equal(served.headers.get('content-type'), 'image/png')
  assert.match(served.headers.get('cache-control'), /no-store/)
  const png = new Uint8Array(await served.arrayBuffer())
  assert.deepEqual([...png.slice(1, 4)], [0x50, 0x4e, 0x47])
  assert.deepEqual(new Uint8Array(await (await image('owner')).arrayBuffer()), png)
  assert.equal(renders, 1, 'repeat hits on the same snapshot reuse the PNG')
  assert.equal((await image('renamed')).status, 200)
  assert.equal(renders, 2, 'the slug is drawn into the image, so a rename re-renders')
  render = () => 404
  assert.equal((await image('owner')).status, 404, 'a cached PNG never outlives the share')
})
