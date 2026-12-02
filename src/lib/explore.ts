import { randomInt } from 'node:crypto'
import { randomPublishedMap } from './sharing-db'
import { validateSlug } from './slug'
import { loadLocalMap, readLocalMapIndex } from './local-map'

export async function pickExploreMap(
  exclude: string | null,
  visited: string[] = [],
  own: string | null = null,
): Promise<string | null> {
  const rows = await readLocalMapIndex()
  if (!rows) return randomPublishedMap(exclude, visited, own)
  const available: string[] = []
  for (const row of rows) {
    if (row.slug !== own && validateSlug(row.slug).ok && (await loadLocalMap(row.slug))) available.push(row.slug)
  }
  const others = available.filter((slug) => slug !== exclude)
  const unseen = others.filter((slug) => !visited.includes(slug))
  const candidates = unseen.length ? unseen : others.length ? others : available
  return candidates.length ? candidates[randomInt(candidates.length)] : null
}
