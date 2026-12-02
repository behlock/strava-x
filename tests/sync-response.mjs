// Encodes a sync result the way /api/activities/sync streams it.
export function syncResponse({ activities = [], ...result }) {
  const athleteId = String(result.athleteId ?? result.share?.athleteId ?? 1)
  const complete = {
    athleteId,
    share: null,
    snapshot: null,
    sync: { version: null, syncedAt: 0, fingerprint: null },
    ...result,
  }
  const events = [
    { type: 'start', athleteId },
    ...(activities.length ? [{ type: 'batch', activities }] : []),
    { type: 'complete', result: complete, count: activities.length },
  ]
  return new Response(events.map((event) => JSON.stringify(event)).join('\n') + '\n', {
    headers: { 'Content-Type': 'application/x-ndjson' },
  })
}
