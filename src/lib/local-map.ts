import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { validateSlug } from '@/lib/slug'
import type { SerializedActivity } from '@/lib/activities-serialize'

interface LocalMap {
  version: 1
  updatedAt?: string
  activities: SerializedActivity[]
}

const localCache = new Map<string, { signature: string; payload: LocalMap }>()

// Opt-in, gitignored snapshots for local development. Never served on Vercel or in production.
const enabled = () => process.env.NODE_ENV === 'development' && !process.env.VERCEL

/** `.local-maps/index.json` rows, or null to fall back to the database. */
export async function readLocalMapIndex<T extends { slug: string }>(): Promise<T[] | null> {
  if (!enabled()) return null
  try {
    return JSON.parse(await readFile(join(process.cwd(), '.local-maps/index.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function loadLocalMap(slug: string): Promise<LocalMap | null> {
  if (!enabled()) return null
  const checked = validateSlug(slug)
  if (!checked.ok) return null
  try {
    const path = join(process.cwd(), '.local-maps', `${checked.slug}.json`)
    const info = await stat(path)
    const signature = `${info.mtimeMs}:${info.size}`
    const hit = localCache.get(path)
    if (hit?.signature === signature) return hit.payload
    const payload = JSON.parse(await readFile(path, 'utf8')) as LocalMap
    if (payload.version !== 1 || !Array.isArray(payload.activities)) return null
    if (localCache.size >= 2) localCache.delete(localCache.keys().next().value!)
    localCache.set(path, { signature, payload })
    return payload
  } catch {
    return null
  }
}
