'use client'

import { useEffect, useSyncExternalStore } from 'react'

import { fetchStravaProfile, type StravaProfile } from '@/lib/strava-profile'

// Session-scoped store so route transitions reuse the fetched profile without
// repeating GET /api/v3/athlete; cleared immediately when disconnected.
let cachedProfile: StravaProfile | null = null
let profileEpoch = 0
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): StravaProfile | null {
  return cachedProfile
}

const getServerSnapshot = (): StravaProfile | null => null

function setCachedProfile(next: StravaProfile | null): void {
  if (cachedProfile === next) return
  cachedProfile = next
  for (const listener of listeners) listener()
}

/** Reload the connected athlete's photo per session; never persist it across accounts. */
export function useStravaProfile(
  isConnected: boolean,
  getAccessToken: () => Promise<string | null>,
): StravaProfile | null {
  const profile = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  useEffect(() => {
    if (!isConnected) {
      profileEpoch++
      setCachedProfile(null)
      return
    }
    if (cachedProfile) return
    const controller = new AbortController()
    const epoch = profileEpoch

    void (async () => {
      try {
        const token = await getAccessToken()
        if (!token || controller.signal.aborted || epoch !== profileEpoch) return
        const fetched = await fetchStravaProfile(token, controller.signal)
        if (!controller.signal.aborted && epoch === profileEpoch) {
          setCachedProfile(fetched)
        }
      } catch {
        // An unavailable photo must not interrupt sign-in or activity sync.
      }
    })()

    return () => controller.abort()
  }, [isConnected, getAccessToken])

  return isConnected ? profile : null
}
