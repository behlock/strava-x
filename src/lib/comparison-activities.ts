import { loadActivities } from '@/lib/activities-db'
import { deserializeActivities } from '@/lib/activities-serialize'
import { isActivityCacheFresh, type ActivitySyncStatus } from '@/lib/activity-sync'
import { readActivitySync } from '@/lib/activity-sync-stream'
import type { Activity } from '@/models/activity'
import { normalizeAthleteId } from './strava-id'

/** Verify the session's account before reading its cache. */
export async function loadComparisonActivities(
  accessToken: string,
  signal: AbortSignal,
  cacheOnly = false,
): Promise<Activity[]> {
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken }),
    signal,
  }
  const statusResponse = await fetch('/api/activities/status', options)
  if (statusResponse.status === 401) throw new Error('strava_unauthorized')
  const status: ActivitySyncStatus | null = statusResponse.ok ? normalizeAthleteId(await statusResponse.json()) : null
  if (status) {
    const cached = await loadActivities(status.athleteId)
    signal.throwIfAborted()
    if (cached && isActivityCacheFresh(cached.sync, status)) return cached.activities
  }
  if (cacheOnly) throw new Error('comparison_not_cached')
  const result = await readActivitySync(await fetch('/api/activities/sync', options), signal, () => {})
  if (status && result.athleteId !== status.athleteId) throw new Error('strava_unauthorized')
  return deserializeActivities(result.activities)
}
