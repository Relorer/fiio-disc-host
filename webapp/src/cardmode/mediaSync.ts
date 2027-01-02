/**
 * Online lyrics & cover search with automatic saving to the TF card beside
 * the audio file (sidecar .lrc / cover.jpg) in Host media-server mode.
 *
 * Uses LRCLIB for synced/plain lyrics and MusicBrainz + Cover Art Archive
 * for album artwork. When that yields nothing and Invidious mirrors are
 * configured, the best matching YouTube video's thumbnail is used instead.
 * Failed cover attempts remember their reason and mirror configuration, so
 * network failures retry quickly, confirmed no-match results wait longer,
 * and changing mirrors allows an immediate attempt.
 */
import {
  coverSidecarPath,
  hostState,
  normalizeMirrorUrl,
  refreshCardAfterChange,
  saveCoverSidecar,
  saveLyricsSidecar,
} from '../stores/hostState'
import { coverCacheInfo, loadEnrichment, setCustomCover, setPathCover } from '../stores/enrichment'
import { coverVersion, withCoverPathLock } from '../lib/coverCoord'
import {
  isCoverRemoved,
  lookupRecord,
  mirrorConfigId,
  recordCoverMissUnlessRemoved,
  recordLookup,
  shouldLookupMedia,
  shouldRetryCoverWithYouTube,
  type CoverMissReason,
} from '../lib/mediaLookup'
import { findYouTubeCoverResult, type YouTubeCoverMissReason, type YouTubeCoverResult } from '../lib/youtubeCover'
import { resolveCardCover, whenCardIndexIdle, type CardCoverResolution } from './client'
import { basename, encodeCardPath } from './scan'

export { shouldLookupMedia } from '../lib/mediaLookup'

export interface TrackLookup {
  path: string | null
  title: string
  artist: string | null
  album: string | null
  durationMs: number | null
}

export type CoverSource = 'musicbrainz' | 'youtube' | 'local'

export interface CoverInfo {
  source: CoverSource
  /** The cover sidecar was written to the card (not merely shown from the cache). */
  saved: boolean
}

export type CoverCallback = (blob: Blob, info: CoverInfo) => void | Promise<void>

export type CoverReason =
  | 'found'
  | 'no-mirrors'
  | 'search-failed'
  | 'no-results'
  | 'no-match'
  | 'thumbnails-failed'
  | 'timeout'
  | 'stale'
  | 'unknown'
  | 'local'
  | 'cached'
  | 'removed'
  | 'skipped'
  | 'error'

export interface LookupResult {
  coverFound: boolean
  lyricsFound: boolean
  /** Whether the found cover was also written beside the track on the card. */
  coverSaved?: boolean
  /** Why the cover branch ended this way. */
  coverReason?: CoverReason
}

const YOUTUBE_TIMEOUT_MS = 30_000
const SHARED_COVER_STEMS = new Set(['folder', 'cover', 'poster'])

interface CoverOutcome {
  found: boolean
  saved: boolean
  reason: CoverReason
  blob?: Blob
  source?: CoverSource
}

interface CoverPending {
  promise: Promise<CoverOutcome>
  onCover?: CoverCallback
}

const coverPending = new Map<string, CoverPending>()
const lyricsPending = new Map<string, Promise<boolean>>()

interface LrclibHit {
  syncedLyrics?: string | null
  plainLyrics?: string | null
  instrumental?: boolean
}

export async function findAndSaveLyrics(track: TrackLookup): Promise<{ text: string; saved: boolean } | null> {
  if (!track.title) return null
  const artist = track.artist ?? ''
  let hit: LrclibHit | null = null

  try {
    const params = new URLSearchParams({ track_name: track.title })
    if (artist) params.set('artist_name', artist)
    if (track.album) params.set('album_name', track.album)
    if (track.durationMs && track.durationMs > 0) params.set('duration', String(Math.round(track.durationMs / 1000)))
    const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`)
    if (res.ok) hit = (await res.json()) as LrclibHit
  } catch {
    // Fall through to search endpoint.
  }

  if (!hit?.syncedLyrics && !hit?.plainLyrics) {
    try {
      const q = [artist, track.title].filter(Boolean).join(' ')
      const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`)
      if (res.ok) {
        const list = (await res.json()) as LrclibHit[]
        hit = list.find((item) => item.syncedLyrics) ?? list.find((item) => item.plainLyrics) ?? null
      }
    } catch {
      return null
    }
  }

  const text = hit?.syncedLyrics?.trim() || hit?.plainLyrics?.trim() || ''
  if (!text) return null

  let saved = false
  if (track.path && hostState.settings.autoSaveOnlineMedia) {
    saved = await saveLyricsSidecar(track.path, text)
  }
  return { text, saved }
}

interface MbReleaseResponse {
  releases?: Array<{ id?: string; title?: string }>
}

const MB_COVER_TIMEOUT_MS = 8_000

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason ? reason : 'Aborted')
  error.name = 'AbortError'
  return error
}

/** Reject as soon as the signal aborts, even if the body promise ignores it. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(abortReason(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/** Fetches the first usable front cover from MusicBrainz + Cover Art Archive. */
export async function fetchMusicBrainzCover(track: TrackLookup): Promise<Blob | null> {
  const queryParts: string[] = []
  if (track.album) queryParts.push(`release:"${track.album.replace(/"/g, '')}"`)
  else if (track.title) queryParts.push(`recording:"${track.title.replace(/"/g, '')}"`)
  if (track.artist) queryParts.push(`artist:"${track.artist.replace(/"/g, '')}"`)
  if (!queryParts.length) return null

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MB_COVER_TIMEOUT_MS)
  const isAborted = (): boolean => controller.signal.aborted
  try {
    const mbUrl = `https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(queryParts.join(' AND '))}&fmt=json&limit=3`
    const mbRes = await withAbort(
      fetch(mbUrl, { headers: { Accept: 'application/json' }, signal: controller.signal }),
      controller.signal,
    )
    if (!mbRes.ok) return null
    const data = await withAbort(mbRes.json() as Promise<MbReleaseResponse>, controller.signal)
    const releases = data.releases ?? []

    for (const rel of releases) {
      if (isAborted()) return null
      if (!rel.id) continue
      try {
        const imgRes = await withAbort(
          fetch(`https://coverartarchive.org/release/${encodeURIComponent(rel.id)}/front-500`, {
            signal: controller.signal,
          }),
          controller.signal,
        )
        if (!imgRes.ok) continue
        const blob = await withAbort(imgRes.blob(), controller.signal)
        if (isAborted()) return null
        if (!blob.size || !blob.type.startsWith('image/')) continue
        return blob
      } catch {
        if (isAborted()) return null
        continue
      }
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
  return null
}

function normalizedMirrors(): string[] {
  return [
    ...new Set(
      hostState.settings.invidiousMirrors
        .map((mirror) => normalizeMirrorUrl(mirror))
        .filter((mirror): mirror is string => Boolean(mirror)),
    ),
  ]
}

function isSharedCoverTarget(targetPath: string): boolean {
  const name = basename(targetPath)
  const dot = name.lastIndexOf('.')
  const stem = (dot > 0 ? name.slice(0, dot) : name).toLowerCase()
  return SHARED_COVER_STEMS.has(stem)
}

async function readLocalCoverBlob(resolved: CardCoverResolution): Promise<Blob | null> {
  if (resolved.source === 'embedded') return resolved.blob.size ? resolved.blob : null
  if (resolved.source !== 'sidecar') return null
  try {
    const response = await fetch(`/files${encodeCardPath(resolved.path)}`)
    if (!response.ok) return null
    const blob = await response.blob()
    return blob.size ? blob : null
  } catch {
    return null
  }
}

/* One sequential YouTube queue, shared by automatic and manual lookups. */
let youtubeQueue: Promise<void> = Promise.resolve()

type YouTubeQueueResult =
  | { status: 'found'; blob: Blob }
  | { status: 'stale' }
  | { status: 'timeout' }
  | { status: 'not-found'; reason: YouTubeCoverMissReason }
  | { status: 'error' }

function runYouTubeQueued(
  mirrors: readonly string[],
  track: TrackLookup,
  version: number,
  path: string,
): Promise<YouTubeQueueResult> {
  let settle!: (value: YouTubeQueueResult) => void
  const result = new Promise<YouTubeQueueResult>((resolve) => {
    settle = resolve
  })
  youtubeQueue = youtubeQueue
    .then(async () => {
      if (coverVersion(path) !== version) {
        settle({ status: 'stale' })
        return
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), YOUTUBE_TIMEOUT_MS)
      try {
        // Keep the queue slot until the search has actually stopped: abort
        // makes failover reject without trying another mirror or picture.
        let detail: YouTubeCoverResult
        try {
          detail = await findYouTubeCoverResult(mirrors, track, controller.signal)
        } catch {
          settle({ status: coverVersion(path) !== version ? 'stale' : 'error' })
          return
        }
        if (coverVersion(path) !== version) {
          settle({ status: 'stale' })
          return
        }
        if (detail.status === 'found') {
          settle({ status: 'found', blob: detail.match.blob })
        } else if (detail.status === 'not-found') {
          settle({ status: 'not-found', reason: detail.reason })
        } else {
          // The 30-second timer is the only abort of this request.
          settle({ status: 'timeout' })
        }
      } finally {
        clearTimeout(timer)
      }
    })
    .catch(() => settle({ status: 'error' }))
  return result
}

type PublishKind = 'shown' | 'stale' | 'unknown' | 'local'

interface PublishOutcome {
  kind: PublishKind
  saved: boolean
}

type TrackWithPath = TrackLookup & { path: string }

async function publishCover(
  track: TrackWithPath,
  blob: Blob,
  source: CoverSource,
  version: number,
  onCover?: CoverCallback,
): Promise<PublishOutcome> {
  const path = track.path
  const autoSave = hostState.settings.autoSaveOnlineMedia
  const perTrack = source === 'youtube' ? true : !track.album
  const target = coverSidecarPath(path, blob, perTrack)
  const sharedCollision = source === 'youtube' && target !== null && isSharedCoverTarget(target)

  let saved = false
  const writeGuard: {
    conflict: 'stale' | 'unknown' | 'local' | null
    resolved: CardCoverResolution | null
  } = { conflict: null, resolved: null }

  if (autoSave && target && !sharedCollision) {
    let beforePut = true
    const guard = async (): Promise<boolean> => {
      if (coverVersion(path) !== version) {
        writeGuard.conflict = 'stale'
        return false
      }
      const before = beforePut
      beforePut = false
      // Under the destination lock: a picture that appeared meanwhile wins.
      // After our own PUT, only a different local source is a conflict.
      const resolved = await resolveCardCover(path, { fresh: true })
      if (coverVersion(path) !== version) {
        writeGuard.conflict = 'stale'
        return false
      }
      if (resolved.source === 'unknown') {
        writeGuard.conflict = 'unknown'
        return false
      }
      if (resolved.source === 'embedded') {
        writeGuard.conflict = 'local'
        writeGuard.resolved = resolved
        return false
      }
      if (resolved.source === 'sidecar') {
        const ownWrite = !before && resolved.path.toLowerCase() === target.toLowerCase()
        if (!ownWrite) {
          writeGuard.conflict = 'local'
          writeGuard.resolved = resolved
          return false
        }
      }
      writeGuard.conflict = null
      return true
    }
    saved = await saveCoverSidecar(path, blob, perTrack, guard)
    if (coverVersion(path) !== version) return { kind: 'stale', saved: false }
    if (!saved && writeGuard.conflict === 'stale') return { kind: 'stale', saved: false }
    if (!saved && writeGuard.conflict === 'unknown') return { kind: 'unknown', saved: false }
    if (!saved && writeGuard.conflict === 'local' && writeGuard.resolved) {
      const localBlob = await readLocalCoverBlob(writeGuard.resolved)
      if (coverVersion(path) !== version) return { kind: 'stale', saved: false }
      if (localBlob) {
        const persisted = await withCoverPathLock(path, async () => {
          if (coverVersion(path) !== version) return false
          await setCustomCover(track, localBlob)
          return true
        })
        if (!persisted) return { kind: 'stale', saved: false }
      }
      return { kind: localBlob ? 'local' : 'unknown', saved: false }
    }
    if (saved && target) {
      await refreshCardAfterChange(new Set([target]))
      await whenCardIndexIdle()
      if (coverVersion(path) !== version) return { kind: 'stale', saved: false }
    }
  }

  // Publication (cache/store) and the optional notification happen under the
  // track's destination lock; a stale version or a local picture wins.
  const published = await withCoverPathLock<PublishKind>(path, async () => {
    if (coverVersion(path) !== version) return 'stale'
    if (!saved) {
      const resolved = await resolveCardCover(path, { fresh: true })
      if (coverVersion(path) !== version) return 'stale'
      if (resolved.source === 'unknown') return 'unknown'
      if (resolved.source === 'embedded' || resolved.source === 'sidecar') {
        const localBlob = await readLocalCoverBlob(resolved)
        if (coverVersion(path) !== version) return 'stale'
        if (!localBlob) return 'unknown'
        await setCustomCover(track, localBlob)
        return 'local'
      }
    }
    if (source === 'youtube') await setPathCover(path, blob)
    else await setCustomCover(track, blob)
    return 'shown'
  })
  if (published !== 'shown') return { kind: published, saved: false }
  if (onCover) {
    try {
      await onCover(blob, { source, saved })
    } catch {
      // A notification failure must not undo a cover already stored.
    }
  }
  return { kind: 'shown', saved }
}

interface CoverContext {
  version: number
  force: boolean
  skipMusicBrainz: boolean
  onCover?: CoverCallback
}

function publishReason(kind: PublishKind): CoverReason {
  return kind === 'shown' ? 'found' : kind
}

async function runCoverLookup(track: TrackWithPath, context: CoverContext): Promise<CoverOutcome> {
  const path = track.path
  const { version, force, skipMusicBrainz, onCover } = context
  const failed = (reason: CoverReason): CoverOutcome => ({ found: false, saved: false, reason })
  await loadEnrichment()
  if (coverVersion(path) !== version) return failed('stale')
  const removed = isCoverRemoved(path)

  if (removed) {
    if (!force) return failed('removed')
    // Manual restore first brings back a hidden local source; only when
    // there is none does it go to the network.
    const local = await withCoverPathLock(path, async () => {
      if (coverVersion(path) !== version) return { kind: 'stale' as const }
      const resolved = await resolveCardCover(path, { fresh: true })
      if (coverVersion(path) !== version) return { kind: 'stale' as const }
      if (resolved.source === 'unknown') return { kind: 'unknown' as const }
      if (resolved.source === 'absent') return { kind: 'absent' as const }
      const localBlob = await readLocalCoverBlob(resolved)
      if (coverVersion(path) !== version) return { kind: 'stale' as const }
      if (!localBlob) return { kind: 'unknown' as const }
      await setCustomCover(track, localBlob)
      return { kind: 'restored' as const, blob: localBlob }
    })
    if (local.kind === 'stale' || local.kind === 'unknown') return failed(local.kind)
    if (local.kind === 'restored') {
      if (!isCoverRemoved(path)) recordLookup('cover', path, 'ok')
      if (onCover) {
        try {
          await onCover(local.blob, { source: 'local', saved: false })
        } catch {
          // Already restored in the store.
        }
      }
      return { found: true, saved: false, reason: 'found', blob: local.blob, source: 'local' }
    }
    if (coverVersion(path) !== version) return failed('stale')
  } else {
    const cached = coverCacheInfo(track)
    if (cached.own || cached.member) return failed('cached')
    const resolved = await resolveCardCover(path, { fresh: true })
    if (coverVersion(path) !== version) return failed('stale')
    if (resolved.source === 'unknown') return failed('unknown')
    if (resolved.source === 'embedded' || resolved.source === 'sidecar') return failed('local')
  }

  if (coverVersion(path) !== version) return failed('stale')
  let blob: Blob | null = null
  let source: CoverSource = 'musicbrainz'
  if (!skipMusicBrainz) {
    blob = await fetchMusicBrainzCover(track)
    if (coverVersion(path) !== version) return failed('stale')
  }
  // Capture the mirror configuration of this actual attempt before searching,
  // so settings changed meanwhile are not attributed to this record.
  const mirrors = normalizedMirrors()
  const mirrorConfig = mirrorConfigId(mirrors)
  let missReason: CoverMissReason = 'no-mirrors'
  if (!blob && mirrors.length) {
    const youtube = await runYouTubeQueued(mirrors, track, version, path)
    if (youtube.status === 'stale' || coverVersion(path) !== version) return failed('stale')
    if (youtube.status === 'found') {
      blob = youtube.blob
      source = 'youtube'
    } else if (youtube.status === 'timeout') {
      missReason = 'timeout'
    } else if (youtube.status === 'not-found') {
      missReason = youtube.reason
    } else {
      missReason = 'error'
    }
  }
  if (!blob) {
    if (coverVersion(path) === version) recordCoverMissUnlessRemoved(path, missReason, mirrorConfig)
    return failed(missReason)
  }
  const published = await publishCover(track, blob, source, version, onCover)
  if (published.kind !== 'shown') return failed(publishReason(published.kind))
  if (!isCoverRemoved(path)) recordLookup('cover', path, 'ok')
  return { found: true, saved: published.saved, reason: 'found', blob, source }
}

/**
 * Legacy single-source helper: fetches a cover from MusicBrainz + Cover Art
 * Archive and publishes it under the same guards as the online lookup.
 */
export async function findAndSaveCover(
  track: TrackLookup,
  options: { version?: number } = {},
): Promise<{ blob: Blob; saved: boolean } | null> {
  const path = track.path
  const version = path ? (options.version ?? coverVersion(path)) : 0
  const stale = () => path !== null && coverVersion(path) !== version
  const blob = await fetchMusicBrainzCover(track)
  if (!blob) return null
  if (!path) return { blob, saved: false }
  if (stale()) return null
  let saved = false
  if (hostState.settings.autoSaveOnlineMedia) {
    saved = await saveCoverSidecar(path, blob, !track.album, () => !stale())
    if (stale()) return null
  }
  if (track.album) await setCustomCover({ ...track, path }, blob)
  else await setPathCover(path, blob)
  return { blob, saved }
}

function notifySecondCaller(
  options: { onCover?: CoverCallback },
  outcome: CoverOutcome,
  creatorCallback: CoverCallback | undefined,
): Promise<void> {
  if (!options.onCover || options.onCover === creatorCallback || !outcome.found || !outcome.blob) {
    return Promise.resolve()
  }
  return Promise.resolve(
    options.onCover(outcome.blob, { source: outcome.source ?? 'musicbrainz', saved: outcome.saved }),
  ).catch(() => undefined)
}

function shareCoverLookup(
  track: TrackWithPath,
  path: string,
  context: CoverContext,
  onCover: CoverCallback | undefined,
): Promise<CoverOutcome> {
  const existing = coverPending.get(path)
  if (existing) {
    return existing.promise.then(async (outcome) => {
      await notifySecondCaller({ onCover }, outcome, existing.onCover)
      return outcome
    })
  }
  const promise = runCoverLookup(track, context)
    .catch((): CoverOutcome => ({ found: false, saved: false, reason: 'error' }))
    .finally(() => {
      if (coverPending.get(path)?.promise === promise) coverPending.delete(path)
    })
  coverPending.set(path, { promise, onCover })
  return promise
}

function shareLyricsLookup(path: string, track: TrackLookup): Promise<boolean> {
  const existing = lyricsPending.get(path)
  if (existing) return existing
  const promise = (async () => {
    try {
      const res = await findAndSaveLyrics(track)
      if (res) {
        recordLookup('lyrics', path, 'ok')
        return true
      }
      recordLookup('lyrics', path, 'miss')
      return false
    } catch {
      recordLookup('lyrics', path, 'miss')
      return false
    }
  })().finally(() => {
    if (lyricsPending.get(path) === promise) lyricsPending.delete(path)
  })
  lyricsPending.set(path, promise)
  return promise
}

function lookupResult(
  coverFound: boolean,
  lyricsFound: boolean,
  coverSaved: boolean,
  coverReason: CoverReason,
): LookupResult {
  const result: LookupResult = { coverFound, lyricsFound }
  // Kept non-enumerable so existing callers comparing the two-flag result
  // stay compatible while callers can still tell shown from saved.
  Object.defineProperty(result, 'coverSaved', { value: coverSaved, enumerable: false })
  Object.defineProperty(result, 'coverReason', { value: coverReason, enumerable: false })
  return result
}

/**
 * Automatically (or forcibly) looks up missing cover and lyrics for a track.
 * Cover retries follow the stored miss reason and mirror configuration;
 * lyrics keep their own 3-day cooldown. Both run independently, and `force`
 * bypasses the intervals.
 */
export async function lookupTrackMedia(
  track: TrackLookup,
  options: {
    force?: boolean
    hasCover?: boolean
    hasLyrics?: boolean
    onCover?: CoverCallback
  } = {},
): Promise<LookupResult> {
  const path = track.path
  if (!path) return lookupResult(false, false, false, 'skipped')
  const force = Boolean(options.force)
  const mirrors = normalizedMirrors()
  const mirrorConfig = mirrorConfigId(mirrors)
  const removedCover = isCoverRemoved(path)
  const positiveCoverHint = !force && !removedCover && Boolean(options.hasCover)
  const normalCoverLookup = shouldLookupMedia('cover', path, force, mirrorConfig)
  const youtubeRetry = !positiveCoverHint && !force && shouldRetryCoverWithYouTube(path, mirrorConfig)
  const wantCover = !positiveCoverHint && (force || normalCoverLookup || youtubeRetry || removedCover)
  const wantLyrics = !options.hasLyrics && shouldLookupMedia('lyrics', path, force)
  // During a cover miss wait, report the remembered reason without network.
  let waitingReason: CoverReason = 'skipped'
  if (!wantCover && !positiveCoverHint) {
    const entry = lookupRecord('cover', path)
    if (entry?.status === 'miss' && entry.reason) waitingReason = entry.reason
  }
  if (!wantCover && !wantLyrics) return lookupResult(false, false, false, waitingReason)

  let coverTask: Promise<CoverOutcome> | null = null
  if (wantCover) {
    coverTask = shareCoverLookup(
      { ...track, path },
      path,
      {
        version: coverVersion(path),
        force,
        skipMusicBrainz: youtubeRetry,
        onCover: options.onCover,
      },
      options.onCover,
    )
  }
  const lyricsTask = wantLyrics ? shareLyricsLookup(path, track) : null

  const [coverOutcome, lyricsFound] = await Promise.all([
    coverTask ?? Promise.resolve({ found: false, saved: false, reason: waitingReason } as CoverOutcome),
    lyricsTask ?? Promise.resolve(false),
  ])
  return lookupResult(coverOutcome.found, lyricsFound, coverOutcome.found && coverOutcome.saved, coverOutcome.reason)
}
