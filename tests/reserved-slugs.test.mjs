import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs } from './load-ts.mjs'
const { validateSlug } = loadTs('src/lib/slug.ts')

test('application names cannot be claimed, including normalized variants', () => {
  for (const slug of ['maps', ' MAPS ', 'explore', 'support', 'search', 'profile', 'billing', 'api']) {
    assert.deepEqual(validateSlug(slug), { ok: false, error: 'reserved' })
  }
  assert.deepEqual(validateSlug('walid'), { ok: true, slug: 'walid' })
})
