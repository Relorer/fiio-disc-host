/**
 * Card-mode transport running inside the page (no Service Worker).
 *
 * Implements stale-while-revalidate startup, progressive non-blocking library
 * updates, lazy on-demand embedded cover extraction, and bounded ObjectURL
 * caching.
 */
import { cacheGet } from '../lib/idb'
import { readUSB } from '../stores/usb'
import { CARD_HEALTH, CardLibrary } from './library'
import { loadLibrarySnapshot } from './snapshot'
import {
  cardPathFromUrl,
  coverKey,
  coverSidecars,
  decodeLyricsBytes,
  encodeCardPath,
  fetchEmbeddedCover,
  fileKey,
  lyricsSidecarPath,
  scanLibrary,
  type Manifest,
  type ScannedFile,
} from './scan'

export interface CardScanState {
  phase: 'idle' | 'cached' | 'scanning' | 'ready' | 'error'
  done: number
  total: number
  deviceId: string
  cardId: string
  revision: string
}

const library = new CardLibrary()
/** Every manifest path: sidecar covers and lyrics exist only when listed. */
let cardPaths = new Set<string>()
let scanPromise: Promise<void> | null = null
const pendingAudio = new Set<string>()
let hydrated = false
let scanning = false
let lastScanCompletedAt = 0
/** Avoid re-walking the card on every page transition; explicit rescan overrides this. */
const RESCAN_COOLDOWN_MS = 120_000
let scanController: AbortController | null = null
let scanState: CardScanState = {
  phase: 'idle',
  done: 0,
  total: 0,
  deviceId: '',
  cardId: '',
  revision: '',
}
const scanListeners = new Set<(state: CardScanState) => void>()

function updateScanState(patch: Partial<CardScanState>): void {
  scanState = { ...scanState, ...patch }
  for (const listener of scanListeners) listener(scanState)
}

export function getCardScanState(): CardScanState {
  return scanState
}

export function onCardScanState(listener: (state: CardScanState) => void): () => void {
  scanListeners.add(listener)
  listener(scanState)
  return () => scanListeners.delete(listener)
}

/** Bounded LRU-ish Object URL cache for covers (prevents unbounded RAM growth). */
const MAX_COVER_URLS = 256
const coverUrls = new Map<string, string>()

function coverObjectUrl(path: string, blob: Blob): string {
  const existing = coverUrls.get(path)
  if (existing) {
    // Refresh insertion order.
    coverUrls.delete(path)
    coverUrls.set(path, existing)
    return existing
  }
  if (typeof URL.createObjectURL !== 'function') return ''
  if (coverUrls.size >= MAX_COVER_URLS) {
    const oldest = coverUrls.keys().next().value
    if (oldest !== undefined) {
      const oldUrl = coverUrls.get(oldest)
      if (oldUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(oldUrl)
      coverUrls.delete(oldest)
    }
  }
  const url = URL.createObjectURL(blob)
  coverUrls.set(path, url)
  return url
}

/** Load cached snapshot immediately if present (zero network wait). */
async function hydrateFromSnapshot(): Promise<boolean> {
  if (hydrated) return library.isReady
  hydrated = true
  try {
    const snap = await loadLibrarySnapshot()
    if (!library.isReady && snap && snap.tracks.length > 0) {
      library.setTracks(snap.tracks)
      cardPaths = new Set(snap.paths)
      updateScanState({
        phase: 'cached',
        done: snap.tracks.length,
        total: snap.tracks.length,
        deviceId: snap.deviceId,
        cardId: snap.cardId,
        revision: snap.revision,
      })
      return true
    }
  } catch {
    // Ignore storage errors and fall back to network scan.
  }
  return false
}

/**
 * Ensure a scan has been started. If a cached snapshot is available, it is
 * loaded immediately while revalidation runs in the background.
 */
export function ensureScan(
  forceRefresh = false,
  manifest?: Manifest,
  changedAudio?: ReadonlySet<string>,
): Promise<void> {
  if (!scanPromise || forceRefresh) {
    if (forceRefresh && scanController) scanController.abort()
    if (changedAudio) for (const path of changedAudio) pendingAudio.add(path)
    const changes = pendingAudio.size ? new Set(pendingAudio) : undefined
    const controller = new AbortController()
    scanController = controller
    scanning = true
    updateScanState({ phase: 'scanning' })
    scanPromise = (async () => {
      if (!forceRefresh) await hydrateFromSnapshot()
      if (scanController !== controller) return
      try {
        const scanned = await scanLibrary({
          signal: controller.signal,
          forceRefresh,
          manifest,
          changedAudio: changes,
          onProgress: (progress) => {
            if (controller.signal.aborted || progress.done === progress.total) return
            if (!library.isReady && progress.tracks) library.setTracks(progress.tracks)
            cardPaths = progress.paths
            updateScanState({
              phase: 'scanning',
              done: progress.done,
              total: progress.total,
            })
          },
        })
        if (!controller.signal.aborted) {
          library.setTracks(scanned.tracks)
          cardPaths = scanned.paths
          pendingAudio.clear()
          lastScanCompletedAt = Date.now()
          updateScanState({
            phase: 'ready',
            done: scanned.tracks.length,
            total: scanned.tracks.length,
            deviceId: scanned.deviceId ?? scanState.deviceId,
            cardId: scanned.cardId ?? scanState.cardId,
            revision: scanned.revision ?? scanState.revision,
          })
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          scanPromise = null
          updateScanState({ phase: library.isReady ? 'ready' : 'error' })
          console.warn('card-mode scan failed', error)
        }
      } finally {
        if (scanController === controller) {
          scanning = false
          scanController = null
        }
      }
    })()
  }
  return scanPromise
}

/** Re-check /api/library/status and manifest in the background. */
function rescan(): Promise<void> {
  if (scanning) return scanPromise ?? Promise.resolve()
  if (lastScanCompletedAt > 0 && Date.now() - lastScanCompletedAt < RESCAN_COOLDOWN_MS) {
    return Promise.resolve()
  }
  scanPromise = null
  return ensureScan(false)
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function textResponse(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function noContent(): Response {
  return new Response(null, { status: 204 })
}

/** The file bytes from USB when connected, else from the Host's file browser, Range header kept. */
async function fileFetch(path: string, range: string | null, fetchImpl: typeof fetch): Promise<Response> {
  try {
    const viaUsb = await readUSB(path, range)
    if (viaUsb) return viaUsb
  } catch {
    // Fall back to HTTP/HTTPS if USB read fails.
  }
  const headers: Record<string, string> = {}
  if (range !== null) headers.Range = range
  try {
    return await fetchImpl(`/files${encodeCardPath(path)}`, { headers, cache: 'no-cache' })
  } catch {
    return textResponse(404, 'No such file\n')
  }
}

async function dataResponse(query: string, params: URLSearchParams): Promise<Response> {
  if (query !== 'system_settings') {
    // Hydrate cached snapshot immediately without blocking if already available.
    await hydrateFromSnapshot()
    if (query === 'library_summary') {
      if (library.isReady) {
        // Stale-while-revalidate: serve immediately and check updates in background.
        void rescan()
      } else {
        await ensureScan()
      }
    } else if (!library.isReady) {
      await ensureScan()
    }
  }
  const answer = library.answer(query, params)
  if ('text' in answer) return textResponse(answer.status, answer.text)
  return jsonResponse(answer.status, answer.envelope)
}

/** The audio bytes: a passthrough that keeps 200/206, Content-Range and streaming. */
function audioResponse(path: string, request: Request, fetchImpl: typeof fetch): Promise<Response> {
  return fileFetch(path, request.headers.get('Range'), fetchImpl)
}

async function infoResponse(path: string): Promise<Response> {
  await hydrateFromSnapshot()
  if (!library.isReady) await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  const sidecarCover = coverSidecars(path).some((candidate) => cardPaths.has(candidate))
  const sidecarLyrics = cardPaths.has(lyricsSidecarPath(path))
  return jsonResponse(200, {
    path,
    format: track.format,
    bytes: track.size,
    durationMs: track.durationMs,
    sampleRate: track.sampleRate,
    bitDepth: track.bitDepth,
    channels: track.channels,
    bitRate: track.bitRate,
    cover: track.hasCover ? 'embedded' : sidecarCover ? 'folder' : null,
    lyrics: sidecarLyrics ? 'sidecar' : track.hasEmbeddedLyrics ? 'embedded' : null,
    year: track.year,
    tags: {
      title: track.title,
      artist: track.artist,
      album: track.album,
      genre: track.genre,
      date: track.year !== null ? String(track.year) : null,
    },
  })
}

async function coverResponse(path: string, fetchImpl: typeof fetch): Promise<Response> {
  await hydrateFromSnapshot()
  if (!library.isReady) await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  const canProbeEmbedded = track.hasCover || track.format === 'mp3' || track.format === 'flac' || track.format === 'mp4'
  if (canProbeEmbedded) {
    // Check IndexedDB first, otherwise extract lazily from the audio file now.
    const blob =
      (await cacheGet<Blob>(coverKey(path, track.mtime, track.size))) ?? (await fetchEmbeddedCover(track, fetchImpl))
    if (blob) {
      track.hasCover = true
      coverObjectUrl(path, blob)
      return new Response(blob, {
        headers: {
          'Content-Type': blob.type === '' ? 'image/jpeg' : blob.type,
          'Cache-Control': 'private, max-age=604800',
        },
      })
    }
  }
  for (const candidate of coverSidecars(path)) {
    if (!cardPaths.has(candidate)) continue
    const response = await fileFetch(candidate, null, fetchImpl)
    if (response.ok) {
      coverObjectUrl(path, await response.clone().blob())
      return response
    }
  }
  return noContent()
}

async function lyricsResponse(path: string, fetchImpl: typeof fetch): Promise<Response> {
  await hydrateFromSnapshot()
  if (!library.isReady) await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  const sidecar = lyricsSidecarPath(path)
  if (cardPaths.has(sidecar)) {
    const response = await fileFetch(sidecar, null, fetchImpl)
    if (response.ok) {
      const text = decodeLyricsBytes(new Uint8Array(await response.arrayBuffer()))
      return new Response(text, { status: 200, headers: { ...headers, 'X-Lyrics-Source': 'sidecar' } })
    }
  }
  const file = await cacheGet<ScannedFile>(fileKey(path, track.mtime, track.size))
  if (file && file.lyrics !== null && file.lyrics.trim() !== '') {
    return new Response(file.lyrics, { status: 200, headers: { ...headers, 'X-Lyrics-Source': 'embedded' } })
  }
  return noContent()
}

async function handleApi(url: URL, request: Request, fetchImpl: typeof fetch): Promise<Response> {
  const { pathname } = url
  if (pathname === '/api/health') {
    return jsonResponse(200, CARD_HEALTH)
  }
  if (pathname.startsWith('/api/data/')) {
    const query = decodeURIComponent(pathname.slice('/api/data/'.length))
    return dataResponse(query, url.searchParams)
  }
  if (pathname === '/api/media/current-lyrics') return noContent()
  const media = /^\/api\/media\/(audio|info|cover|lyrics)(\/.+)$/.exec(pathname)
  if (!media) return textResponse(404, 'Unknown route\n')
  const path = cardPathFromUrl(media[2] ?? '')
  if (path === null) return textResponse(403, 'Refused path\n')
  switch (media[1]) {
    case 'audio':
      return audioResponse(path, request, fetchImpl)
    case 'info':
      return infoResponse(path)
    case 'cover':
      return coverResponse(path, fetchImpl)
    default:
      return lyricsResponse(path, fetchImpl)
  }
}

/** Audio streams straight from /files: the Host answers byte ranges. */
export function cardAudioUrl(path: string): string {
  return `/files${encodeCardPath(path)}`
}

/** Cover URL for a read cover (or its sidecar file), else the browser's own icon. */
export function cardCoverUrl(path: string): string {
  const cached = coverUrls.get(path)
  if (cached) return cached
  for (const candidate of coverSidecars(path)) {
    if (cardPaths.has(candidate)) return `/files${encodeCardPath(candidate)}`
  }
  return ''
}

/** The fetch implementation installed into gatewayFetch in card mode. */
export function cardFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const fetchImpl: typeof fetch = (input, init) => fetch(input, init)
  const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : input
  const url = new URL(raw, 'http://card.local')
  if (!url.pathname.startsWith('/api/')) return fetchImpl(input, init)
  // The player-owned Books API and OPDS live in the Host firmware, not in the
  // page-local music scan: reads and edits go straight to the server.
  if (url.pathname === '/api/books' || url.pathname.startsWith('/api/books/')) return fetchImpl(input, init)
  const request = input instanceof Request ? input : new Request(url.href, init)
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Promise.resolve(textResponse(404, 'Unknown route\n'))
  }
  return handleApi(url, request, fetchImpl)
}
