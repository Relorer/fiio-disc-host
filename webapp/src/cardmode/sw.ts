/**
 * The card-mode service worker: the gateway the client talks to when the
 * player itself is only a media server. It answers /api/health, the data
 * queries (./library) and the media routes (contract §3) from the TF card,
 * passes everything else through to the network (the SPA's own files and the
 * firmware's /files). Registered from src/main.ts as a module at
 * /cardmode-sw.js (see vite.config.ts for the stable filename).
 */
import { cacheGet } from '../lib/idb'
import { CardLibrary } from './library'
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

// The parts of the service worker global scope this file uses. The app's
// tsconfig carries the DOM lib only: ServiceWorkerGlobalScope and FetchEvent
// live in lib.webworker, which cannot be added alongside DOM (duplicate
// identifiers), so the worker-side surface is declared here instead.
interface SwExtendableEvent {
  waitUntil(promise: Promise<unknown>): void
}

interface SwFetchEvent extends SwExtendableEvent {
  request: Request
  respondWith(response: Response | Promise<Response>): void
}

interface SwGlobalScope {
  addEventListener(type: 'install' | 'activate', listener: (event: SwExtendableEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: SwFetchEvent) => void): void
  readonly clients: { claim(): Promise<void> }
  skipWaiting(): Promise<void>
}

const ctx = self as unknown as SwGlobalScope

const library = new CardLibrary()
/** Every manifest path: sidecar covers and lyrics exist only when listed. */
let cardPaths = new Set<string>()
let scanPromise: Promise<void> | null = null

/**
 * The scan, at most once at a time. A failed pass resets so the next data
 * request tries again (the client retries reads answered 503).
 */
function ensureScan(): Promise<void> {
  scanPromise ??= scanLibrary()
    .then((scanned) => {
      library.setTracks(scanned.tracks)
      cardPaths = scanned.paths
    })
    .catch((error: unknown) => {
      scanPromise = null
      console.warn('card-mode scan failed', error)
    })
  return scanPromise
}

ctx.addEventListener('install', (event) => {
  event.waitUntil(ensureScan())
  void ctx.skipWaiting()
})

ctx.addEventListener('activate', (event) => {
  event.waitUntil(ctx.clients.claim())
})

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

/** The file bytes from the firmware's file browser, Range header kept. */
async function fileFetch(path: string, range: string | null): Promise<Response> {
  const headers: Record<string, string> = {}
  if (range !== null) headers.Range = range
  try {
    return await fetch(`/files${encodeCardPath(path)}`, { headers, cache: 'no-store' })
  } catch {
    return textResponse(404, 'No such file\n')
  }
}

function dataResponse(query: string, params: URLSearchParams): Response {
  // Everything but the settings needs the scan; the client retries a 503 read.
  if (query !== 'system_settings' && !library.isReady) {
    void ensureScan()
    return textResponse(503, 'Scanning library\n')
  }
  const answer = library.answer(query, params)
  if ('text' in answer) return textResponse(answer.status, answer.text)
  return jsonResponse(answer.status, answer.envelope)
}

/** The audio bytes: a passthrough that keeps 200/206, Content-Range, Accept-Ranges. */
function audioResponse(path: string, request: Request): Promise<Response> {
  return fileFetch(path, request.headers.get('Range'))
}

async function infoResponse(path: string): Promise<Response> {
  // A cold-started worker answers before the scan finished: wait for it, the
  // client's media reads are not retried the way data reads (503) are.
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

async function coverResponse(path: string): Promise<Response> {
  await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  if (track.hasCover) {
    const blob = await cacheGet<Blob>(coverKey(path, track.mtime, track.size))
    if (blob) {
      return new Response(blob, {
        headers: { 'Content-Type': blob.type === '' ? 'image/jpeg' : blob.type, 'Cache-Control': 'no-store' },
      })
    }
  }
  for (const candidate of coverSidecars(path)) {
    if (!cardPaths.has(candidate)) continue
    const response = await fileFetch(candidate, null)
    if (response.ok) return response
  }
  return noContent()
}

async function lyricsResponse(path: string): Promise<Response> {
  await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  const sidecar = lyricsSidecarPath(path)
  if (cardPaths.has(sidecar)) {
    const response = await fileFetch(sidecar, null)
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

async function handleApi(url: URL, request: Request): Promise<Response> {
  const { pathname } = url
  if (pathname === '/api/health') {
    return jsonResponse(200, { api: 1, controlActive: false, readOnly: false, media: true })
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
      return audioResponse(path, request)
    case 'info':
      return infoResponse(path)
    case 'cover':
      return coverResponse(path)
    default:
      return lyricsResponse(path)
  }
}

ctx.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  // Everything that is not the gateway API passes through to the network.
  if (!url.pathname.startsWith('/api/')) return
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    event.respondWith(textResponse(404, 'Unknown route\n'))
    return
  }
  event.respondWith(handleApi(url, request))
})
