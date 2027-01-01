/**
 * Remembered media lookups shared by the card-mode online search, the
 * enrichment stores and the card cover routes. Keeping the storage here
 * lets every layer read the removed status without importing each other.
 *
 * Entries live in localStorage under `fiio-disc-host.media-lookup.v1`:
 * `ok` skips a lookup for good, `miss` retries after the cooldown and
 * `removed` hides the cover in this browser with no expiry until a manual
 * upload or a successful restore clears it. Lyrics only use `ok`/`miss`.
 */
import { shallowRef } from 'vue'

export type MediaLookupKind = 'cover' | 'lyrics'
export type MediaLookupStatus = 'ok' | 'miss' | 'removed'

export interface LookupRecord {
  status: MediaLookupStatus
  at: number
  /** A cover miss recorded after the YouTube fallback was available and tried. */
  youtube?: boolean
}

export const LOOKUP_CACHE_KEY = 'fiio-disc-host.media-lookup.v1'
export const RETRY_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000

const lookupKey = (kind: MediaLookupKind, path: string): string => `${kind}:${path}`

/**
 * Bumped whenever a track enters or leaves the removed cover status, so
 * views reading the flag in a render or computed effect follow it.
 */
const coverRemovalRevision = shallowRef(0)
const bumpCoverRemoval = (): void => {
  coverRemovalRevision.value++
}

export function readLookupCache(): Record<string, LookupRecord> {
  try {
    const raw = localStorage.getItem(LOOKUP_CACHE_KEY)
    return raw ? (JSON.parse(raw) as Record<string, LookupRecord>) : {}
  } catch {
    return {}
  }
}

function writeLookupCache(cache: Record<string, LookupRecord>): void {
  try {
    localStorage.setItem(LOOKUP_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function lookupRecord(kind: MediaLookupKind, path: string): LookupRecord | undefined {
  return readLookupCache()[lookupKey(kind, path)]
}

export function recordLookup(kind: MediaLookupKind, path: string, status: MediaLookupStatus): void {
  const cache = readLookupCache()
  const key = lookupKey(kind, path)
  const wasRemoved = kind === 'cover' && cache[key]?.status === 'removed'
  cache[key] = { status, at: Date.now() }
  writeLookupCache(cache)
  if (kind === 'cover' && wasRemoved !== (status === 'removed')) bumpCoverRemoval()
}

export function shouldLookupMedia(kind: MediaLookupKind, path: string | null, force = false): boolean {
  if (!path) return false
  if (force) return true
  const entry = lookupRecord(kind, path)
  if (!entry) return true
  if (entry.status === 'ok' || entry.status === 'removed') return false
  return Date.now() - entry.at >= RETRY_COOLDOWN_MS
}

/** The owner hid this track's cover in this browser (no expiry until cleared). */
export function isCoverRemoved(path: string | null | undefined): boolean {
  // Read the revision so views that show a cover re-render when it is hidden or restored.
  const revision = coverRemovalRevision.value
  if (revision < 0 || !path) return false
  return lookupRecord('cover', path)?.status === 'removed'
}

/** Hide a track's cover in this browser: the fallback source must not bring it back after reload. */
export function markCoverRemoved(path: string): void {
  recordLookup('cover', path, 'removed')
}

/** A successful manual upload or restore makes the cover available again. */
export function clearCoverRemoved(path: string | null | undefined): void {
  if (!path) return
  const cache = readLookupCache()
  const key = lookupKey('cover', path)
  if (cache[key]?.status !== 'removed') return
  const next: Record<string, LookupRecord> = {}
  for (const [name, entry] of Object.entries(cache)) if (name !== key) next[name] = entry
  writeLookupCache(next)
  bumpCoverRemoval()
}

/**
 * Only a failure after a removed cover must leave the removed status in
 * place. `youtubeAttempted` remembers whether the fallback had its chance,
 * so a miss recorded before mirrors were configured can retry it once.
 */
export function recordCoverMissUnlessRemoved(path: string, youtubeAttempted = false): void {
  if (isCoverRemoved(path)) return
  const cache = readLookupCache()
  cache[lookupKey('cover', path)] = {
    status: 'miss',
    at: Date.now(),
    ...(youtubeAttempted ? { youtube: true } : {}),
  }
  writeLookupCache(cache)
}

/**
 * A recent cover miss from before the YouTube fallback had mirrors gets one
 * extra automatic attempt once they are configured; the next miss records
 * `youtube: true` so it is not repeated until the normal cooldown.
 */
export function shouldRetryCoverWithYouTube(path: string | null, mirrorsConfigured: boolean): boolean {
  if (!path || !mirrorsConfigured) return false
  const entry = lookupRecord('cover', path)
  return entry?.status === 'miss' && entry.youtube !== true
}
