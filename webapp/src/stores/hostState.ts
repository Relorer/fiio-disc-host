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
import { computed, reactive, readonly } from 'vue'
import { encodeCardPath, fileStem, type Manifest } from '../cardmode/scan'

export interface HostMediaSettings {
  podcastGenres: string[]
  podcastFolders: string[]
  movieFolders: string[]
  seriesFolders: string[]
  musicImportFolder: string
  podcastImportFolder: string
  movieImportFolder: string
  seriesImportFolder: string
  autoSaveOnlineMedia: boolean
}

export interface HostPlaylist {
  id: string
  name: string
  paths: string[]
  updatedAt: number
}

interface HostStatePayload {
  version: number
  settings: HostMediaSettings
  likes: string[]
  playlists: HostPlaylist[]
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
  relPath: string
  file: File
}

export interface UploadProgress {
  doneFiles: number
  totalFiles: number
  loadedBytes: number
  totalBytes: number
  currentName: string
}

const LOCAL_KEY = 'fiio-disc-host.state.v1'
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.avi', '.mov'])

export const DEFAULT_HOST_SETTINGS: HostMediaSettings = {
  podcastGenres: ['podcast', 'podcasts', 'подкаст', 'подкасты'],
  podcastFolders: ['/Podcasts'],
  movieFolders: ['/Movies'],
  seriesFolders: ['/Series'],
  musicImportFolder: '/Music',
  podcastImportFolder: '/Podcasts',
  movieImportFolder: '/Movies',
  seriesImportFolder: '/Series',
  autoSaveOnlineMedia: true,
}

const state = reactive({
  loaded: false,
  saving: false,
  settings: { ...DEFAULT_HOST_SETTINGS },
  likes: [] as string[],
  playlists: [] as HostPlaylist[],
  updatedAt: 0,
})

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
    },
    likes: [...state.likes],
    playlists: state.playlists.map((p) => ({ ...p, paths: [...p.paths] })),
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
      autoSaveOnlineMedia:
        typeof s.autoSaveOnlineMedia === 'boolean' ? s.autoSaveOnlineMedia : DEFAULT_HOST_SETTINGS.autoSaveOnlineMedia,
    }
  }
  if (Array.isArray(raw.likes)) {
    state.likes = [...new Set(raw.likes.filter((x): x is string => typeof x === 'string' && x.length > 0))]
  }
  if (Array.isArray(raw.playlists)) {
    state.playlists = raw.playlists
      .filter((p): p is HostPlaylist => typeof p.id === 'string' && typeof p.name === 'string')
      .map((p) => ({
        id: p.id,
        name: p.name,
        paths: Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === 'string') : [],
        updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
      }))
  }
  if (typeof raw.updatedAt === 'number') state.updatedAt = raw.updatedAt
}

function saveLocal(): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(payload()))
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

/** Import any existing .m3u / .m3u8 playlist files already stored on the TF card. */
async function importM3uPlaylistsFromCard(): Promise<void> {
  try {
    const res = await fetch('/api/manifest', { cache: 'no-cache' })
    if (!res.ok) return
    const manifest = (await res.json()) as Manifest
    const m3uEntries = manifest.entries.filter(
      (e) => !e.is_dir && /\.(m3u8?|M3U8?)$/.test(e.name),
    )
    if (!m3uEntries.length) return
    let changed = false
    for (const entry of m3uEntries) {
      const name = fileStem(entry.name).trim()
      if (!name) continue
      // Skip if we already track a playlist with the same name (case-insensitive).
      if (state.playlists.some((p) => p.name.toLowerCase() === name.toLowerCase())) continue
      const fileRes = await fetch(`/files${encodeCardPath(entry.path)}`, { cache: 'no-cache' })
      if (!fileRes.ok) continue
      const text = await fileRes.text()
      const baseDir = entry.path.slice(0, entry.path.lastIndexOf('/')) || ''
      const paths: string[] = []
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        let resolved = line.replace(/\\/g, '/')
        if (resolved.startsWith('../')) {
          const parent = baseDir.slice(0, baseDir.lastIndexOf('/')) || ''
          resolved = `${parent}/${resolved.slice(3)}`
        } else if (!resolved.startsWith('/')) {
          resolved = `${baseDir}/${resolved}`
        }
        resolved = resolved.replace(/\/+/g, '/')
        if (resolved && !paths.includes(resolved)) paths.push(resolved)
      }
      if (paths.length) {
        state.playlists.push({
          id: `m3u-${entry.path}`,
          name,
          paths,
          updatedAt: entry.mtime ? entry.mtime * 1000 : Date.now(),
        })
        changed = true
      }
    }
    if (changed) saveLocal()
  } catch {
    // Non-fatal: keep existing playlists.
  }
}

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
        for (const pl of data.playlists) {
          if (!pl.id || !pl.name || !Array.isArray(pl.paths)) continue
          const existing = state.playlists.find(
            (x) => x.id === pl.id || x.name.toLowerCase() === pl.name?.toLowerCase(),
          )
          if (existing) {
            if (existing.id === pl.id) {
              existing.paths = [...pl.paths]
              changed = true
            }
          } else {
            state.playlists.push({
              id: pl.id,
              name: pl.name,
              paths: pl.paths.filter((x): x is string => typeof x === 'string'),
              updatedAt: Date.now(),
            })
            changed = true
          }
        }
      }
    }
    if (changed) saveLocal()
  } catch {
    // Stock DB bridge unavailable or absent: continue with TF-card state.
  }
}

export function loadHostState(): Promise<void> {
  loadingPromise ??= (async () => {
    loadLocal()
    try {
      const response = await fetch('/api/host/state', { cache: 'no-store' })
      if (response.ok) {
        const remote = (await response.json()) as Partial<HostStatePayload>
        if (!remote.updatedAt || remote.updatedAt >= state.updatedAt) {
          applyPayload(remote)
          saveLocal()
        }
      }
    } catch {
      // Offline or older backend: keep local state.
    } finally {
      await Promise.all([syncFromStockDb(), importM3uPlaylistsFromCard()])
      state.loaded = true
    }
  })()
  return loadingPromise
}

export async function saveHostState(): Promise<boolean> {
  state.updatedAt = Date.now()
  saveLocal()
  state.saving = true
  try {
    const response = await fetch('/api/host/state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload()),
    })
    return response.ok
  } catch {
    return false
  } finally {
    state.saving = false
  }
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

export function isLiked(path: string | null | undefined): boolean {
  return Boolean(path && likedSet.value.has(path))
}

export async function toggleLike(path: string | null | undefined): Promise<boolean> {
  if (!path) return false
  const idx = state.likes.indexOf(path)
  if (idx >= 0) state.likes.splice(idx, 1)
  else state.likes.unshift(path)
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

function safePlaylistFilename(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]+/g, '_').trim()
  return `${cleaned || 'playlist'}.m3u8`
}

async function ensureDir(folder: string): Promise<void> {
  const clean = normalizeFolder(folder)
  if (clean === '/') return
  const parts = clean.split('/').filter(Boolean)
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    try {
      await fetch(`/files${encodeCardPath(acc)}/`, { method: 'MKCOL' })
    } catch {
      // Directory may already exist.
    }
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
}

export async function createHostPlaylist(name: string): Promise<HostPlaylist | null> {
  const trimmed = name.trim()
  if (!trimmed) return null
  const playlist: HostPlaylist = {
    id: `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: trimmed,
    paths: [],
    updatedAt: Date.now(),
  }
  state.playlists.push(playlist)
  await saveHostState()
  void exportPlaylistM3u8(playlist)
  return playlist
}

export async function renameHostPlaylist(id: string, name: string): Promise<void> {
  const trimmed = name.trim()
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl || !trimmed) return
  pl.name = trimmed
  pl.updatedAt = Date.now()
  await saveHostState()
  void exportPlaylistM3u8(pl)
}

export async function deleteHostPlaylist(id: string): Promise<void> {
  const idx = state.playlists.findIndex((p) => p.id === id)
  if (idx < 0) return
  state.playlists.splice(idx, 1)
  await saveHostState()
}

export async function addTrackToHostPlaylist(id: string, path: string): Promise<void> {
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl || !path || pl.paths.includes(path)) return
  pl.paths.push(path)
  pl.updatedAt = Date.now()
  await saveHostState()
  void exportPlaylistM3u8(pl)
}

export async function removeTrackFromHostPlaylist(id: string, path: string): Promise<void> {
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl) return
  const idx = pl.paths.indexOf(path)
  if (idx < 0) return
  pl.paths.splice(idx, 1)
  pl.updatedAt = Date.now()
  await saveHostState()
  void exportPlaylistM3u8(pl)
}

export async function moveTrackInHostPlaylist(id: string, from: number, to: number): Promise<void> {
  const pl = state.playlists.find((p) => p.id === id)
  if (!pl || from === to || from < 0 || to < 0 || from >= pl.paths.length || to >= pl.paths.length) return
  const [moved] = pl.paths.splice(from, 1)
  if (!moved) return
  pl.paths.splice(to, 0, moved)
  pl.updatedAt = Date.now()
  await saveHostState()
  void exportPlaylistM3u8(pl)
}

/* ------------------------------------------- File upload & video list */

export async function uploadFilesToCard(
  targetFolder: string,
  items: UploadItem[],
  onProgress?: (progress: UploadProgress) => void,
): Promise<{ uploaded: number; failed: number }> {
  const base = normalizeFolder(targetFolder)
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)
  let loadedBytes = 0
  let uploaded = 0
  let failed = 0

  await ensureDir(base)
  for (let i = 0; i < items.length; ++i) {
    const item = items[i]
    if (!item) continue
    const rel = item.relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    const fullPath = base === '/' ? `/${rel}` : `${base}/${rel}`
    const dir = fullPath.slice(0, fullPath.lastIndexOf('/'))
    if (dir && dir !== base) await ensureDir(dir)

    onProgress?.({
      doneFiles: i,
      totalFiles: items.length,
      loadedBytes,
      totalBytes,
      currentName: item.file.name,
    })

    try {
      const response = await fetch(`/files${encodeCardPath(fullPath)}`, {
        method: 'PUT',
        headers: { 'Content-Type': item.file.type || 'application/octet-stream' },
        body: item.file,
      })
      if (response.ok) uploaded++
      else failed++
    } catch {
      failed++
    }
    loadedBytes += item.file.size
  }

  onProgress?.({
    doneFiles: items.length,
    totalFiles: items.length,
    loadedBytes: totalBytes,
    totalBytes,
    currentName: '',
  })

  // Force manifest cache rebuild so new files appear immediately.
  try {
    await fetch('/api/manifest?refresh=1', { cache: 'no-store' })
  } catch {
    // Ignore refresh error.
  }

  return { uploaded, failed }
}

function isVideoName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot >= 0 && VIDEO_EXTS.has(name.slice(dot).toLowerCase())
}

export async function loadVideosFromFolders(folders: readonly string[]): Promise<VideoItem[]> {
  if (!folders.length) return []
  try {
    const response = await fetch('/api/manifest', { cache: 'no-cache' })
    if (!response.ok) return []
    const manifest = (await response.json()) as Manifest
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

export async function saveCoverSidecar(trackPath: string, blob: Blob, perTrack = false): Promise<boolean> {
  if (!trackPath || !blob.size) return false
  const dir = trackPath.slice(0, trackPath.lastIndexOf('/') + 1)
  const name = trackPath.slice(trackPath.lastIndexOf('/') + 1)
  const ext = blob.type === 'image/png' ? '.png' : '.jpg'
  const filename = perTrack ? `${fileStem(name)}${ext}` : `cover${ext}`
  const target = `${dir}${filename}`
  try {
    const response = await fetch(`/files${encodeCardPath(target)}`, {
      method: 'PUT',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
    })
    return response.ok
  } catch {
    return false
  }
}
