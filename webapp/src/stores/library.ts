/**
 * The collection as the stock databases hold it, read through the gateway's
 * data level. Browsing needs no owner session. Reads are bounded like the
 * reference Library; a failed read keeps what was shown before.
 *
 * A snapshot is cached in IndexedDB with the library signature (counts,
 * latest addition, highest ID from library_summary): while the signature is
 * unchanged, the page opens from the cache without paging the player.
 */
import { computed, markRaw, reactive, readonly, toRaw } from 'vue'
import { albumScope, featuredChoice, groupAlbums, groupReleases } from '../domain/album'
import { groupArtists } from '../domain/artist'
import { groupGenres } from '../domain/genre'
import { librarySignature, type LibrarySummary } from '../domain/library'
import type { Playlist } from '../domain/playlist'
import type { LibraryTrack } from '../domain/track'
import { librarySummary, libraryTracks, playlists as playlistRows } from '../gateway/library'
import { onlineOptions, playerBattery, playerLanguage } from '../gateway/settings'
import { adoptBattery, adoptOnlineOptions } from './playerOptions'
import { adoptPlayerLanguage } from '../i18n'
import { cacheGet, cacheSet } from '../lib/idb'
import { http } from './connection'
import { albumCoverState, enrichment, wantDurations } from './enrichment'
import { hostState, isPodcastTrack } from './hostState'

/** Match the host manifest limit so the last files in path order are visible. */
export const MAX_TRACKS = 20_000
const PAGE = 500
const SNAPSHOT = 'collection:v1'

type Status = 'idle' | 'loading' | 'ready' | 'failed'

interface Snapshot {
  signature: string
  /** When the snapshot was read from the player (ms); absent in older caches. */
  savedAt?: number
  tracks: LibraryTrack[]
  favorites: LibraryTrack[]
  playlists: Playlist[]
}

interface LibraryModel {
  summary: LibrarySummary | null
  tracks: LibraryTrack[]
  favorites: LibraryTrack[]
  playlists: Playlist[]
  status: Status
  /** More tracks exist than MAX_TRACKS. */
  truncated: boolean
  /** Where the shown collection comes from: the player, or a saved copy while it is unreachable. */
  source: 'player' | 'saved' | null
  /** When the shown collection was read from the player (ms), when known. */
  savedAt: number | null
}

const state = reactive<LibraryModel>({
  summary: null,
  tracks: [],
  favorites: [],
  playlists: [],
  status: 'idle',
  truncated: false,
  source: null,
  savedAt: null,
})
export const library = readonly(state)

/** Apply saved metadata overrides (artist/album) and fill missing durations. */
function enriched(tracks: readonly LibraryTrack[]): LibraryTrack[] {
  const overrides = hostState.trackOverrides
  return tracks.map((track) => {
    let next = track
    const ov = track.path ? overrides[track.path] : undefined
    if (ov) {
      next = {
        ...next,
        ...(ov.title ? { title: ov.title } : {}),
        ...(ov.artist !== undefined ? { artist: ov.artist || null } : {}),
        ...(ov.album !== undefined ? { album: ov.album || null } : {}),
      }
    }
    if (next.durationMs !== null || !next.path || next.cue) return next
    const observed = enrichment.durations[next.path]
    if (observed) return { ...next, durationMs: observed }
    const facts = enrichment.files[next.path]
    const bitRate = facts?.bitRate ?? enrichment.qualities[next.path]?.bitRate
    if (facts && facts.bytes > 0 && bitRate && bitRate > 0) {
      return { ...next, durationMs: Math.round((facts.bytes * 8 * 1000) / bitRate) }
    }
    return next
  })
}
export const allTracks = computed(() => enriched(state.tracks))
const VIDEO_EXT_RE = /\.(mp4|m4v|mkv|webm|avi|mov)$/i
function isVideoPath(path: string | null | undefined): boolean {
  return Boolean(path && VIDEO_EXT_RE.test(path))
}

/** Music-only tracks: podcasts (by configured folder/genre) and videos stay out of Music. */
const musicRaw = computed(() => state.tracks.filter((track) => !isPodcastTrack(track) && !isVideoPath(track.path)))
export const podcastTracks = computed(() =>
  enriched(state.tracks.filter((track) => isPodcastTrack(track) && !isVideoPath(track.path))),
)
export const tracks = computed(() => enriched(musicRaw.value))
export const favorites = computed(() => enriched(state.favorites))
/** Stock title groups: an album page shows one, with its artists as filters. */
export const titleGroups = computed(() => groupAlbums(musicRaw.value))
/** Albums as listed: title groups split into releases where one title holds several. */
export const albums = computed(() => groupReleases(musicRaw.value))
export const artists = computed(() => groupArtists(musicRaw.value))
export const genres = computed(() => groupGenres(musicRaw.value))
/** Library rows by path, for the context of what is playing (includes podcasts). */
export const trackByPath = computed(
  () => new Map(state.tracks.flatMap((track) => (track.path ? [[track.path, track] as const] : []))),
)

/** One album chosen at random per page load for the Home hero: named and with a cover (domain featuredChoice). */
const seed = Math.random()
let featuredKey: string | null = null
export const featuredAlbum = computed(() => {
  const chosen = featuredChoice(albums.value, (album) => albumCoverState(album, albumScope(album)), seed, featuredKey)
  featuredKey = chosen?.key ?? null
  return chosen
})

async function pages(query: string, params: Record<string, number> = {}): Promise<LibraryTrack[]> {
  const rows: LibraryTrack[] = []
  for (let offset = 0; offset < MAX_TRACKS; offset += PAGE) {
    const page = await http.data(query, { ...params, limit: PAGE, offset })
    rows.push(...libraryTracks(page))
    if (page.rows_returned < PAGE && !page.truncated) break
  }
  return rows
}

/** Re-reads the stored settings for the player card (battery); failures keep the last value. */
export async function refreshPlayerFacts(): Promise<void> {
  try {
    adoptBattery(playerBattery(await http.data('system_settings')))
  } catch {
    // Unreachable: the card keeps what it showed.
  }
}

/** Settings (player language) and counts; cheap, read before the collection. */
export async function loadLibraryFacts(): Promise<void> {
  const [settings, summary] = await Promise.allSettled([http.data('system_settings'), http.data('library_summary')])
  if (settings.status === 'fulfilled') {
    adoptPlayerLanguage(playerLanguage(settings.value))
    adoptOnlineOptions(onlineOptions(settings.value))
    adoptBattery(playerBattery(settings.value))
  }
  if (summary.status === 'fulfilled') state.summary = librarySummary(summary.value)
}

/**
 * The counts alone, again: a summary that failed while stock was busy (a
 * scan after USB storage mode outlasts the busy retries) left the player
 * card without its track count and the collection without its signature.
 */
export async function refreshSummary(): Promise<void> {
  try {
    state.summary = librarySummary(await http.data('library_summary'))
  } catch {
    // Still busy or unreachable: the next look tries again.
  }
}

function apply(snapshot: Omit<Snapshot, 'signature'>, source: 'player' | 'saved' = 'player'): void {
  state.source = source
  state.savedAt = snapshot.savedAt ?? null
  // Keep large track/favorite/playlist arrays non-deeply reactive (shallow entries)
  // so 5,000-20,000 tracks do not allocate deep Vue proxies.
  state.tracks = snapshot.tracks.map((track) => markRaw(track))
  state.favorites = snapshot.favorites.map((track) => markRaw(track))
  state.playlists = snapshot.playlists.map((list) => markRaw(list))
  state.truncated = (state.summary?.tracks ?? 0) > MAX_TRACKS
  state.status = 'ready'
  // Durations the database lacks come from the files when the gateway serves media.
  if (source === 'player') wantDurations(snapshot.tracks)
}

/**
 * Tracks, favorites and playlists. Uses the cached snapshot when the library
 * signature is unchanged unless `force` (the refresh button, a finished scan).
 */
let collectionLoad: Promise<void> | null = null
let refreshRequested = 0

export function loadCollection(force = false): Promise<void> {
  if (collectionLoad) {
    if (force) refreshRequested++
    return collectionLoad
  }
  collectionLoad = (async () => {
    try {
      let startedAtRevision
      do {
        startedAtRevision = refreshRequested
        await readCollection(force)
        force = true
      } while (startedAtRevision !== refreshRequested)
    } finally {
      collectionLoad = null
    }
  })()
  return collectionLoad
}

async function readCollection(force: boolean): Promise<void> {
  state.status = state.tracks.length ? state.status : 'loading'
  if (force) await loadLibraryFacts()
  const signature = state.summary ? librarySignature(state.summary) : null
  if (!force && signature) {
    const cached = await cacheGet<Snapshot>(SNAPSHOT)
    if (cached?.signature === signature) {
      apply(cached)
      return
    }
  }
  state.status = 'loading'
  try {
    const [trackRows, favoriteRows, lists] = await Promise.all([
      pages('tracks'),
      pages('favorites'),
      http.data('playlists'),
    ])
    const snapshot = { savedAt: Date.now(), tracks: trackRows, favorites: favoriteRows, playlists: playlistRows(lists) }
    // Save before showing: what is on screen has its saved copy already committed, so a reload
    // interrupted right after the collection appears still opens the saved copy when unreachable.
    if (signature) await cacheSet(SNAPSHOT, { signature, ...snapshot })
    apply(snapshot)
    if (!signature) void refreshSummary()
  } catch {
    state.status = state.tracks.length ? 'ready' : 'failed'
  }
}

/**
 * The collection's saved copy in step with what a refresh re-read, under the
 * signature of fresh counts, so the next visit neither reloads everything
 * nor shows the old lists.
 */
async function resave(): Promise<void> {
  let summary: LibrarySummary | null
  try {
    summary = librarySummary(await http.data('library_summary'))
  } catch {
    return
  }
  if (!summary) return
  state.summary = summary
  await cacheSet(SNAPSHOT, {
    signature: librarySignature(summary),
    savedAt: Date.now(),
    tracks: toRaw(state.tracks),
    favorites: toRaw(state.favorites),
    playlists: toRaw(state.playlists),
  })
}

/** Re-reads only the favorites, after a like or unlike, or a favorite removed from its row. */
export async function refreshFavorites(): Promise<void> {
  if (state.source !== 'player') return
  try {
    state.favorites = await pages('favorites')
    await resave()
  } catch {
    // The next collection load catches up: the favorites count is part of its signature.
  }
}

/** Re-reads only the playlists (names, positions, member counts), after a playlist change. */
export async function refreshPlaylists(): Promise<void> {
  if (state.source !== 'player') return
  try {
    state.playlists = playlistRows(await http.data('playlists'))
    await resave()
  } catch {
    // The next collection load catches up: the playlist count is part of its signature.
  }
}

/**
 * The last saved snapshot, whatever its signature, for browsing while the
 * player is unreachable (plan M6). Playback and changes stay disabled; the
 * shown copy is labelled with its date.
 */
export async function loadSavedCollection(): Promise<boolean> {
  if (state.tracks.length) {
    state.source = 'saved'
    return true
  }
  const cached = await cacheGet<Snapshot>(SNAPSHOT).catch(() => undefined)
  if (!cached?.tracks.length) return false
  apply(cached, 'saved')
  return true
}

/** Stock play history (RECORD_SONG), newest first. */
export async function loadRecentlyPlayed(limit = 12): Promise<LibraryTrack[]> {
  return enriched(libraryTracks(await http.data('recently_played', { limit })))
}

/**
 * Tracks of one custom playlist (data level, ID order). The query addresses
 * the list by CUSTOM_PLAYLIST_INDEX.LIST_ID, not its row ID: the first list
 * has LIST_ID 0 (found on the emulator).
 */
export async function loadPlaylistTracks(listId: number): Promise<LibraryTrack[]> {
  return enriched(await pages('playlist_tracks', { id: listId }))
}
