export interface ActivitySyncStamp {
  version: string | null
  syncedAt: number
  fingerprint?: string | null
}

export interface ActivitySyncStatus {
  athleteId: string
  version: string | null
  webhooksActive: boolean
  fullSyncVersion?: string
}

const HOUR = 60 * 60_000

export function isActivityCacheFresh(
  cached: ActivitySyncStamp | null | undefined,
  status: ActivitySyncStatus,
  now = Date.now(),
): boolean {
  if (!cached || !Number.isFinite(cached.syncedAt)) return false
  const age = now - cached.syncedAt
  if (age < 0 || age >= (status.webhooksActive ? 24 * HOUR : HOUR)) return false
  return status.version !== null && cached.version === status.version
}

/**
 * True when all webhook changes since `cached` were `create` events (no deletes/edits)
 * and we are still inside the 24h daily reconciliation window.
 */
export function canSyncIncrementally(
  cached: ActivitySyncStamp | null | undefined,
  status: ActivitySyncStatus,
  now = Date.now(),
): boolean {
  if (!status.webhooksActive || !cached?.version || !status.version || !status.fullSyncVersion) return false
  if (!Number.isFinite(cached.syncedAt)) return false
  const age = now - cached.syncedAt
  if (age < 0 || age >= 24 * HOUR) return false
  const [cachedPrefix, cachedSeq] = cached.version.split(':')
  const [statusPrefix, statusSeq] = status.version.split(':')
  if (!cachedPrefix || cachedPrefix !== statusPrefix || !cachedSeq || !statusSeq) return false
  try {
    return BigInt(cachedSeq) >= BigInt(status.fullSyncVersion) && BigInt(statusSeq) > BigInt(cachedSeq)
  } catch {
    return false
  }
}
