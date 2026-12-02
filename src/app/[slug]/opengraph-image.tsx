import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ImageResponse } from 'next/og'
import type { SerializedActivity } from '@/lib/activities-serialize'
import { renderRoutePreview } from '@/lib/map-preview'
import { publicActivities } from '@/lib/public-render-server'
import { SITE_NAME } from '@/lib/site'
import { validateSlug } from '@/lib/slug'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const alt = 'Map of Strava routes'
export const size = { width: 1200, height: 630 }
export const contentType = 'image/png'

// Same access gate, snapshot cache and download cap as the map; a stopped share stops serving at once.
const headers = { 'Cache-Control': 'private, no-store, max-age=0', 'CDN-Cache-Control': 'no-store' }
const font = readFile(join(process.cwd(), 'assets/JetBrainsMono-Regular.ttf'))
// PNGs are freed with their cached snapshot; access is still checked live on every request.
const rendered = new WeakMap<object, { slug: string; png: Promise<ArrayBuffer> }>()

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const checked = validateSlug((await params).slug)
  if (!checked.ok) return new Response(null, { status: 404, headers })
  const activities = await publicActivities(checked.slug)
  if (typeof activities === 'number') return new Response(null, { status: activities, headers })
  let entry = rendered.get(activities)
  if (entry?.slug !== checked.slug) {
    const created = { slug: checked.slug, png: render(checked.slug, activities) }
    created.png.catch(() => rendered.get(activities) === created && rendered.delete(activities))
    rendered.set(activities, (entry = created))
  }
  return new Response(await entry.png, { headers: { ...headers, 'Content-Type': contentType } })
}

async function render(slug: string, activities: SerializedActivity[]): Promise<ArrayBuffer> {
  const svg = renderRoutePreview(activities, size.width, size.height)
  const label = { padding: '6px 14px', background: '#F5F5F5', borderRadius: 8, fontSize: 28 }
  return new ImageResponse(
    <div style={{ display: 'flex', width: '100%', height: '100%', background: '#F5F5F5', position: 'relative' }}>
      {svg && (
        <img
          alt=""
          width={size.width}
          height={size.height}
          src={`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`}
        />
      )}
      <div
        style={{
          position: 'absolute',
          left: 44,
          right: 44,
          bottom: 40,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontFamily: 'JetBrains Mono',
          color: '#262626',
        }}
      >
        <div style={label}>{`/${slug}`}</div>
        <div style={{ ...label, color: '#555555' }}>{SITE_NAME}</div>
      </div>
    </div>,
    { ...size, fonts: [{ name: 'JetBrains Mono', data: await font, weight: 400, style: 'normal' }] },
  ).arrayBuffer()
}
