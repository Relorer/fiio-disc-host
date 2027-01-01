/**
 * Shared Host media-server state stored on the player's TF card via
 * GET/PUT /api/host/state (backed by .fiio-disc-host/state.json) and cached
 * locally in localStorage for instant startup.
 *
 * Holds:
 *  - Podcast genre/folder rules (tracks matching them leave Music sections)
 *  - Movie and Series folder paths
 *  - Default import folders for Music, Podcasts, Movies, Series
 *  - Likes (favorites) synced across browsers via the player card
 *  - Playlists synced across browsers via the player card and exported as
 *    standard UTF-8 .m3u8 files under /Playlists/
 */
import { refreshCardIndex, whenCardIndexIdle } from '../cardmode/client'
import { cardTransport, mockHostFiles } from '../gateway/address'
import { uploadUSB, usbFallbackReason } from './usb'
import { computed, reactive, readonly, ref } from 'vue'
import { encodeCardPath, fileStem } from '../cardmode/scan'
import { getManifest, manifestSnapshot, queueManifestRevalidation } from './manifestStore'
import { invalidateHostFolders } from './hostFolders'
import { applySyncedPreferences, collectLocalPreferences, onPreferenceWrite } from '../lib/storage'
import { withCoverPathLock } from '../lib/coverCoord'
import { clearCoverRemoved } from '../lib/mediaLookup'

export interface HostMediaSettings {
  podcastGenres: string[]
  podcastFolders: string[]
  movieFolders: string[]
  seriesFolders: string[]
  photoFolders: string[]
  bookFolders: string[]
  musicImportFolder: string
  podcastImportFolder: string
  movieImportFolder: string
  seriesImportFolder: string
  photoImportFolder: string
  autoSaveOnlineMedia: boolean
  invidiousMirrors: string[]
  invidiousQuality: 'm4a' | 'highest-wav'
}

export interface HostPlaylist {
  id: string
  name: string
  paths: string[]
  updatedAt: number
  /** True for auto-generated mixes synced from Home so updates/deletes stay isolated from user playlists. */
  generated?: boolean
  mixId?: string
}

export interface TrackMetaOverride {
  title?: string
  artist?: string
  album?: string
  coverUrl?: string
}

export interface PodcastSubscription {
  feedUrl: string
  title: string
  author: string
  imageUrl: string
  description?: string
  addedAt: number
  lastCheckedAt?: number
  lastOpenedAt?: number
  latestPublishedAt?: number
  latestEpisodeId?: string
  hasNewEpisodes?: boolean
}

export interface ListeningStatsPayload {
  byPath: Record<
    string,
    {
      path: string
      plays: number
      totalMs: number
      lastPlayedAt: number
      title: string
      artist: string
      album: string
      genre: string
    }
  >
  byDay: Record<string, { plays: number; ms: number }>
}

interface HostStatePayload {
  version: number
  settings: HostMediaSettings
  likes: string[]
  playlists: HostPlaylist[]
  trackOverrides?: Record<string, TrackMetaOverride>
  podcastSubscriptions?: PodcastSubscription[]
  browserPrefs?: Record<string, string>
  listeningStats?: ListeningStatsPayload
  updatedAt: number
}

export interface VideoItem {
  name: string
  title: string
  path: string
  folder: string
  group: string
  size: number
  mtime: number
}

export interface UploadItem {
  createOnly?: boolean
  relPath: string
  file: File
}

export interface UploadProgress {
  doneFiles: number
  totalFiles: number
  loadedBytes: number
  totalBytes: number
  fileLoadedBytes: number
  fileTotalBytes: number
  speedBps: number
  currentName: string
  transport?: 'usb' | 'wifi'
  fallbackReason?: string
}

const LOCAL_KEY = 'fiio-disc-host.state.v1'
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.avi', '.mov'])

export const DEFAULT_HOST_SETTINGS: HostMediaSettings = {
  podcastGenres: ['podcast', 'podcasts', 'подкаст', 'подкасты'],
  podcastFolders: ['/Podcasts'],
  movieFolders: ['/Movies'],
  seriesFolders: ['/Series'],
  photoFolders: ['/Photos', '/Google Photos'],
  bookFolders: ['/Books'],
  musicImportFolder: '/Music',
  podcastImportFolder: '/Podcasts',
  movieImportFolder: '/Movies',
  seriesImportFolder: '/Series',
  photoImportFolder: '/Photos',
  autoSaveOnlineMedia: true,
  invidiousMirrors: [],
  invidiousQuality: 'highest-wav',
}

const initialBrowserPrefs: Record<string, string> = {}
const initialOverrides: Record<string, TrackMetaOverride> = {}
const state = reactive({
  loaded: false,
  saving: false,
  playlistSyncFailed: false,
  settings: { ...DEFAULT_HOST_SETTINGS },
  likes: [] as string[],
  playlists: [] as HostPlaylist[],
  trackOverrides: initialOverrides,
  podcastSubscriptions: [] as PodcastSubscription[],
  browserPrefs: initialBrowserPrefs,
  listeningStats: null as ListeningStatsPayload | null,
  updatedAt: 0,
})

export const manifestRevision = ref(0)

export const hostState = readonly(state)
export const likedSet = computed(() => new Set(state.likes))

export function normalizeFolder(path: string): string {
  let clean = path.trim().replace(/\\/g, '/')
  if (!clean) return '/'
  if (!clean.startsWith('/')) clean = `/${clean}`
  clean = clean.replace(/\/+/g, '/')
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean
}

export function normalizeMirrorUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  if (!/^https?:\/\//i.test(trimmed)) return ''
  try {
    const parsed = new URL(trimmed)
    return parsed.origin + parsed.pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

function normalizeList(items: unknown, fallback: string[], asFolders: boolean): string[] {
  if (!Array.isArray(items)) return [...fallback]
  const out = items
    .map((x) => (typeof x === 'string' ? (asFolders ? normalizeFolder(x) : x.trim()) : ''))
    .filter((x) => x.length > 0)
  return [...new Set(out)]
}

function payload(): HostStatePayload {
  return {
    version: 1,
    settings: {
      ...state.settings,
      podcastGenres: [...state.settings.podcastGenres],
      podcastFolders: [...state.settings.podcastFolders],
      movieFolders: [...state.settings.movieFolders],
      seriesFolders: [...state.settings.seriesFolders],
      photoFolders: [...state.settings.photoFolders],
      bookFolders: [...state.settings.bookFolders],
      invidiousMirrors: [...state.settings.invidiousMirrors],
    },
    likes: [...state.likes],
    playlists: state.playlists.map((p) => ({ ...p, paths: [...p.paths] })),
    trackOverrides: { ...state.trackOverrides },
    podcastSubscriptions: state.podcastSubscriptions.map((s) => ({ ...s })),
    browserPrefs: { ...state.browserPrefs },
    listeningStats: state.listeningStats ?? undefined,
    updatedAt: state.updatedAt,
  }
}

function applyPayload(raw: Partial<HostStatePayload>): void {
  if (raw.settings && typeof raw.settings === 'object') {
    const s = raw.settings
    state.settings = {
      podcastGenres: normalizeList(s.podcastGenres, DEFAULT_HOST_SETTINGS.podcastGenres, false),
      podcastFolders: normalizeList(s.podcastFolders, DEFAULT_HOST_SETTINGS.podcastFolders, true),
      movieFolders: normalizeList(s.movieFolders, DEFAULT_HOST_SETTINGS.movieFolders, true),
      seriesFolders: normalizeList(s.seriesFolders, DEFAULT_HOST_SETTINGS.seriesFolders, true),
      photoFolders: normalizeList(s.photoFolders, DEFAULT_HOST_SETTINGS.photoFolders, true),
      bookFolders: normalizeList(s.bookFolders, DEFAULT_HOST_SETTINGS.bookFolders, true),
      musicImportFolder:
        typeof s.musicImportFolder === 'string' && s.musicImportFolder.trim()
          ? normalizeFolder(s.musicImportFolder)
          : DEFAULT_HOST_SETTINGS.musicImportFolder,
      podcastImportFolder:
        typeof s.podcastImportFolder === 'string' && s.podcastImportFolder.trim()
          ? normalizeFolder(s.podcastImportFolder)
          : DEFAULT_HOST_SETTINGS.podcastImportFolder,
      movieImportFolder:
        typeof s.movieImportFolder === 'string' && s.movieImportFolder.trim()
          ? normalizeFolder(s.movieImportFolder)
          : DEFAULT_HOST_SETTINGS.movieImportFolder,
      seriesImportFolder:
        typeof s.seriesImportFolder === 'string' && s.seriesImportFolder.trim()
          ? normalizeFolder(s.seriesImportFolder)
          : DEFAULT_HOST_SETTINGS.seriesImportFolder,
      photoImportFolder:
        typeof s.photoImportFolder === 'string' && s.photoImportFolder.trim()
          ? normalizeFolder(s.photoImportFolder)
          : DEFAULT_HOST_SETTINGS.photoImportFolder,
      autoSaveOnlineMedia:
        typeof s.autoSaveOnlineMedia === 'boolean' ? s.autoSaveOnlineMedia : DEFAULT_HOST_SETTINGS.autoSaveOnlineMedia,
      invidiousMirrors: Array.isArray(s.invidiousMirrors)
        ? [
            ...new Set(
              s.invidiousMirrors.map((x) => (typeof x === 'string' ? normalizeMirrorUrl(x) : '')).filter(Boolean),
            ),
          ]
        : [],
      invidiousQuality: s.invidiousQuality === 'm4a' ? 'm4a' : 'highest-wav',
    }
  }
  if (Array.isArray(raw.likes)) {
    state.likes = [...new Set(raw.likes.filter((x): x is string => typeof x === 'string' && x.length > 0))]
  }
  if (Array.isArray(raw.playlists)) {
    state.playlists = raw.playlists
      .filter((p): p is HostPlaylist => typeof p.id === 'string' && typeof p.name === 'string')
      .filter((p) => !p.id.startsWith('m3u-'))
      .map((p) => ({
        id: p.id,
        name: p.name,
        paths: Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === 'string') : [],
        updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
        ...(p.generated && typeof p.mixId === 'string' ? { generated: true, mixId: p.mixId } : {}),
      }))
  }
  if (raw.trackOverrides && typeof raw.trackOverrides === 'object') {
    const clean: Record<string, TrackMetaOverride> = {}
    for (const [k, v] of Object.entries(raw.trackOverrides as Record<string, TrackMetaOverride | null>)) {
      if (v && typeof v === 'object') {
        const entry: TrackMetaOverride = {}
        if (typeof v.title === 'string' && v.title.trim()) entry.title = v.title.trim()
        if (typeof v.artist === 'string') entry.artist = v.artist.trim()
        if (typeof v.album === 'string') entry.album = v.album.trim()
        if (typeof v.coverUrl === 'string' && v.coverUrl.trim()) entry.coverUrl = v.coverUrl.trim()
        if (Object.keys(entry).length) clean[k] = entry
      }
    }
    state.trackOverrides = clean
  }
  if (Array.isArray(raw.podcastSubscriptions)) {
    state.podcastSubscriptions = (raw.podcastSubscriptions as (PodcastSubscription | null)[])
      .filter((s): s is PodcastSubscription => typeof s?.feedUrl === 'string' && s.feedUrl.trim().length > 0)
      .map((s) => ({
        feedUrl: s.feedUrl.trim(),
        title: typeof s.title === 'string' ? s.title : s.feedUrl,
        description: typeof s.description === 'string' ? podcastDescription(s.description) : undefined,
        lastCheckedAt: timestamp(s.lastCheckedAt),
        lastOpenedAt: timestamp(s.lastOpenedAt),
        latestPublishedAt: timestamp(s.latestPublishedAt),
        latestEpisodeId: typeof s.latestEpisodeId === 'string' ? s.latestEpisodeId : undefined,
        hasNewEpisodes: s.hasNewEpisodes === true,
        author: typeof s.author === 'string' ? s.author : '',
        imageUrl: typeof s.imageUrl === 'string' ? s.imageUrl : '',
        addedAt: typeof s.addedAt === 'number' ? s.addedAt : Date.now(),
      }))
  }
  if (raw.browserPrefs && typeof raw.browserPrefs === 'object') {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.browserPrefs)) {
      if (typeof v === 'string') clean[k] = v
    }
    state.browserPrefs = clean
  }
  if (raw.listeningStats && typeof raw.listeningStats === 'object') {
    const rs: Partial<ListeningStatsPayload> = raw.listeningStats
    if (rs.byPath && typeof rs.byPath === 'object' && rs.byDay && typeof rs.byDay === 'object') {
      state.listeningStats = { byPath: { ...rs.byPath }, byDay: { ...rs.byDay } }
    }
  }
  if (typeof raw.updatedAt === 'number') state.updatedAt = raw.updatedAt
}

function saveLocal(body?: string): void {
  try {
    localStorage.setItem(LOCAL_KEY, body ?? JSON.stringify(payload()))
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function loadLocal(): void {
  try {
    const text = localStorage.getItem(LOCAL_KEY)
    if (!text) return
    applyPayload(JSON.parse(text) as Partial<HostStatePayload>)
  } catch {
    // Ignore corrupt local cache.
  }
}

let loadingPromise: Promise<void> | null = null

/** Pull favorites (MY_LOVE) and custom playlists directly from stock song.db when available. */
async function syncFromStockDb(): Promise<void> {
  try {
    const [favRes, plRes] = await Promise.all([
      fetch('/api/stock-db/favorites', { cache: 'no-store' }),
      fetch('/api/stock-db/playlists', { cache: 'no-store' }),
    ])
    let changed = false
    if (favRes.ok) {
      const data = (await favRes.json()) as { favorites?: string[] }
      if (Array.isArray(data.favorites)) {
        for (const p of data.favorites) {
          if (typeof p === 'string' && p.startsWith('/') && !state.likes.includes(p)) {
            state.likes.push(p)
            changed = true
          }
        }
      }
    }
    if (plRes.ok) {
      const data = (await plRes.json()) as {
        playlists?: Array<{ id?: string; name?: string; paths?: string[] }>
      }
      if (Array.isArray(data.playlists)) {
        // Merge playlists from the player's own database with local custom, generated, and Disliked playlists.
        // Never duplicate a playlist that matches a local generated mix by name: keep the generated metadata
        // so refreshes overwrite it in place instead of multiplying entries.
        const localGenByName = new Map(
          state.playlists.filter((p) => p.generated && p.mixId).map((p) => [p.name.toLowerCase(), p] as const),
        )
        const stockPlaylists = data.playlists
          .filter((pl): pl is { id: string; name: string; paths: string[] } =>
            Boolean(pl.id && pl.name && Array.isArray(pl.paths)),
          )
          .map((pl) => {
            const gen = localGenByName.get(pl.name.toLowerCase())
            return {
              id: gen ? gen.id : pl.id,
              name: pl.name,
              paths: gen ? gen.paths : pl.paths.filter((x): x is string => typeof x === 'string'),
              updatedAt: gen ? gen.updatedAt : Date.now(),
              ...(gen ? { generated: true, mixId: gen.mixId } : {}),
            }
          })
        const stockIds = new Set(stockPlaylists.map((p) => p.id))
        const stockNames = new Set(stockPlaylists.map((p) => p.name.toLowerCase()))
        const keptLocal = state.playlists.filter(
          (p) => !p.id.startsWith('stock-') && !stockIds.has(p.id) && !stockNames.has(p.name.toLowerCase()),
        )
        state.playlists = [...stockPlaylists, ...keptLocal]
        changed = true
      }
    }
    if (changed) saveLocal()
  } catch {
    // Stock DB bridge unavailable or absent: keep only stock-prefixed entries.
  }
}

const statsSyncedListeners = new Set<(data: ListeningStatsPayload) => void>()

export function onHostStatsSynced(listener: (data: ListeningStatsPayload) => void): () => void {
  statsSyncedListeners.add(listener)
  if (state.listeningStats) listener(state.listeningStats)
  return () => statsSyncedListeners.delete(listener)
}

export function pushHostStats(data: ListeningStatsPayload): void {
  state.listeningStats = data
  void saveHostState()
}

let prefSaveTimer: ReturnType<typeof setTimeout> | null = null

onPreferenceWrite((key, value) => {
  if (value === null) Reflect.deleteProperty(state.browserPrefs, key)
  else state.browserPrefs[key] = value
  if (prefSaveTimer) clearTimeout(prefSaveTimer)
  prefSaveTimer = setTimeout(() => {
    prefSaveTimer = null
    void saveHostState()
  }, 300)
})

/** Flush current local preferences to /api/host/state before redirecting HTTP → HTTPS. */
export async function syncPrefsBeforeRedirect(): Promise<void> {
  if (prefSaveTimer) {
    clearTimeout(prefSaveTimer)
    prefSaveTimer = null
  }
  try {
    const localPrefs = collectLocalPreferences()
    if (!Object.keys(localPrefs).length) return
    const response = await fetch('/api/host/state', { cache: 'no-store' })
    if (response.ok) {
      const remote = (await response.json()) as Partial<HostStatePayload>
      applyPayload(remote)
    }
    state.browserPrefs = { ...state.browserPrefs, ...localPrefs }
    await saveHostState()
  } catch {
    // Non-fatal: proceed with redirect even if player didn't respond.
  }
}

export function loadHostState(): Promise<void> {
  loadingPromise ??= (async () => {
    loadLocal()
    const host = cardTransport() !== null
    try {
      if (!host) return
      const response = await fetch('/api/host/state', { cache: 'no-store' })
      if (response.ok) {
        const remote = (await response.json()) as Partial<HostStatePayload>
        if (!remote.updatedAt || remote.updatedAt >= state.updatedAt) {
          applyPayload(remote)
          if (remote.browserPrefs && Object.keys(remote.browserPrefs).length > 0) {
            applySyncedPreferences(state.browserPrefs)
          }
          if (state.listeningStats) {
            for (const listener of statsSyncedListeners) listener(state.listeningStats)
          }
          saveLocal()
        }
      }
    } catch {
      // Offline or older backend: keep local state.
    } finally {
      if (!Object.keys(state.browserPrefs).length) {
        state.browserPrefs = collectLocalPreferences()
      }
      if (host) await syncFromStockDb()
      state.loaded = true
    }
  })()
  return loadingPromise
}

export async function saveHostState(): Promise<boolean> {
  state.updatedAt = Date.now()
  state.saving = true
  try {
    const body = JSON.stringify(payload())
    saveLocal(body)
    if (!cardTransport()) return false
    const response = await fetch('/api/host/state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    return response.ok
  } catch {
    return false
  } finally {
    state.saving = false
  }
}

export async function setTrackMetaOverride(path: string, patch: TrackMetaOverride): Promise<void> {
  if (!path) return
  const next: TrackMetaOverride = { ...state.trackOverrides[path] }
  if (patch.artist !== undefined) next.artist = patch.artist.trim()
  if (patch.album !== undefined) next.album = patch.album.trim()
  if (patch.title !== undefined && patch.title.trim()) next.title = patch.title.trim()
  if (patch.coverUrl !== undefined && patch.coverUrl.trim()) next.coverUrl = patch.coverUrl.trim()
  state.trackOverrides[path] = next
  await saveHostState()
}

// The Host stores all subscriptions in a shared 4 MiB state file.
function podcastDescription(text?: string) {
  return text?.trim().slice(0, 4096) || undefined
}

function timestamp(value?: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

type PodcastUpdate = Partial<
  Pick<
    PodcastSubscription,
    'description' | 'lastCheckedAt' | 'lastOpenedAt' | 'latestPublishedAt' | 'latestEpisodeId' | 'hasNewEpisodes'
  >
>

export async function updatePodcastState(feedUrl: string, patch: PodcastUpdate) {
  const sub = state.podcastSubscriptions.find((s) => s.feedUrl === feedUrl)
  if (!sub) return
  Object.assign(sub, patch)
  sub.description = podcastDescription(sub.description)
  await saveHostState()
}

export async function subscribePodcast(sub: Omit<PodcastSubscription, 'addedAt'>): Promise<void> {
  if (!sub.feedUrl) return
  if (state.podcastSubscriptions.some((s) => s.feedUrl === sub.feedUrl)) return
  state.podcastSubscriptions.unshift({ ...sub, description: podcastDescription(sub.description), addedAt: Date.now() })
  await saveHostState()
}

export async function unsubscribePodcast(feedUrl: string): Promise<void> {
  state.podcastSubscriptions = state.podcastSubscriptions.filter((s) => s.feedUrl !== feedUrl)
  await saveHostState()
}

export function isPodcastSubscribed(feedUrl: string): boolean {
  return state.podcastSubscriptions.some((s) => s.feedUrl === feedUrl)
}

export async function updateHostSettings(patch: Partial<HostMediaSettings>): Promise<void> {
  applyPayload({ settings: { ...state.settings, ...patch } })
  await saveHostState()
}

/* ------------------------------------------- Podcast classification */

function pathUnderFolder(filePath: string, folder: string): boolean {
  const norm = normalizeFolder(folder).toLowerCase()
  const lower = filePath.toLowerCase()
  if (norm === '/') return true
  return lower === norm || lower.startsWith(`${norm}/`)
}

export function isPodcastTrack(track: { path?: string | null; genre?: string | null }): boolean {
  const p = track.path ?? ''
  if (p) {
    for (const folder of state.settings.podcastFolders) {
      if (folder && pathUnderFolder(p, folder)) return true
    }
  }
  const g = (track.genre ?? '').trim().toLowerCase()
  if (g) {
    for (const rule of state.settings.podcastGenres) {
      if (rule.trim().toLowerCase() === g) return true
    }
  }
  return false
}

/* ------------------------------------------------- Likes (favorites) */

export const DISLIKED_PLAYLIST_NAME = 'Disliked'

export const dislikedSet = computed(() => {
  const pl = state.playlists.find((p) => p.name.toLowerCase() === DISLIKED_PLAYLIST_NAME.toLowerCase())
  return new Set(pl?.paths ?? [])
})

export function isDisliked(path: string | null | undefined): boolean {
  return Boolean(path && dislikedSet.value.has(path))
}

export async function toggleDislike(path: string | null | undefined): Promise<boolean> {
  if (!path) return false
  let pl = state.playlists.find((p) => p.name.toLowerCase() === DISLIKED_PLAYLIST_NAME.toLowerCase())
  if (!pl) {
    pl = {
      id: `pl-disliked-${Date.now().toString(36)}`,
      name: DISLIKED_PLAYLIST_NAME,
      paths: [],
      updatedAt: Date.now(),
    }
    state.playlists.push(pl)
  }
  const idx = pl.paths.indexOf(path)
  const nowDisliked = idx < 0
  if (idx >= 0) {
    pl.paths.splice(idx, 1)
  } else {
    pl.paths.unshift(path)
    // Remove like if the track was previously liked.
    const likeIdx = state.likes.indexOf(path)
    if (likeIdx >= 0) {
      state.likes.splice(likeIdx, 1)
      void fetch('/api/stock-db/favorites/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      }).catch(() => undefined)
    }
  }
  pl.updatedAt = Date.now()
  await saveHostState()
  void exportPlaylistM3u8(pl)
  return nowDisliked
}

export function isLiked(path: string | null | undefined): boolean {
  return Boolean(path && likedSet.value.has(path))
}

export async function toggleLike(path: string | null | undefined): Promise<boolean> {
  if (!path) return false
  const idx = state.likes.indexOf(path)
  if (idx >= 0) {
    state.likes.splice(idx, 1)
  } else {
    state.likes.unshift(path)
    // Remove from Disliked playlist if present.
    const disliked = state.playlists.find((p) => p.name.toLowerCase() === DISLIKED_PLAYLIST_NAME.toLowerCase())
    if (disliked) {
      const dIdx = disliked.paths.indexOf(path)
      if (dIdx >= 0) {
        disliked.paths.splice(dIdx, 1)
        disliked.updatedAt = Date.now()
        void exportPlaylistM3u8(disliked)
      }
    }
  }
  // Best-effort sync directly into stock song.db MY_LOVE table.
  void fetch('/api/stock-db/favorites/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  }).catch(() => undefined)
  await saveHostState()
  return idx < 0
}

/* -------------------------------------------------- Playlists & M3U8 */

export function safePlaylistFilename(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]+/g, '_').trim()
  return `${cleaned || 'playlist'}.m3u8`
}

async function ensureDir(folder: string, known?: Set<string>, created?: Set<string>): Promise<void> {
  const clean = normalizeFolder(folder)
  if (clean === '/') return
  const parts = clean.split('/').filter(Boolean)
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    if (known?.has(acc)) continue
    try {
      const response = await fetch('/files' + encodeCardPath(acc) + '/', { method: 'MKCOL' })
      if (response.ok) created?.add(acc)
      if (response.ok || response.status === 405) known?.add(acc)
    } catch {
      // Directory may already exist.
    }
  }
}

async function deletePlaylistM3u8(name: string): Promise<void> {
  try {
    await fetch(`/files/Playlists/${encodeURIComponent(safePlaylistFilename(name))}`, {
      method: 'DELETE',
    })
  } catch {
    // Non-fatal: file may not exist.
  }
  try {
    await fetch('/api/stock-db/playlists/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
  } catch {
    // Stock DB write bridge may be unavailable.
  }
}

async function exportPlaylistM3u8(playlist: HostPlaylist): Promise<void> {
  try {
    await ensureDir('/Playlists')
    const lines = ['#EXTM3U', ...playlist.paths.map((p) => (p.startsWith('/') ? `..${p}` : p))]
    const body = `${lines.join('\n')}\n`
    await fetch(`/files/Playlists/${encodeURIComponent(safePlaylistFilename(playlist.name))}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'audio/x-mpegurl; charset=utf-8' },
      body,
    })
  } catch {
    // Non-fatal: JSON state stays authoritative.
  }
  try {
    await fetch('/api/stock-db/playlists/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: playlist.name, paths: playlist.paths }),
    })
  } catch {
    // Stock DB write bridge may be unavailable.
  }
}

export async function createHostPlaylist(name: string, paths: readonly string[] = []): Promise<HostPlaylist | null> {
  const trimmed = name.trim()
  if (!trimmed) return null
  const playlist: HostPlaylist = {
    id: `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: trimmed,
    paths: paths.filter(Boolean),
    updatedAt: Date.now(),
  }
  state.playlists.push(playlist)
  state.playlistSyncFailed = !(await saveHostState())
  void exportPlaylistM3u8(playlist)
  return playlist
}

export async function renameHostPlaylist(id: string, name: string): Promise<void> {
  const trimmed = name.trim()
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl || !trimmed) return
  const oldName = pl.name
  pl.name = trimmed
  pl.updatedAt = Date.now()
  state.playlistSyncFailed = !(await saveHostState())
  if (safePlaylistFilename(oldName) !== safePlaylistFilename(trimmed)) {
    void deletePlaylistM3u8(oldName)
  }
  void exportPlaylistM3u8(pl)
}

export async function deleteHostPlaylist(id: string): Promise<void> {
  const idx = state.playlists.findIndex((p) => p.id === id)
  if (idx < 0) return
  const [removed] = state.playlists.splice(idx, 1)
  state.playlistSyncFailed = !(await saveHostState())
  if (removed) void deletePlaylistM3u8(removed.name)
}

/**
 * Synchronize generated Home mixes into real player playlists (`hostState.playlists`).
 * Marks them with `generated: true` and `mixId` so they are updated/removed cleanly
 * without ever modifying user-created playlists.
 */
export async function syncGeneratedHostPlaylists(
  mixes: readonly { id: string; title: string; paths: string[] }[],
): Promise<void> {
  const wantedIds = new Set(mixes.map((m) => m.id))
  let changed = false

  // Remove stale generated playlists whose mix no longer exists.
  for (let i = state.playlists.length - 1; i >= 0; i--) {
    const pl = state.playlists[i]
    if (pl?.generated && pl.mixId && !wantedIds.has(pl.mixId)) {
      state.playlists.splice(i, 1)
      changed = true
      void deletePlaylistM3u8(pl.name)
    }
  }

  const now = Date.now()
  for (const mix of mixes) {
    // Deduplicate any stray duplicate generated or matching stock-* entries for this mix first.
    const existing = state.playlists.find((p) => p.generated && p.mixId === mix.id)
    for (let i = state.playlists.length - 1; i >= 0; i--) {
      const pl = state.playlists[i]
      if (!pl || pl === existing) continue
      if (pl.generated && pl.mixId === mix.id) {
        state.playlists.splice(i, 1)
        changed = true
      } else if (pl.id.startsWith('stock-') && pl.name.toLowerCase() === mix.title.toLowerCase()) {
        state.playlists.splice(i, 1)
        changed = true
      }
    }
    if (existing) {
      const samePaths =
        existing.paths.length === mix.paths.length && existing.paths.every((p, idx) => p === mix.paths[idx])
      if (existing.name !== mix.title || !samePaths) {
        const oldName = existing.name
        existing.name = mix.title
        existing.paths = [...mix.paths]
        existing.updatedAt = now
        changed = true
        if (safePlaylistFilename(oldName) !== safePlaylistFilename(mix.title)) {
          void deletePlaylistM3u8(oldName)
        }
        void exportPlaylistM3u8(existing)
      }
    } else {
      const created: HostPlaylist = {
        id: `gen-${mix.id.replace(/[^a-z0-9_-]/gi, '-')}`,
        name: mix.title,
        paths: [...mix.paths],
        updatedAt: now,
        generated: true,
        mixId: mix.id,
      }
      state.playlists.push(created)
      changed = true
      void exportPlaylistM3u8(created)
    }
  }

  if (changed) state.playlistSyncFailed = !(await saveHostState())
}

export function addTrackToHostPlaylist(id: string, path: string): Promise<void> {
  return addTracksToHostPlaylist(id, [path])
}

export async function addTracksToHostPlaylist(id: string, paths: readonly string[]): Promise<void> {
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl) return
  const present = new Set(pl.paths)
  const additions = [...new Set(paths)].filter((path) => path && !present.has(path))
  if (!additions.length) return
  pl.paths.push(...additions)
  pl.updatedAt = Date.now()
  state.playlistSyncFailed = !(await saveHostState())
  void exportPlaylistM3u8(pl)
}

export async function removeTrackFromHostPlaylist(id: string, path: string): Promise<void> {
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl) return
  const idx = pl.paths.indexOf(path)
  if (idx < 0) return
  pl.paths.splice(idx, 1)
  pl.updatedAt = Date.now()
  state.playlistSyncFailed = !(await saveHostState())
  void exportPlaylistM3u8(pl)
}

export async function moveTrackInHostPlaylist(id: string, from: number, to: number): Promise<void> {
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl || from === to || from < 0 || to < 0 || from >= pl.paths.length || to >= pl.paths.length) return
  const [moved] = pl.paths.splice(from, 1)
  if (!moved) return
  pl.paths.splice(to, 0, moved)
  pl.updatedAt = Date.now()
  state.playlistSyncFailed = !(await saveHostState())
  void exportPlaylistM3u8(pl)
}

/* ------------------------------------------- File upload & video list */

function putFileWithProgress(
  url: string,
  file: File,
  onBytes: (loaded: number) => void,
  signal?: AbortSignal,
  createOnly = false,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest()
    const onAbort = () => xhr.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (ok: boolean) => {
      signal?.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    xhr.open('PUT', url, true)
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    if (createOnly) xhr.setRequestHeader('If-None-Match', '*')
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onBytes(event.loaded)
    }
    xhr.onload = () => finish(xhr.status >= 200 && xhr.status < 300)
    xhr.onerror = () => finish(false)
    xhr.onabort = () => finish(false)
    xhr.send(file)
  })
}

export async function uploadFilesToCard(
  targetFolder: string,
  items: UploadItem[],
  onProgress?: (progress: UploadProgress) => void,
  options?: { signal?: AbortSignal; onFileDone?: (relPath: string) => void },
): Promise<{ uploaded: number; failed: number; cancelled: boolean }> {
  const signal = options?.signal
  const base = normalizeFolder(targetFolder)
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)
  let doneBytes = 0
  let uploaded = 0
  let failed = 0
  let cancelled = false
  const startedAt = Date.now()

  let currentTransport: 'usb' | 'wifi' | undefined
  let currentFallback: string | undefined

  const emit = (fileIndex: number, fileLoaded: number, fileTotal: number, name: string) => {
    const loaded = Math.min(totalBytes, doneBytes + fileLoaded)
    const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000)
    onProgress?.({
      doneFiles: fileIndex,
      totalFiles: items.length,
      loadedBytes: loaded,
      totalBytes,
      fileLoadedBytes: fileLoaded,
      fileTotalBytes: fileTotal,
      speedBps: loaded / elapsedSec,
      currentName: name,
      transport: currentTransport,
      fallbackReason: currentFallback,
    })
  }

  const directories = new Set<string>()
  const changed = new Set<string>()
  let usbTouched = false
  for (let i = 0; i < items.length; ++i) {
    if (signal?.aborted) {
      cancelled = true
      break
    }
    const item = items[i]
    if (!item) continue
    const rel = item.relPath
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/\.\//g, '/')
    const fullPath = base === '/' ? `/${rel}` : `${base}/${rel}`
    const dir = fullPath.slice(0, fullPath.lastIndexOf('/'))

    const fallback = mockHostFiles ? 'no-device' : usbFallbackReason(fullPath, item.file)
    currentTransport = fallback ? 'wifi' : 'usb'
    currentFallback = fallback ?? undefined

    emit(i, 0, item.file.size, item.file.name)
    const report = (loaded: number) => emit(i, loaded, item.file.size, item.file.name)
    const url = `/files${encodeCardPath(fullPath)}`
    // The raw USB upload protocol cannot carry a conditional header.
    // Probe immediately before sending and fail closed on ambiguous replies.
    if (item.createOnly && !fallback) {
      const status = await fetch(url, { method: 'HEAD', cache: 'no-store', signal }).then(
        (r) => r.status,
        () => 0,
      )
      if (signal?.aborted) {
        cancelled = true
        break
      }
      if (status !== 404) {
        failed++
        doneBytes += item.file.size
        continue
      }
    }
    const usbResult = mockHostFiles ? null : await uploadUSB(fullPath, item.file, report, signal)
    if (signal?.aborted) {
      cancelled = true
      break
    }
    let ok: boolean
    if (usbResult === true) {
      currentTransport = 'usb'
      currentFallback = undefined
      usbTouched = true
      ok = true
    } else if (usbResult === false) {
      // The final ACK may have been lost after the player committed the file.
      // Never replay this write over another transport.
      usbTouched = true
      changed.add(fullPath)
      ok = false
    } else {
      currentTransport = 'wifi'
      currentFallback = usbFallbackReason(fullPath, item.file) ?? currentFallback
      if (dir) await ensureDir(dir, directories, changed)
      ok = await putFileWithProgress(url, item.file, report, signal, item.createOnly)
      if (signal?.aborted) {
        cancelled = true
        break
      }
    }
    if (ok) {
      uploaded++
      changed.add(fullPath)
      options?.onFileDone?.(item.relPath)
    } else failed++
    doneBytes += item.file.size
  }

  emit(cancelled ? uploaded + failed : items.length, 0, 0, '')

  if (uploaded > 0 || changed.size > 0) {
    await refreshCardAfterChange(changed, undefined, usbTouched ? { usb: true } : undefined)
  }

  return { uploaded, failed, cancelled }
}

function isVideoName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot >= 0 && VIDEO_EXTS.has(name.slice(dot).toLowerCase())
}

function cardPathKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return normalizeFolder(trimmed)
}

function parentFolderOf(path: string): string {
  if (path === '/') return '/'
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

function updateHostPaths(moves: ReadonlyMap<string, string>, removed?: ReadonlySet<string>): void {
  if (!moves.size && !removed?.size) return
  // Only confirmed operations may rewrite user state. Check path components
  // so removing /Music/One never touches /Music/One More.
  function remap(path: string): string | null {
    for (let part = path; part && part !== '/'; part = parentFolderOf(part)) {
      if (removed?.has(part)) return null
      const next = moves.get(part)
      if (next) return next + path.slice(part.length)
    }
    return path
  }
  function update(paths: string[]) {
    const next = new Set<string>()
    let changed = false
    for (const path of paths) {
      const mapped = remap(path)
      if (mapped !== path) changed = true
      if (mapped !== null) next.add(mapped)
    }
    return changed ? [...next] : paths
  }

  const likes = update(state.likes)
  let changed = likes !== state.likes
  if (changed) state.likes = likes
  for (const pl of state.playlists) {
    const paths = update(pl.paths)
    if (paths === pl.paths) continue
    pl.paths = paths
    pl.updatedAt = Date.now()
    changed = true
    void exportPlaylistM3u8(pl)
  }
  let overridesChanged = false
  const nextOverrides: Record<string, TrackMetaOverride> = {}
  for (const [path, value] of Object.entries(state.trackOverrides)) {
    const next = remap(path)
    if (next !== path) overridesChanged = true
    if (next !== null) nextOverrides[next] = value
  }
  if (overridesChanged) state.trackOverrides = nextOverrides
  if (changed || overridesChanged) void saveHostState()
}

/**
 * Reconcile the browser library after successful Host file changes. Folder
 * caches are invalidated synchronously before any index work starts; normal
 * HTTP writes only re-read affected folders and queue one conditional
 * manifest revalidation, never a forced card walk. USB writes bypass the
 * Host HTTP cache, so their manifest revalidation is forced once.
 */
export function refreshCardAfterChange(
  changed: ReadonlySet<string>,
  moves?: ReadonlyMap<string, string>,
  options?: { usb?: boolean; removed?: ReadonlySet<string> },
): Promise<void> {
  const changedPaths = new Set<string>()
  for (const raw of changed) {
    const path = cardPathKey(raw)
    if (path) changedPaths.add(path)
  }
  const moveMap = new Map<string, string>()
  if (moves) {
    for (const [rawOld, rawNew] of moves) {
      const oldPath = cardPathKey(rawOld)
      const newPath = cardPathKey(rawNew)
      if (!oldPath || !newPath || oldPath === newPath) continue
      moveMap.set(oldPath, newPath)
      changedPaths.add(oldPath)
      changedPaths.add(newPath)
    }
  }
  if (!changedPaths.size && !moveMap.size) return Promise.resolve()

  const parents = new Set<string>()
  const subtrees = new Set<string>()
  for (const path of changedPaths) {
    parents.add(parentFolderOf(path))
    subtrees.add(path)
  }
  invalidateHostFolders([...parents].sort(), [...subtrees].sort())

  // Demo files do not belong to the stock mock's media catalog.
  if (mockHostFiles) return Promise.resolve()
  updateHostPaths(moveMap, options?.removed)

  const usb = options?.usb === true
  const beforeManifest = manifestSnapshot.value
  // USB writes bypass the Host HTTP cache, so force its single manifest
  // revalidation now. Normal HTTP mutations only need a conditional recheck
  // once the coalesced index queue drains; that keeps overlapping batches in
  // one burst to a single normal manifest request.
  const manifestTask = usb ? queueManifestRevalidation(true) : null
  let indexApplied = false
  if (manifestTask) {
    void manifestTask.then(
      () => {
        if (indexApplied && manifestSnapshot.value !== beforeManifest) manifestRevision.value++
      },
      () => undefined,
    )
  }

  // Decouple mutations from background library work: the caller returns as
  // soon as invalidation and queueing are done. Folder panes refresh from
  // their own synchronous invalidation; the index and manifest run behind it.
  void refreshCardIndex(changedPaths, moveMap, { usb, manifest: manifestTask ?? undefined }).then(
    () => {
      indexApplied = true
      manifestRevision.value++
    },
    () => undefined,
  )
  if (!usb && beforeManifest !== null) {
    void whenCardIndexIdle().then(() => {
      const pending = queueManifestRevalidation(false)
      return pending.then(
        () => {
          if (indexApplied && manifestSnapshot.value !== beforeManifest) manifestRevision.value++
        },
        () => undefined,
      )
    })
  }
  return Promise.resolve()
}

export async function deleteCardFile(path: string): Promise<boolean> {
  if (!path) return false
  try {
    const response = await fetch(`/files${encodeCardPath(path)}`, { method: 'DELETE' })
    if (!response.ok) return false
    const removed = new Set([path])
    await refreshCardAfterChange(removed, undefined, { removed })
    return true
  } catch {
    return false
  }
}

export async function loadVideosFromFolders(folders: readonly string[], force = false): Promise<VideoItem[]> {
  if (!folders.length) return []
  try {
    const manifest = await getManifest(force)
    if (!manifest) return []
    const items: VideoItem[] = []
    for (const entry of manifest.entries) {
      if (entry.is_dir || !isVideoName(entry.name)) continue
      const matched = folders.find((f) => pathUnderFolder(entry.path, f))
      if (!matched) continue
      const folder = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/'
      const normBase = normalizeFolder(matched)
      const rel = entry.path.slice(normBase === '/' ? 1 : normBase.length + 1)
      const group = rel.includes('/') ? (rel.split('/')[0] ?? matched) : 'Other'
      items.push({
        name: entry.name,
        title: fileStem(entry.name),
        path: entry.path,
        folder,
        group,
        size: entry.size,
        mtime: entry.mtime,
      })
    }
    return items.sort((a, b) => a.path.localeCompare(b.path))
  } catch {
    return []
  }
}

/* ------------------------------------------- Sidecar lyrics & covers */

export async function saveLyricsSidecar(trackPath: string, lrcText: string): Promise<boolean> {
  if (!trackPath || !lrcText.trim()) return false
  const dir = trackPath.slice(0, trackPath.lastIndexOf('/') + 1)
  const name = trackPath.slice(trackPath.lastIndexOf('/') + 1)
  const target = `${dir}${fileStem(name)}.lrc`
  try {
    const response = await fetch(`/files${encodeCardPath(target)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: lrcText,
    })
    return response.ok
  } catch {
    return false
  }
}

/** Destination path a cover sidecar write uses (shared by locking callers). */
export function coverSidecarPath(trackPath: string, blob: Blob, perTrack = false): string | null {
  if (!trackPath || !blob.size) return null
  const dir = trackPath.slice(0, trackPath.lastIndexOf('/') + 1)
  const name = trackPath.slice(trackPath.lastIndexOf('/') + 1)
  const ext = blob.type === 'image/png' ? '.png' : '.jpg'
  const filename = perTrack ? `${fileStem(name)}${ext}` : `cover${ext}`
  return `${dir}${filename}`
}

/**
 * Writes a cover sidecar, serialized per destination path with cover
 * deletions. `guard` runs inside the lock before the write and again after
 * the PUT: a stale online lookup skips the write, or rolls back the file it
 * just wrote when the cover was removed while the PUT was in flight (the
 * removal saw no sidecar and locked the track path, not this target). Only a
 * still-fresh successful write clears the removed status.
 */
export async function saveCoverSidecar(
  trackPath: string,
  blob: Blob,
  perTrack = false,
  guard?: () => boolean | Promise<boolean>,
): Promise<boolean> {
  const target = coverSidecarPath(trackPath, blob, perTrack)
  if (!target) return false
  return withCoverPathLock(target, async () => {
    if (guard && !(await guard())) return false
    try {
      const response = await fetch(`/files${encodeCardPath(target)}`, {
        method: 'PUT',
        headers: { 'Content-Type': blob.type || 'image/jpeg' },
        body: blob,
      })
      if (!response.ok) return false
      if (guard && !(await guard())) {
        try {
          await fetch(`/files${encodeCardPath(target)}`, { method: 'DELETE' })
        } catch {
          // Best-effort rollback: a leftover file is reconciled on the next scan.
        }
        return false
      }
      clearCoverRemoved(trackPath)
      return true
    } catch {
      return false
    }
  })
}
