/**
 * Observations the stock library database lacks, learned while listening
 * (reference Library enrichment): durations and cover images of tracks that
 * played. Kept in IndexedDB per track path. A cover is associated only when
 * the same track is observed immediately before and after the image read;
 * decorative sleeves are never stored.
 *
 * With the gateway's media routes (service combined-006) the whole collection
 * gets covers and durations from the files themselves: one cover read per
 * album scope (its first member's embedded or folder cover), one metadata
 * read per track without a duration, two at a time in the background. Misses
 * are remembered for a week so they are not asked again on every load.
 *
 * The card space view asks for every file's size and format the same way
 * (one metadata read per file, remembered until measured again); since
 * combined-009 one walk of the whole card gives them all (measureCard).
 */
import { reactive, readonly, toRaw } from 'vue'
import type { FileFacts } from '../domain/space'
import type { Track } from '../domain/track'
import { currentCover } from '../gateway/artwork'
import { readCardTree } from '../gateway/card'
import { mediaCover, mediaInfo } from '../gateway/media'
import { currentPlayback, readPlayback } from '../gateway/playback'
import type { GatewaySession } from '../gateway/session'
import { cacheDelete, cacheGet, cacheSet } from '../lib/idb'
import { bumpCoverVersion, coverVersion } from '../lib/coverCoord'
import { clearCoverRemoved, isCoverRemoved } from '../lib/mediaLookup'
import { cardTransport } from '../gateway/address'
import { restoreCardCover } from '../cardmode/client'
import { networkScheduler } from '../cardmode/scheduler'
import { connection, http, onSessionOpened } from './connection'
import { playerOptions } from './playerOptions'

interface EnrichmentModel {
  durations: Record<string, number>
  /** Track path → cover image. */
  covers: Record<string, Blob>
  /** Album title → path of a member with a cover. */
  albumCovers: Record<string, string>
  /** Album title scoped by a literal track artist → path of a member with a cover. */
  scopedCovers: Record<string, string>
  /** Track path → the year of its DATE tag. */
  years: Record<string, number>
  /** Track path → sample rate and bit depth read from the file. */
  qualities: Record<string, { sampleRate: number; bitDepth: number | null; bitRate?: number | null }>
  /** Track path → its size and format as measured (card space view). */
  files: Record<string, FileFacts>
  /** Track path → when the media route last gave no size for it (gone or unreadable). */
  unmeasured: Record<string, number>
  /** Metadata reads queued or under way. */
  pending: number
  /** Counts covers found missing, so views that ask whether one is missing follow. */
  coverMisses: number
  /** The last card walk's .lrc and image files by card path (the library's state, 2026-10-02); null before it. */
  walk: { lyrics: string[]; images: string[] } | null
}

const state = reactive<EnrichmentModel>({
  durations: {},
  covers: {},
  albumCovers: {},
  scopedCovers: {},
  years: {},
  qualities: {},
  files: {},
  unmeasured: {},
  pending: 0,
  coverMisses: 0,
  walk: null,
})
export const enrichment = readonly(state)

const DURATIONS = 'enrichment:durations'
const ALBUM_COVERS = 'enrichment:album-covers'
const SCOPED_COVERS = 'enrichment:scoped-album-covers'
const scopeKey = (title: string, artist: string) => JSON.stringify([title, artist])
const coverKey = (path: string) => `cover:v3:${path}`
const NO_COVER = 'enrichment:no-cover:v4'
const NO_DURATION = 'enrichment:no-duration'
const YEARS = 'enrichment:years'
const NO_YEAR = 'enrichment:no-year'
const TRACK_COVERS = 'enrichment:track-covers'
const QUALITIES = 'enrichment:qualities'
const NO_QUALITY = 'enrichment:no-quality'
const FILES = 'enrichment:files'
const NO_SIZE = 'enrichment:no-size'
const RECHECK_MS = 7 * 86_400_000
let noCover: Record<string, number> = {}
let noDuration: Record<string, number> = {}
let noYear: Record<string, number> = {}
let noQuality: Record<string, number> = {}
/**
 * Paths whose cover belongs to the track file alone (including YouTube
 * fallbacks): kept in IndexedDB and restored directly, never linked to an
 * album scope by wantCover.
 */
let trackCovers = new Set<string>()

async function saveTrackCovers(): Promise<void> {
  await cacheSet(TRACK_COVERS, [...trackCovers])
}

let loading: Promise<void> | null = null
/** What this browser remembered; loaded once, when the page starts. */
export function loadEnrichment(): Promise<void> {
  loading ??= restore()
  return loading
}
/**
 * Resolves once what this browser remembered is loaded: a view that measures
 * waits for it, or it would measure again what is known and have the result
 * replaced by the older copy.
 */
export const enrichmentLoaded = (): Promise<void> => loading ?? Promise.resolve()

async function restore(): Promise<void> {
  state.durations = (await cacheGet<Record<string, number>>(DURATIONS)) ?? {}
  state.albumCovers = (await cacheGet<Record<string, string>>(ALBUM_COVERS)) ?? {}
  state.scopedCovers = (await cacheGet<Record<string, string>>(SCOPED_COVERS)) ?? {}
  noCover = (await cacheGet<Record<string, number>>(NO_COVER)) ?? {}
  noDuration = (await cacheGet<Record<string, number>>(NO_DURATION)) ?? {}
  state.years = (await cacheGet<Record<string, number>>(YEARS)) ?? {}
  noYear = (await cacheGet<Record<string, number>>(NO_YEAR)) ?? {}
  state.qualities = (await cacheGet<EnrichmentModel['qualities']>(QUALITIES)) ?? {}
  noQuality = (await cacheGet<Record<string, number>>(NO_QUALITY)) ?? {}
  state.files = (await cacheGet<Record<string, FileFacts>>(FILES)) ?? {}
  state.unmeasured = (await cacheGet<Record<string, number>>(NO_SIZE)) ?? {}
  trackCovers = new Set((await cacheGet<string[]>(TRACK_COVERS)) ?? [])
  for (const path of new Set([
    ...Object.values(state.albumCovers),
    ...Object.values(state.scopedCovers),
    ...trackCovers,
  ])) {
    const blob = await cacheGet<Blob>(coverKey(path))
    if (blob) state.covers[path] = blob
  }
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1)

/**
 * A track's own cover, else its release's: the same title and artist, or a
 * title-only association from the same folder (never a homonymous album's).
 */
export function coverFor(track: Pick<Track, 'path' | 'album' | 'artist'>): Blob | null {
  // Read the cached blob and the removed revision before the early return, so
  // hiding or restoring a cover re-renders every row and player showing it.
  const own = track.path ? state.covers[track.path] : undefined
  if (track.path && isCoverRemoved(track.path)) return null
  if (track.path && own) return own
  if (!track.album) {
    if (track.path) wantCover(track.path, track.path, null)
    return null
  }
  const key = track.artist ? scopeKey(track.album, track.artist) : null
  const scoped = key ? state.scopedCovers[key] : undefined
  const legacy = state.albumCovers[track.album]
  const member = scoped ?? (legacy && track.path && folderOf(legacy) === folderOf(track.path) ? legacy : undefined)
  const cover = member ? (state.covers[member] ?? null) : null
  if (!cover && track.path) wantCover(key ?? track.path, track.path, { title: track.album, key })
  return cover
}

/* Background media reads: covers first, then durations, adapting concurrency
 * to page visibility and playback state (paused while hidden or buffering). */
const coverTasks: (() => Promise<void>)[] = []
const durationTasks: (() => Promise<void>)[] = []
let running = 0
function pump(): void {
  const limit = Math.min(2, networkScheduler.concurrency)
  while (running < limit) {
    const task = coverTasks.shift() ?? durationTasks.shift()
    if (!task) return
    running++
    void task().finally(() => {
      running--
      pump()
    })
  }
}
networkScheduler.onModeChange(() => pump())
const pendingCovers = new Set<string>()
const recent = (miss: number | undefined) => miss !== undefined && Date.now() - miss < RECHECK_MS

/** Queues one cover read for an album scope (or a lone track), unless known or recently missing. */
function wantCover(key: string, path: string, album: { title: string; key: string | null } | null): void {
  if (!connection.media || pendingCovers.has(key) || recent(noCover[key])) return
  // A removed track's route answers 204, so never read it: an album scope
  // must not turn a hidden member into a miss for the whole album; a
  // neighbour's own request still reads the shared picture.
  if (isCoverRemoved(path)) return
  const version = coverVersion(path)
  pendingCovers.add(key)
  coverTasks.push(async () => {
    try {
      // Restore path-only markers first: a cover read started before the
      // stored list loaded must not link a per-track picture to its album.
      await loadEnrichment()
      if (coverVersion(path) !== version) return
      if (isCoverRemoved(path)) return
      const found = await mediaCover(http, path)
      if (coverVersion(path) !== version) return
      if (isCoverRemoved(path)) return
      if (!found) {
        noCover[key] = Date.now()
        state.coverMisses++
        await cacheSet(NO_COVER, { ...noCover })
        return
      }
      const { blob, trackOnly } = found
      // A solo stem sidecar belongs to one track even when the card just
      // gained it (e.g. after a YouTube fallback was saved and the page
      // reloaded before the track-covers index persisted). Keep it path-only
      // and remember that, instead of letting the album scope inherit it.
      if (trackOnly) {
        await storePathOnlyCover(path, blob)
        return
      }
      state.covers[path] = blob
      await cacheSet(coverKey(path), blob)
      // A path-only cover (such as a YouTube thumbnail) is never linked to
      // an album, including when wantCover later reads it from the card.
      // Link both scopes synchronously before persisting, so a concurrent
      // setPathCover cannot leave one of them pointing at this track.
      if (!trackCovers.has(path)) {
        let linked = false
        if (album?.key) {
          const current = state.scopedCovers[album.key]
          if (!current || !state.covers[current]) {
            state.scopedCovers[album.key] = path
            linked = true
          }
        }
        if (album) {
          const current = state.albumCovers[album.title]
          if (!current || !state.covers[current]) {
            state.albumCovers[album.title] = path
            linked = true
          }
        }
        if (linked) {
          await Promise.all([
            cacheSet(SCOPED_COVERS, { ...state.scopedCovers }),
            cacheSet(ALBUM_COVERS, { ...state.albumCovers }),
          ])
        }
      }
    } catch {
      // Not remembered as missing: a later page load asks again.
    } finally {
      pendingCovers.delete(key)
    }
  })
  pump()
}

const pendingInfo = new Set<string>()
let found: Record<string, number> = {}
let foundYears: Record<string, number> = {}
let foundQualities: EnrichmentModel['qualities'] = {}
let foundFiles: Record<string, FileFacts> = {}
let missedFiles: Record<string, number> = {}
let flush: ReturnType<typeof setTimeout> | undefined
function saveInfo(): void {
  flush = undefined
  Object.assign(state.durations, found)
  Object.assign(state.years, foundYears)
  Object.assign(state.qualities, foundQualities)
  Object.assign(state.files, foundFiles)
  Object.assign(state.unmeasured, missedFiles)
  found = {}
  foundYears = {}
  foundQualities = {}
  foundFiles = {}
  missedFiles = {}
  void cacheSet(DURATIONS, { ...state.durations })
  void cacheSet(NO_DURATION, { ...noDuration })
  void cacheSet(YEARS, { ...state.years })
  void cacheSet(NO_YEAR, { ...noYear })
  // Raw copies: IndexedDB cannot clone the reactive proxies of nested objects (it dropped them before 2026-09-30).
  void cacheSet(QUALITIES, { ...toRaw(state.qualities) })
  void cacheSet(NO_QUALITY, { ...noQuality })
  void cacheSet(FILES, { ...toRaw(state.files) })
  void cacheSet(NO_SIZE, { ...state.unmeasured })
}

/** One metadata read of a file: its duration and the year of its tags, whichever are missing. */
function wantInfo(path: string): void {
  if (pendingInfo.has(path)) return
  pendingInfo.add(path)
  state.pending++
  durationTasks.push(async () => {
    try {
      const info = await mediaInfo(http, path)
      if (info && info.bytes > 0)
        foundFiles[path] = {
          bytes: info.bytes,
          format: info.format,
          sampleRate: info.sampleRate,
          bitDepth: info.bitDepth,
          bitRate: info.bitRate,
          channels: info.channels,
        }
      // No size (the file is gone or unreadable): not asked again on every visit to Space.
      else missedFiles[path] = Date.now()
      if (info?.durationMs) found[path] = info.durationMs
      else noDuration[path] = Date.now()
      if (info?.year) foundYears[path] = info.year
      else noYear[path] = Date.now()
      if (info?.sampleRate)
        foundQualities[path] = { sampleRate: info.sampleRate, bitDepth: info.bitDepth, bitRate: info.bitRate }
      else noQuality[path] = Date.now()
    } catch {
      // Asked again on a later load.
    } finally {
      pendingInfo.delete(path)
      state.pending--
      // Batched, so lists re-render once per second, not once per track.
      flush ??= setTimeout(saveInfo, 1000)
    }
  })
  pump()
}

/**
 * Queues metadata reads for tracks the database gives no duration. A CUE
 * track is left out: its file holds the whole sheet, so the file's length is
 * not the track's.
 */
export function wantDurations(tracks: readonly Pick<Track, 'path' | 'durationMs' | 'cue'>[]): void {
  if (!connection.media) return
  for (const track of tracks) {
    const path = track.path
    if (!path || track.cue || track.durationMs !== null || state.durations[path] || recent(noDuration[path])) continue
    wantInfo(path)
  }
}

/** The media route gave no size for this file within the last week (owner, 2026-09-29). */
export const sizeUnreadable = (path: string): boolean => recent(state.unmeasured[path])

/**
 * Queues a metadata read for every track whose file is not measured yet (card
 * space). A file the route gave no size for is asked again after a week, not
 * on every visit.
 */
export function wantSizes(tracks: readonly Pick<Track, 'path'>[]): void {
  if (!connection.media) return
  for (const track of tracks)
    if (track.path && !state.files[track.path] && !sizeUnreadable(track.path)) wantInfo(track.path)
}

let walking: Promise<boolean | null> | null = null
/**
 * The whole card in one request (combined-009): every audio file's size,
 * format, quality, duration and year from the service's walk, in place of one
 * media read per file. A library file a complete walk did not find is gone
 * (unreadable). A CUE image's length is not its tracks', so it gives no
 * duration. Null where the image has no such route (measure file by file),
 * false when the walk failed (the view offers to measure again).
 */
export function measureCard(libraryPaths: readonly string[], cueImages: ReadonlySet<string>): Promise<boolean | null> {
  walking ??= (async () => {
    state.pending++
    try {
      await enrichmentLoaded()
      const tree = await readCardTree(http)
      if (!tree) return null
      const now = Date.now()
      const seen = new Set<string>()
      const walk = { lyrics: [] as string[], images: [] as string[] }
      for (const file of tree.files) {
        if (file.kind === 'lyrics') walk.lyrics.push(file.path)
        else if (file.kind === 'image') walk.images.push(file.path)
        if (!file.audio) continue
        const { path } = file
        const { durationMs, year, ...facts } = file.audio
        seen.add(path)
        foundFiles[path] = facts
        if (cueImages.has(path)) {
          // Its tracks' durations come from the sheet.
        } else if (durationMs) found[path] = durationMs
        else noDuration[path] = now
        if (year) foundYears[path] = year
        else noYear[path] = now
        if (facts.sampleRate)
          foundQualities[path] = { sampleRate: facts.sampleRate, bitDepth: facts.bitDepth, bitRate: facts.bitRate }
        else noQuality[path] = now
      }
      // Found again: no longer unreadable.
      state.unmeasured = Object.fromEntries(Object.entries(state.unmeasured).filter(([path]) => !seen.has(path)))
      if (!tree.truncated) for (const path of libraryPaths) if (!seen.has(path)) missedFiles[path] = now
      state.walk = walk
      saveInfo()
      return true
    } catch {
      return false
    } finally {
      state.pending--
      walking = null
    }
  })()
  return walking
}

/** Measures one track's file (the Now tab's facts), unless known or lately unreadable. */
export function wantFileFacts(track: Pick<Track, 'path'> | null): void {
  const path = track?.path
  if (!connection.media || !path || state.files[path] || sizeUnreadable(path)) return
  wantInfo(path)
}

/** Forgets the measured (and unreadable) files so the card space view reads them again. */
export async function forgetSizes(): Promise<void> {
  state.files = {}
  state.unmeasured = {}
  await cacheSet(FILES, {})
  await cacheSet(NO_SIZE, {})
}

/**
 * The quality of a release: its first member's sample rate and bit depth
 * (FLAC and WAV through the media route; MP3 and AAC with the next image).
 * Read with the year, so asking for both costs one request.
 */
export function albumQuality(
  album: { paths?: Readonly<Record<string, string>> },
  artist: string | null = null,
): { path: string; sampleRate: number; bitDepth: number | null; bitRate?: number | null } | null {
  const path = album.paths?.[artist ?? ''] ?? album.paths?.['']
  if (!path) return null
  const quality = state.qualities[path]
  if (quality) return { path, ...quality }
  if (connection.media && !recent(noQuality[path])) wantInfo(path)
  return null
}

/**
 * The year of a release: its first member's DATE tag (stock keeps no year).
 * Read once per album scope, like its cover; files without a DATE tag (every
 * MP3 and AAC until the gateway reads their tags) are asked again after a week.
 */
export function albumYear(
  album: { paths?: Readonly<Record<string, string>> },
  artist: string | null = null,
): number | null {
  const path = album.paths?.[artist ?? ''] ?? album.paths?.['']
  if (!path) return null
  const year = state.years[path]
  if (year) return year
  if (connection.media && !recent(noYear[path])) wantInfo(path)
  return null
}

/** A member path for an album scope that is not hidden in this browser. */
function albumMemberPath(album: { paths?: Readonly<Record<string, string>> }, artist: string | null): string | null {
  const paths = album.paths
  if (!paths) return null
  const preferred = artist ? paths[artist] : paths['']
  const candidates = preferred ? [preferred, ...Object.values(paths)] : Object.values(paths)
  return candidates.find((path) => Boolean(path) && !isCoverRemoved(path) && !trackCovers.has(path)) ?? null
}

/**
 * The cover of a title group, or of one artist's release in it. A title-only
 * association (kept from earlier sessions) is used for a scope only when the
 * title has a single track artist, so homonymous albums never share a cover.
 */
export function albumCover(
  album: { title: string; trackArtists: readonly string[]; paths?: Readonly<Record<string, string>> },
  artist: string | null = null,
): Blob | null {
  const member = artist
    ? (state.scopedCovers[scopeKey(album.title, artist)] ??
      (album.trackArtists.length <= 1 ? state.albumCovers[album.title] : undefined))
    : state.albumCovers[album.title]
  const cover = member ? (state.covers[member] ?? null) : null
  // Media: read the scope's first non-hidden member's cover (embedded or
  // folder) once; a hidden member's route would answer 204 and mark the
  // whole album missing.
  const path = albumMemberPath(album, artist)
  if (!cover && path) {
    const key = artist ? scopeKey(album.title, artist) : JSON.stringify([album.title])
    wantCover(key, path, { title: album.title, key: artist ? key : null })
  }
  return cover
}

/**
 * Whether a release's cover is known, without reading anything: found before
 * (kept in this browser), recently missing, or not asked yet.
 */
export function albumCoverState(
  album: { title: string; trackArtists: readonly string[] },
  artist: string | null = null,
): 'found' | 'missing' | 'unknown' {
  const member = artist
    ? (state.scopedCovers[scopeKey(album.title, artist)] ??
      (album.trackArtists.length <= 1 ? state.albumCovers[album.title] : undefined))
    : state.albumCovers[album.title]
  if (member) return 'found'
  const key = artist ? scopeKey(album.title, artist) : JSON.stringify([album.title])
  // Read the miss count too, so a view follows a cover found missing later.
  return state.coverMisses >= 0 && recent(noCover[key]) ? 'missing' : 'unknown'
}

/** What this browser already holds for a track's cover, without fetching. */
export interface CoverCacheInfo {
  /** A cached image under the track's own path. */
  own: boolean
  /** The member path whose cached image the track inherits (album association). */
  member: string | null
}

export function coverCacheInfo(track: Pick<Track, 'path' | 'album' | 'artist'>): CoverCacheInfo {
  const own = Boolean(track.path && state.covers[track.path])
  if (!track.album) return { own, member: own && track.path ? track.path : null }
  const key = track.artist ? scopeKey(track.album, track.artist) : null
  const scoped = key ? state.scopedCovers[key] : undefined
  const legacy = state.albumCovers[track.album]
  const member = scoped ?? (legacy && track.path && folderOf(legacy) === folderOf(track.path) ? legacy : undefined)
  return { own, member: member && state.covers[member] ? member : null }
}

/**
 * Forgets one track's cached cover: the memory blob, its IndexedDB entry,
 * album/scoped associations pointing only at this path, and remembers the
 * path and its album keys as missing. Shared images owned by other paths are
 * left untouched, so the album and neighbours keep their picture.
 */
export async function forgetCover(path: string): Promise<void> {
  // Invalidate queued reads before any await so a late album-scope wantCover
  // cannot write the blob or association back while IndexedDB is busy.
  bumpCoverVersion(path)
  state.covers = Object.fromEntries(Object.entries(state.covers).filter(([name]) => name !== path))
  if (trackCovers.delete(path)) await saveTrackCovers()
  await cacheDelete(coverKey(path))
  const missing = new Set<string>([path])
  const albumCovers: Record<string, string> = {}
  for (const [title, member] of Object.entries(state.albumCovers)) {
    if (member !== path) {
      albumCovers[title] = member
      continue
    }
    missing.add(JSON.stringify([title]))
  }
  state.albumCovers = albumCovers
  const scopedCovers: Record<string, string> = {}
  for (const [key, member] of Object.entries(state.scopedCovers)) {
    if (member !== path) {
      scopedCovers[key] = member
      continue
    }
    missing.add(key)
    try {
      const parsed = JSON.parse(key) as unknown
      if (Array.isArray(parsed) && typeof parsed[0] === 'string') missing.add(JSON.stringify([parsed[0]]))
    } catch {
      // Not a scope key we created; keep the key itself only.
    }
  }
  state.scopedCovers = scopedCovers
  const now = Date.now()
  for (const key of missing) noCover[key] = now
  await cacheSet(ALBUM_COVERS, { ...state.albumCovers })
  await cacheSet(SCOPED_COVERS, { ...state.scopedCovers })
  await cacheSet(NO_COVER, { ...noCover })
  state.coverMisses++
}

/**
 * Drops album-scope associations that point at one track. Called when the
 * track gets a path-only cover, so an earlier wantCover link (for example one
 * that read the freshly saved stem sidecar while the index refreshed) cannot
 * make its album neighbours inherit that cover.
 */
function unlinkAlbumCovers(path: string): boolean {
  const albumCovers = Object.fromEntries(Object.entries(state.albumCovers).filter(([, member]) => member !== path))
  const scopedCovers = Object.fromEntries(Object.entries(state.scopedCovers).filter(([, member]) => member !== path))
  const changed =
    Object.keys(albumCovers).length !== Object.keys(state.albumCovers).length ||
    Object.keys(scopedCovers).length !== Object.keys(state.scopedCovers).length
  if (!changed) return false
  state.albumCovers = albumCovers
  state.scopedCovers = scopedCovers
  return true
}

/**
 * Persist a cover read for one track's own path (such as a solo stem
 * sidecar) without linking it to an album scope: the track shows it while
 * its album neighbours stay empty.
 */
async function storePathOnlyCover(path: string, blob: Blob): Promise<void> {
  state.covers[path] = blob
  const added = !trackCovers.has(path)
  if (added) trackCovers.add(path)
  const unlinked = unlinkAlbumCovers(path)
  await cacheSet(coverKey(path), blob)
  if (added) await saveTrackCovers()
  if (unlinked) {
    await Promise.all([
      cacheSet(ALBUM_COVERS, { ...state.albumCovers }),
      cacheSet(SCOPED_COVERS, { ...state.scopedCovers }),
    ])
  }
}

/**
 * Store a cover only for the track's own path, without linking it to an
 * album scope: the YouTube fallback thumbnail is one track's cover, not the
 * release's. Survives reloads through its own IndexedDB path list.
 */
export async function setPathCover(path: string, blob: Blob): Promise<void> {
  state.covers[path] = blob
  trackCovers.add(path)
  const unlinked = unlinkAlbumCovers(path)
  await cacheSet(coverKey(path), blob)
  await saveTrackCovers()
  if (unlinked) {
    await cacheSet(ALBUM_COVERS, { ...state.albumCovers })
    await cacheSet(SCOPED_COVERS, { ...state.scopedCovers })
  }
  noCover = Object.fromEntries(Object.entries(noCover).filter(([k]) => k !== path))
  await cacheSet(NO_COVER, { ...noCover })
  clearCoverRemoved(path)
  bumpCoverVersion(path)
}

/**
 * Immediately store a fetched or uploaded custom cover in memory and
 * IndexedDB. A track without an album (or a local restore) is kept path-only.
 */
export async function setCustomCover(
  track: { path: string; album?: string | null; artist?: string | null },
  blob: Blob,
): Promise<void> {
  state.covers[track.path] = blob
  await cacheSet(coverKey(track.path), blob)
  if (!track.album) {
    if (!trackCovers.has(track.path)) {
      trackCovers.add(track.path)
      await saveTrackCovers()
    }
  } else {
    if (trackCovers.delete(track.path)) await saveTrackCovers()
    if (!state.albumCovers[track.album]) {
      state.albumCovers[track.album] = track.path
      await cacheSet(ALBUM_COVERS, { ...state.albumCovers })
    }
    if (track.artist) {
      const scoped = scopeKey(track.album, track.artist)
      state.scopedCovers[scoped] = track.path
      await cacheSet(SCOPED_COVERS, { ...state.scopedCovers })
    }
  }
  noCover = Object.fromEntries(Object.entries(noCover).filter(([k]) => k !== track.path))
  await cacheSet(NO_COVER, { ...noCover })
  clearCoverRemoved(track.path)
  bumpCoverVersion(track.path)
}

/**
 * Reads a release's cover again (after one was saved beside its tracks),
 * forgetting that it had none. Only the member read for this scope loses
 * its removed status, and only after a picture was actually obtained.
 */
export async function recheckAlbumCover(
  album: { title: string; trackArtists: readonly string[]; paths?: Readonly<Record<string, string>> },
  artist: string | null = null,
): Promise<void> {
  const key = artist ? scopeKey(album.title, artist) : JSON.stringify([album.title])
  noCover = Object.fromEntries(Object.entries(noCover).filter(([name]) => name !== key))
  await cacheSet(NO_COVER, { ...noCover })
  const paths = album.paths ?? {}
  const path = paths[artist ?? ''] ?? paths[''] ?? Object.values(paths)[0]
  if (!path) {
    albumCover(album, artist)
    return
  }
  bumpCoverVersion(path)
  let found: { blob: Blob; trackOnly: boolean } | null = null
  try {
    if (cardTransport()) found = await restoreCardCover(path)
    else if (connection.media) found = await mediaCover(http, path)
  } catch {
    found = null
  }
  if (!found) {
    albumCover(album, artist)
    return
  }
  clearCoverRemoved(path)
  if (found.trackOnly) {
    await storePathOnlyCover(path, found.blob)
    noCover = Object.fromEntries(Object.entries(noCover).filter(([name]) => name !== path && name !== key))
    await cacheSet(NO_COVER, { ...noCover })
    return
  }
  const blob = found.blob
  if (trackCovers.delete(path)) await saveTrackCovers()
  state.covers[path] = blob
  await cacheSet(coverKey(path), blob)
  if (artist) {
    const scoped = scopeKey(album.title, artist)
    const current = state.scopedCovers[scoped]
    if (!current || !state.covers[current]) {
      state.scopedCovers[scoped] = path
      await cacheSet(SCOPED_COVERS, { ...state.scopedCovers })
    }
  }
  const member = state.albumCovers[album.title]
  if (!member || !state.covers[member]) {
    state.albumCovers[album.title] = path
    await cacheSet(ALBUM_COVERS, { ...state.albumCovers })
  }
  noCover = Object.fromEntries(Object.entries(noCover).filter(([name]) => name !== path && name !== key))
  await cacheSet(NO_COVER, { ...noCover })
  albumCover(album, artist)
}

function rememberDuration(track: Track): void {
  // A CUE track's duration belongs to the track, not to the file it shares.
  if (!track.path || track.cue || !track.durationMs || state.durations[track.path] === track.durationMs) return
  state.durations[track.path] = track.durationMs
  void cacheSet(DURATIONS, { ...state.durations })
}

const same = (a: Track | null, b: Track | null) =>
  a !== null && b !== null && a.path === b.path && a.title === b.title && a.queuePosition === b.queuePosition

let reading: string | null = null
/** Tracks whose cover was already tried in this session (stock may have none). */
const attempted = new Set<string>()

/** Reads the current cover once per track, guarded by reads before and after. */
async function observeCover(session: GatewaySession, track: Track): Promise<void> {
  // With online covers on, stock's current cover may be an iTunes guess: never keep it as the album's.
  if (playerOptions.onlineCovers) return
  if (!track.path || state.covers[track.path] || reading !== null || attempted.has(track.path)) return
  reading = track.path
  attempted.add(track.path)
  try {
    const before = (await readPlayback(session)).track
    if (!same(before, track)) return
    const cover = await currentCover(http)
    const after = (await readPlayback(session)).track
    if (!cover || !same(after, track) || !track.path) return
    state.covers[track.path] = cover
    await cacheSet(coverKey(track.path), cover)
    if (track.album && !state.albumCovers[track.album]) {
      state.albumCovers[track.album] = track.path
      await cacheSet(ALBUM_COVERS, { ...state.albumCovers })
    }
    const scoped = track.album && track.artist ? scopeKey(track.album, track.artist) : null
    if (scoped && !state.scopedCovers[scoped]) {
      state.scopedCovers[scoped] = track.path
      await cacheSet(SCOPED_COVERS, { ...state.scopedCovers })
    }
  } catch {
    // No association without both reads; try again on the next observation.
  } finally {
    reading = null
  }
}

onSessionOpened((session) => {
  attempted.clear()
  session.onRecord((record) => {
    if (record.tag !== 'a202') return
    const track: Track | null = currentPlayback(session).track
    if (!track) return
    rememberDuration(track)
    void observeCover(session, track)
  })
})
