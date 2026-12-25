/**
 * Card-mode transport running inside the page (no Service Worker).
 *
 * The Host serves the player over plain HTTP on the local network, where
 * browsers refuse service worker registration (a secure context is required).
 * Instead, this module installs a fetch implementation that answers the
 * gateway API from the card itself: /api/health, /api/data/<query> from the
 * library scan, and /api/media/<route>/<card path> from /files (with Range
 * kept for audio and cached tag data for info/cover/lyrics). Everything else
 * goes straight to the Host's own HTTP server (/api/manifest, /files, assets).
 *
 * The pure scan, tag parsing and query logic is shared with the earlier
 * service worker (scan.ts, tags.ts, library.ts), so there is one library
 * implementation and no browser secure-context requirement.
 */
import { cacheGet } from '../lib/idb'
import { CARD_HEALTH, CardLibrary } from './library'
import {
  cardPathFromUrl,
  coverKey,
  coverSidecars,
  decodeLyricsBytes,
  encodeCardPath,
  fileKey,
  lyricsSidecarPath,
  scanLibrary,
  type ScannedFile,
} from './scan'

const library = new CardLibrary()
/** Every manifest path: sidecar covers and lyrics exist only when listed. */
let cardPaths = new Set<string>()
let scanPromise: Promise<void> | null = null
let scanning = false
/** Object URLs of covers already read, for MediaSession artwork and the favicon. */
const coverUrls = new Map<string, string>()

/** The scan, at most once at a time. A failed pass resets so the next read tries again. */
export function ensureScan(): Promise<void> {
  if (!scanPromise) {
    scanning = true
    scanPromise = scanLibrary()
      .then((scanned) => {
        library.setTracks(scanned.tracks)
        cardPaths = scanned.paths
      })
      .catch((error: unknown) => {
        scanPromise = null
        console.warn('card-mode scan failed', error)
      })
      .finally(() => {
        scanning = false
      })
  }
  return scanPromise
}

/** Re-read /api/manifest (cached tag records make an unchanged card cheap). */
function rescan(): Promise<void> {
  if (scanning) return scanPromise ?? Promise.resolve()
  scanPromise = null
  return ensureScan()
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

/** The file bytes from the Host's file browser, Range header kept. */
async function fileFetch(path: string, range: string | null, fetchImpl: typeof fetch): Promise<Response> {
  const headers: Record<string, string> = {}
  if (range !== null) headers.Range = range
  try {
    return await fetchImpl(`/files${encodeCardPath(path)}`, { headers, cache: 'no-store' })
  } catch {
    return textResponse(404, 'No such file\n')
  }
}

async function dataResponse(query: string, params: URLSearchParams): Promise<Response> {
  // Every collection reload starts with library_summary: re-read /api/manifest
  // (cached tag records make an unchanged card cheap) so music added while the
  // page stayed open shows up. Data reads await the scan instead of returning
  // 503: on a large card a scan can outlast the client's busy-retry window.
  if (query === 'library_summary') void rescan()
  if (query !== 'system_settings') await ensureScan()
  const answer = library.answer(query, params)
  if ('text' in answer) return textResponse(answer.status, answer.text)
  return jsonResponse(answer.status, answer.envelope)
}

/** The audio bytes: a passthrough that keeps 200/206, Content-Range and streaming. */
function audioResponse(path: string, request: Request, fetchImpl: typeof fetch): Promise<Response> {
  return fileFetch(path, request.headers.get('Range'), fetchImpl)
}

async function infoResponse(path: string): Promise<Response> {
  // A cold start answers before the scan finished: wait for it, the client's
  // media reads are not retried the way data reads (503) are.
  await ensureScan()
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

/** A same-origin URL for a cover already read, for MediaSession and the favicon. */
function coverObjectUrl(path: string, blob: Blob): string {
  let url = coverUrls.get(path)
  if (!url && typeof URL.createObjectURL === 'function') {
    url = URL.createObjectURL(blob)
    coverUrls.set(path, url)
  }
  return url ?? ''
}

async function coverResponse(path: string, fetchImpl: typeof fetch): Promise<Response> {
  await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  if (track.hasCover) {
    const blob = await cacheGet<Blob>(coverKey(path, track.mtime, track.size))
    if (blob) {
      coverObjectUrl(path, blob)
      return new Response(blob, {
        headers: { 'Content-Type': blob.type === '' ? 'image/jpeg' : blob.type, 'Cache-Control': 'no-store' },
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
  await ensureScan()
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
  // The Host has no "now playing" of its own: the lyrics panel stays quiet.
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
  // The app only calls same-origin paths; the dummy base lets relative URLs
  // parse on Node too (where document.location does not exist).
  const url = new URL(raw, 'http://card.local')
  if (!url.pathname.startsWith('/api/')) return fetchImpl(input, init)
  const request = input instanceof Request ? input : new Request(url.href, init)
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Promise.resolve(textResponse(404, 'Unknown route\n'))
  }
  return handleApi(url, request, fetchImpl)
}
