/**
 * Remembered media lookups shared by the card-mode online search, the
 * enrichment stores and the card cover routes. Keeping the storage here
 * lets every layer read the removed status without importing each other.
 *
 * Entries live in localStorage under `fiio-disc-host.media-lookup.v1`:
 * `ok` skips a lookup for good, `miss` retries after its cooldown and
 * `removed` hides the cover in this browser with no expiry until a manual
 * upload or a successful restore clears it. Lyrics only use `ok`/`miss`.
 *
 * Cover misses record why the attempt failed and an opaque identifier of
 * the normalized mirror configuration that was used, so network failures
 * retry quickly, confirmed no-match results wait longer, and changing the
 * mirrors allows an immediate attempt without clearing storage.
 */
import { shallowRef } from 'vue'
import { clearTrackCoverFailure } from '../stores/trackCoverStatus'

export type MediaLookupKind = 'cover' | 'lyrics'
export type MediaLookupStatus = 'ok' | 'miss' | 'removed'

export type CoverMissReason =
  'no-mirrors' | 'search-failed' | 'no-results' | 'no-match' | 'thumbnails-failed' | 'timeout' | 'error'

export interface LookupRecord {
  status: MediaLookupStatus
  at: number
  /** Legacy cover-miss marker from before reasons and mirror config were stored. */
  youtube?: boolean
  /** Why the last cover lookup missed (new records only). */
  reason?: CoverMissReason
  /** Opaque identifier of the mirror configuration that was actually used. */
  mirrorConfig?: string
}

export const LOOKUP_CACHE_KEY = 'fiio-disc-host.media-lookup.v1'
/** Lyrics retry cooldown, and the cooldown of legacy cover misses without a mirror config. */
export const RETRY_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000
/** Cover retry after a network error, timeout, thumbnail failure or missing mirrors. */
export const COVER_SHORT_RETRY_MS = 60 * 1000
/** Cover retry after a valid search found no matching video. */
export const COVER_NO_MATCH_RETRY_MS = 15 * 60 * 1000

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
  // A found or removed cover clears the automatic-failure status of that track.
  if (kind === 'cover' && (status === 'ok' || status === 'removed')) clearTrackCoverFailure(path)
}

function hashText(text: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Opaque identifier of an ordered mirror list. The hash changes when a
 * mirror is added, replaced or reordered, and never exposes the URLs.
 */
export function mirrorConfigId(mirrors: readonly string[]): string {
  const cleaned = mirrors.map((mirror) => mirror.trim()).filter(Boolean)
  if (!cleaned.length) return ''
  const serialized = JSON.stringify(cleaned)
  return `${hashText(serialized, 0x811c9dc5)}${hashText(serialized, 0x9e3779b9)}`
}

function isLegacyCoverMiss(entry: LookupRecord): boolean {
  return entry.status === 'miss' && typeof entry.reason !== 'string'
}

/** How long a cover miss with this reason suppresses another attempt at the same mirror config. */
export function coverMissRetryDelay(reason: CoverMissReason): number {
  return reason === 'no-results' || reason === 'no-match' ? COVER_NO_MATCH_RETRY_MS : COVER_SHORT_RETRY_MS
}

export function shouldLookupMedia(
  kind: MediaLookupKind,
  path: string | null,
  force = false,
  mirrorConfig = '',
): boolean {
  if (!path) return false
  if (force) return true
  const entry = lookupRecord(kind, path)
  if (!entry) return true
  if (entry.status === 'ok' || entry.status === 'removed') return false
  if (kind === 'lyrics') return Date.now() - entry.at >= RETRY_COOLDOWN_MS
  if (isLegacyCoverMiss(entry)) {
    // Old misses without a stored reason retry once immediately when mirrors
    // are configured; without mirrors they keep the old cooldown.
    if (mirrorConfig) return true
    return Date.now() - entry.at >= RETRY_COOLDOWN_MS
  }
  if (entry.mirrorConfig !== mirrorConfig) return true
  const reason = entry.reason as CoverMissReason
  return Date.now() - entry.at >= coverMissRetryDelay(reason)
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
  clearTrackCoverFailure(path)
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
 * place. New misses remember the failure reason and the mirror config of
 * the actual attempt.
 */
export function recordCoverMissUnlessRemoved(path: string, reason: CoverMissReason = 'error', mirrorConfig = ''): void {
  if (isCoverRemoved(path)) return
  const cache = readLookupCache()
  cache[lookupKey('cover', path)] = {
    status: 'miss',
    at: Date.now(),
    reason,
    mirrorConfig,
  }
  writeLookupCache(cache)
}

/**
 * A YouTube-only retry is allowed for an old-format miss once mirrors are
 * configured, and immediately after the mirror configuration changes.
 * New-format misses at the same configuration follow `shouldLookupMedia`
 * intervals and never bypass them here.
 */
export function shouldRetryCoverWithYouTube(path: string | null, mirrors: boolean | string): boolean {
  if (!path || !mirrors) return false
  const entry = lookupRecord('cover', path)
  if (entry?.status !== 'miss') return false
  if (isLegacyCoverMiss(entry)) return true
  if (typeof mirrors === 'boolean') return false
  return entry.mirrorConfig !== mirrors
}
