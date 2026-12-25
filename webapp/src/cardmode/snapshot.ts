/**
 * Versioned IndexedDB snapshot for card-mode library SWR (stale-while-revalidate).
 *
 * Keeps deviceId + cardId + revision alongside the track table and manifest
 * paths so repeat opens display the library immediately and only revalidate
 * against the lightweight /api/library/status endpoint.
 */
import { cacheGet, cacheSet } from '../lib/idb'
import type { TrackRecord } from './library'

export const SNAPSHOT_SCHEMA_VERSION = 3
export const SNAPSHOT_KEY = 'cardmode:snapshot:v3'

export interface LibrarySnapshot {
  schemaVersion: number
  deviceId: string
  cardId: string
  revision: string
  etag: string | null
  signature: string
  updatedAt: number
  tracks: TrackRecord[]
  paths: string[]
}

export async function loadLibrarySnapshot(): Promise<LibrarySnapshot | null> {
  const raw = await cacheGet<LibrarySnapshot>(SNAPSHOT_KEY)
  if (!raw || raw.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return null
  if (!Array.isArray(raw.tracks) || !Array.isArray(raw.paths)) return null
  return raw
}

export async function saveLibrarySnapshot(snapshot: LibrarySnapshot): Promise<void> {
  await cacheSet(SNAPSHOT_KEY, snapshot)
}
