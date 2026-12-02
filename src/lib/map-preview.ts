import { routeColor } from './route-paint'
import type { SerializedActivity } from './activities-serialize'

const WINDOW_KM = 24
const MAX_VERTICES = 120_000
const MIN_SEGMENT_PX = 1.5

/** Routes around the busiest start area as an SVG; null when nothing falls inside it. */
export function renderRoutePreview(activities: SerializedActivity[], width: number, height: number): string | null {
  const buckets = new Map<string, { count: number; lng: number; lat: number }>()
  for (const activity of activities) {
    const start = activity.feature?.geometry.coordinates[0]
    if (!start || !valid(start)) continue
    const key = `${Math.floor(start[0] * 10)},${Math.floor(start[1] * 10)}`
    const bucket = buckets.get(key) ?? { count: 0, lng: 0, lat: 0 }
    bucket.count++
    bucket.lng += start[0]
    bucket.lat += start[1]
    buckets.set(key, bucket)
  }
  const busiest = [...buckets.values()].sort((a, b) => b.count - a.count)[0]
  if (!busiest) return null
  const lng = busiest.lng / busiest.count
  const lat = busiest.lat / busiest.count
  const cos = Math.max(0.05, Math.cos((lat * Math.PI) / 180))
  // A fixed-width window keeps individual streets legible and distant trips out.
  const scale = (111.32 * width) / WINDOW_KM
  const margin = width / 8
  const project = (point: number[]) => [
    width / 2 + (((point[0] - lng + 540) % 360) - 180) * cos * scale,
    height / 2 - (point[1] - lat) * scale,
  ]
  const paths: string[] = []
  let vertices = 0
  for (let a = 0; a < activities.length && vertices < MAX_VERTICES; a++) {
    const coordinates = activities[a].feature?.geometry.coordinates
    if (!coordinates?.length) continue
    let d = ''
    let penDown = false
    let last = [NaN, NaN]
    for (let i = 0; i < coordinates.length && vertices < MAX_VERTICES; i++) {
      const [x, y] = valid(coordinates[i]) ? project(coordinates[i]) : [NaN, NaN]
      if (!(x >= -margin && x <= width + margin && y >= -margin && y <= height + margin)) {
        penDown = false
        continue
      }
      // Sub-pixel moves are invisible; the last point is kept so routes end where they should.
      if (penDown && Math.hypot(x - last[0], y - last[1]) < MIN_SEGMENT_PX && i < coordinates.length - 1) continue
      d += `${penDown ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`
      penDown = true
      last = [x, y]
      vertices++
    }
    if (d.includes('L')) paths.push(`<path d="${d}"/>`)
  }
  if (!paths.length) return null
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><g fill="none" stroke="${routeColor(false)}" stroke-width="${(width / 640).toFixed(2)}" stroke-opacity="0.7" stroke-linecap="round" stroke-linejoin="round">${paths.join('')}</g></svg>`
}

function valid(point: number[]): boolean {
  return Number.isFinite(point[0]) && Number.isFinite(point[1]) && Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90
}
