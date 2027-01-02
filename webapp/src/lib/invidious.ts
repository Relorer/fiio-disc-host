/**
 * Invidious REST API client with multi-mirror failover and client-side audio
 * format conversion (WebM/Opus -> 16-bit PCM WAV via Web Audio API).
 *
 * Uses `local=true` stream endpoints so the browser can download
 * audio without CORS blocks from `googlevideo.com`.
 */
import { normalizeMirrorUrl } from '../stores/hostState'

export type InvidiousSearchType = 'video' | 'playlist' | 'all'
export type InvidiousQualityMode = 'm4a' | 'highest-wav'

export interface InvidiousThumbnail {
  quality?: string
  url: string
  width?: number
  height?: number
}

export interface InvidiousSearchItem {
  type: 'video' | 'playlist'
  id: string
  title: string
  author: string
  lengthSeconds: number
  videoCount: number
  thumbnailUrl: string
  youtubeUrl: string
  liveNow: boolean
}

export interface InvidiousAudioFormat {
  itag: string
  mimeType: string
  container: string
  encoding: string
  bitrate: number
  contentLength: number
  streamUrl: string
  isM4a: boolean
}

export interface InvidiousVideoDetails {
  trackTitle: string
  artist: string
  album: string
  videoId: string
  title: string
  author: string
  lengthSeconds: number
  thumbnailUrl: string
  youtubeUrl: string
  mirror: string
  audioFormats: InvidiousAudioFormat[]
  bestAudio: InvidiousAudioFormat | null
  bestM4a: InvidiousAudioFormat | null
}

export interface InvidiousPlaylistDetails {
  playlistId: string
  title: string
  author: string
  videoCount: number
  thumbnailUrl: string
  youtubeUrl: string
  mirror: string
  videos: InvidiousSearchItem[]
}

export interface MirrorProbeResult {
  mirror: string
  ok: boolean
  latencyMs: number
  version?: string
  error?: string
}

const REQUEST_TIMEOUT_MS = 12_000
const PROBE_TIMEOUT_MS = 6_000

export function youtubeVideoUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
}

export function youtubePlaylistUrl(playlistId: string): string {
  return `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`
}

export function sanitizeFilename(raw: string, fallback = 'track'): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- remove forbidden filename characters
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  if (!cleaned) return fallback
  return cleaned.slice(0, 120)
}

export function pickThumbnailUrl(mirror: string, thumbs: unknown): string {
  if (!Array.isArray(thumbs) || thumbs.length === 0) return ''
  const list = thumbs.filter(
    (item): item is InvidiousThumbnail =>
      Boolean(item) && typeof item === 'object' && typeof (item as InvidiousThumbnail).url === 'string',
  )
  if (!list.length) return ''
  const preferred =
    list.find((t) => t.quality === 'maxresdefault' || t.quality === 'maxres') ??
    list.find((t) => t.quality === 'sddefault') ??
    list.find((t) => t.quality === 'high' || (t.width ?? 0) >= 400) ??
    list[0]
  if (!preferred?.url) return ''
  if (/^https?:\/\//i.test(preferred.url)) return preferred.url
  if (preferred.url.startsWith('//')) return `https:${preferred.url}`
  const base = normalizeMirrorUrl(mirror)
  return preferred.url.startsWith('/') ? `${base}${preferred.url}` : `${base}/${preferred.url}`
}

const MAX_COVER_BYTES = 8 * 1024 * 1024
const COVER_TIMEOUT_MS = 6_000

/** JPEG or PNG from the leading bytes; the response's own MIME is not trusted. */
export function coverImageMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, index) => bytes[index] === value)) {
    return 'image/png'
  }
  return null
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason ? reason : 'Aborted')
  error.name = 'AbortError'
  return error
}

/** Reject as soon as the signal aborts, even if a promise ignores the signal itself. */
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

/**
 * Download the first usable JPEG/PNG cover from the given URLs in order.
 * Missing/failed/HTML responses are skipped; duplicates are tried once.
 * The returned Blob carries the MIME detected from its bytes.
 */
export async function fetchCoverImage(
  urls: readonly (string | null | undefined)[],
  signal?: AbortSignal,
): Promise<Blob | null> {
  const unique = [...new Set(urls.map((url) => url?.trim() ?? '').filter(Boolean))]
  for (const url of unique) {
    if (signal?.aborted) throw abortReason(signal)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), COVER_TIMEOUT_MS)
    const onParentAbort = () => controller.abort()
    signal?.addEventListener('abort', onParentAbort, { once: true })
    try {
      const response = await withAbort(fetch(url, { signal: controller.signal }), controller.signal)
      if (response.ok) {
        const blob = await withAbort(response.blob(), controller.signal)
        if (blob.size && blob.size <= MAX_COVER_BYTES) {
          const head = new Uint8Array(await withAbort(blob.slice(0, 8).arrayBuffer(), controller.signal))
          const mime = coverImageMime(head)
          if (mime) return blob.slice(0, blob.size, mime)
        }
      }
    } catch {
      if (signal?.aborted) throw abortReason(signal)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onParentAbort)
    }
  }
  if (signal?.aborted) throw abortReason(signal)
  return null
}

export function parseYouTubeTarget(raw: string): { kind: 'video' | 'playlist'; id: string } | null {
  const text = raw.trim()
  if (!text) return null
  try {
    if (/^https?:\/\//i.test(text)) {
      const url = new URL(text)
      const host = url.hostname.replace(/^www\.|^m\.|^music\./i, '').toLowerCase()
      if (host === 'youtu.be') {
        const id = url.pathname.replace(/^\/+/, '').split('/')[0] ?? ''
        if (/^[A-Za-z0-9_-]{11}$/.test(id)) return { kind: 'video', id }
      }
      if (host === 'youtube.com' || host === 'youtube-nocookie.com' || url.searchParams.has('v')) {
        const v = url.searchParams.get('v') ?? ''
        const list = url.searchParams.get('list') ?? ''
        if (url.pathname.startsWith('/playlist') && list) return { kind: 'playlist', id: list }
        if (/^[A-Za-z0-9_-]{11}$/.test(v)) return { kind: 'video', id: v }
        if (list) return { kind: 'playlist', id: list }
        const parts = url.pathname.split('/').filter(Boolean)
        if (
          (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') &&
          /^[A-Za-z0-9_-]{11}$/.test(parts[1] ?? '')
        ) {
          return { kind: 'video', id: parts[1] as string }
        }
      }
    }
  } catch {
    // Fall through to bare id checks.
  }
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return { kind: 'video', id: text }
  if (/^(PL|OLAK|UU|FL|RD)[A-Za-z0-9_-]{10,}$/.test(text)) return { kind: 'playlist', id: text }
  return null
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw abortReason(signal)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onParentAbort = () => controller.abort()
  signal?.addEventListener('abort', onParentAbort, { once: true })
  try {
    const response = await withAbort(
      fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }),
      controller.signal,
    )
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    return await withAbort(response.json() as Promise<T>, controller.signal)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onParentAbort)
  }
}

export async function probeInvidiousMirror(rawUrl: string): Promise<MirrorProbeResult> {
  const mirror = normalizeMirrorUrl(rawUrl)
  if (!mirror) {
    return { mirror: rawUrl.trim(), ok: false, latencyMs: 0, error: 'Invalid URL' }
  }
  const start = performance.now()
  try {
    const data = await fetchJsonWithTimeout<{ software?: { name?: string; version?: string } }>(
      `${mirror}/api/v1/stats`,
      PROBE_TIMEOUT_MS,
    )
    const latencyMs = Math.round(performance.now() - start)
    return {
      mirror,
      ok: true,
      latencyMs,
      version: data.software?.version ?? undefined,
    }
  } catch (err) {
    return {
      mirror,
      ok: false,
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : 'Unreachable',
    }
  }
}

async function withMirrorFailover<T>(
  mirrors: readonly string[],
  task: (mirror: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<{ mirror: string; data: T }> {
  const clean = mirrors.map(normalizeMirrorUrl).filter(Boolean)
  if (!clean.length) throw new Error('No Invidious mirrors configured')
  const errors: string[] = []
  for (const mirror of clean) {
    if (signal?.aborted) throw abortReason(signal)
    try {
      const data = await task(mirror)
      return { mirror, data }
    } catch (err) {
      if (signal?.aborted) throw abortReason(signal)
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(`${mirror}: ${msg}`)
    }
  }
  if (signal?.aborted) throw abortReason(signal)
  throw new Error(errors.join(' · ') || 'All Invidious mirrors failed')
}

interface RawSearchItem {
  type?: string
  videoId?: string
  playlistId?: string
  title?: string
  author?: string
  lengthSeconds?: number
  videoCount?: number
  videoThumbnails?: unknown
  playlistThumbnail?: string
  liveNow?: boolean
}

function mapSearchItem(mirror: string, item: RawSearchItem): InvidiousSearchItem | null {
  if (item.type === 'playlist' && item.playlistId) {
    const thumb = item.playlistThumbnail
      ? /^https?:\/\//i.test(item.playlistThumbnail)
        ? item.playlistThumbnail
        : `${mirror}${item.playlistThumbnail.startsWith('/') ? '' : '/'}${item.playlistThumbnail}`
      : pickThumbnailUrl(mirror, item.videoThumbnails)
    return {
      type: 'playlist',
      id: item.playlistId,
      title: item.title?.trim() || item.playlistId,
      author: item.author?.trim() || '',
      lengthSeconds: 0,
      videoCount: typeof item.videoCount === 'number' ? item.videoCount : 0,
      thumbnailUrl: thumb,
      youtubeUrl: youtubePlaylistUrl(item.playlistId),
      liveNow: false,
    }
  }
  if (item.videoId) {
    return {
      type: 'video',
      id: item.videoId,
      title: item.title?.trim() || item.videoId,
      author: item.author?.trim() || '',
      lengthSeconds: typeof item.lengthSeconds === 'number' ? item.lengthSeconds : 0,
      videoCount: 0,
      thumbnailUrl: pickThumbnailUrl(mirror, item.videoThumbnails),
      youtubeUrl: youtubeVideoUrl(item.videoId),
      liveNow: Boolean(item.liveNow),
    }
  }
  return null
}

export async function searchInvidious(
  mirrors: readonly string[],
  query: string,
  type: InvidiousSearchType = 'video',
  signal?: AbortSignal,
): Promise<{ mirror: string; items: InvidiousSearchItem[] }> {
  const q = query.trim()
  if (!q) return { mirror: '', items: [] }
  const { mirror, data } = await withMirrorFailover(
    mirrors,
    async (base) => {
      const params = new URLSearchParams({ q })
      if (type !== 'all') params.set('type', type)
      const data: unknown = await fetchJsonWithTimeout<unknown>(
        `${base}/api/v1/search?${params.toString()}`,
        REQUEST_TIMEOUT_MS,
        signal,
      )
      if (!Array.isArray(data)) {
        throw new Error('Invalid search response: expected an array')
      }
      return data as (RawSearchItem | null)[]
    },
    signal,
  )
  const items: InvidiousSearchItem[] = []
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue
    if (type !== 'all' && raw.type && raw.type !== type) continue
    const mapped = mapSearchItem(mirror, raw)
    if (mapped) items.push(mapped)
  }
  return { mirror, items }
}

interface RawAdaptiveFormat {
  itag?: string | number
  type?: string
  container?: string
  encoding?: string
  bitrate?: string | number
  clen?: string | number
  url?: string
}

interface RawVideoResponse {
  description?: string
  artist?: string
  album?: string
  musicTracks?: { artist?: string; album?: string }[]
  videoId?: string
  title?: string
  author?: string
  lengthSeconds?: number
  videoThumbnails?: unknown
  adaptiveFormats?: RawAdaptiveFormat[]
}

export function musicMetadata(
  data: Pick<RawVideoResponse, 'artist' | 'album' | 'musicTracks' | 'description' | 'title' | 'author'>,
) {
  const rawTitle = data.title?.trim() || ''
  const credit = rawTitle.match(/^(.+?)\s+[-\u2013\u2014]\s+(.+)$/)
  // YouTube Music's generated description lists "Song \u00b7 Artist" and then the release.
  const generated = data.description
    ?.trim()
    .match(/^Provided to YouTube by [^\n]+\n\s*([^\n]+?)\s+\u00b7\s+([^\n]+)\n\s*([^\n]+)/i)
  const track = data.musicTracks?.length === 1 ? data.musicTracks[0] : undefined
  const release = generated?.[3]?.trim() || ''
  return {
    artist:
      track?.artist?.trim() ||
      data.artist?.trim() ||
      generated?.[2]?.trim() ||
      credit?.[1] ||
      data.author?.trim().replace(/\s*-\s*Topic$/i, '') ||
      '',
    album:
      track?.album?.trim() || data.album?.trim() || (/^[\u2117\u00a9]|^Released on:/i.test(release) ? '' : release),
    title: generated?.[1]?.trim() || credit?.[2] || rawTitle,
  }
}

export async function fetchInvidiousVideo(
  mirrors: readonly string[],
  videoId: string,
  signal?: AbortSignal,
): Promise<InvidiousVideoDetails> {
  const { mirror, data } = await withMirrorFailover(
    mirrors,
    (base) =>
      fetchJsonWithTimeout<RawVideoResponse>(
        `${base}/api/v1/videos/${encodeURIComponent(videoId)}`,
        REQUEST_TIMEOUT_MS,
        signal,
      ),
    signal,
  )

  const formats: InvidiousAudioFormat[] = []
  for (const raw of data.adaptiveFormats ?? []) {
    const mimeType = typeof raw.type === 'string' ? raw.type : ''
    if (!mimeType.startsWith('audio/')) continue
    const itag = String(raw.itag ?? '').trim()
    if (!itag) continue
    const container = (raw.container ?? (mimeType.includes('mp4') ? 'm4a' : 'webm')).toLowerCase()
    const encoding = (raw.encoding ?? '').toLowerCase()
    const bitrate = Number(raw.bitrate ?? 0) || 0
    const contentLength = Number(raw.clen ?? 0) || 0
    const isM4a = container === 'm4a' || container === 'mp4' || mimeType.startsWith('audio/mp4')
    // Use /companion/latest_version directly: Invidious's /latest_version 302 omits
    // Access-Control-Allow-Origin, which causes browser fetch() to fail with CORS.
    const streamUrl = `${mirror}/companion/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`
    formats.push({
      itag,
      mimeType,
      container,
      encoding,
      bitrate,
      contentLength,
      streamUrl,
      isM4a,
    })
  }
  formats.sort((a, b) => b.bitrate - a.bitrate)

  const { artist, album, title: trackTitle } = musicMetadata(data)
  const bestAudio = formats[0] ?? null
  const bestM4a = formats.find((f) => f.isM4a) ?? null

  return {
    videoId: data.videoId ?? videoId,
    title: data.title?.trim() || videoId,
    artist,
    album,
    trackTitle,
    author: data.author?.trim() || '',
    lengthSeconds: typeof data.lengthSeconds === 'number' ? data.lengthSeconds : 0,
    thumbnailUrl: pickThumbnailUrl(mirror, data.videoThumbnails),
    youtubeUrl: youtubeVideoUrl(videoId),
    mirror,
    audioFormats: formats,
    bestAudio,
    bestM4a,
  }
}

interface RawPlaylistResponse {
  playlistId?: string
  title?: string
  author?: string
  videoCount?: number
  playlistThumbnail?: string
  videos?: (RawSearchItem | null)[]
}

export async function fetchInvidiousPlaylist(
  mirrors: readonly string[],
  playlistId: string,
  signal?: AbortSignal,
): Promise<InvidiousPlaylistDetails> {
  const { mirror, data } = await withMirrorFailover(
    mirrors,
    (base) =>
      fetchJsonWithTimeout<RawPlaylistResponse>(
        `${base}/api/v1/playlists/${encodeURIComponent(playlistId)}`,
        REQUEST_TIMEOUT_MS,
        signal,
      ),
    signal,
  )
  const videos: InvidiousSearchItem[] = []
  for (const raw of data.videos ?? []) {
    if (!raw?.videoId) continue
    const mapped = mapSearchItem(mirror, { ...raw, type: 'video' })
    if (mapped) videos.push(mapped)
  }
  const thumbnailUrl = data.playlistThumbnail
    ? /^https?:\/\//i.test(data.playlistThumbnail)
      ? data.playlistThumbnail
      : `${mirror}${data.playlistThumbnail.startsWith('/') ? '' : '/'}${data.playlistThumbnail}`
    : (videos[0]?.thumbnailUrl ?? '')
  return {
    playlistId: data.playlistId ?? playlistId,
    title: data.title?.trim() || playlistId,
    author: data.author?.trim() || '',
    videoCount: typeof data.videoCount === 'number' ? data.videoCount : videos.length,
    thumbnailUrl,
    youtubeUrl: youtubePlaylistUrl(playlistId),
    mirror,
    videos,
  }
}

/**
 * Download a stream URL with progress reporting via Fetch ReadableStream.
 */
export async function downloadStreamBytes(
  url: string,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status})`)
  const contentType = response.headers.get('content-type') || 'application/octet-stream'
  const total = Number(response.headers.get('content-length') ?? 0) || 0

  if (!response.body) {
    const ab = await response.arrayBuffer()
    const bytes = new Uint8Array(ab)
    onProgress?.(bytes.byteLength, total || bytes.byteLength)
    return { bytes, contentType }
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.byteLength
    onProgress?.(loaded, total)
  }
  const out = new Uint8Array(new ArrayBuffer(loaded))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes: out, contentType }
}

/**
 * Encode a decoded Web Audio API AudioBuffer into a standard 16-bit PCM WAV Blob.
 * Zero external dependencies and universally supported by the FiiO Snowsky Disc.
 */
export function encodeAudioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, Math.max(1, buffer.numberOfChannels))
  const sampleRate = buffer.sampleRate
  const length = buffer.length
  const bytesPerSample = 2
  const blockAlign = numChannels * bytesPerSample
  const dataSize = length * blockAlign
  const out = new ArrayBuffer(44 + dataSize)
  const view = new DataView(out)

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }

  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true) // 16-bit
  writeStr(36, 'data')
  view.setUint32(40, dataSize, true)

  const channels: Float32Array[] = []
  for (let ch = 0; ch < numChannels; ch++) channels.push(buffer.getChannelData(ch))

  let offset = 44
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch]?.[i] ?? 0))
      const int16 = sample < 0 ? sample * 0x8000 : sample * 0x7fff
      view.setInt16(offset, int16, true)
      offset += 2
    }
  }
  return new Blob([out], { type: 'audio/wav' })
}

/**
 * Transcode downloaded audio bytes (e.g. WebM/Opus) to a player-compatible
 * 16-bit PCM WAV File right in the browser using Web Audio API.
 */
export async function convertAudioToWavInBrowser(rawBytes: Uint8Array, baseName: string): Promise<File> {
  const win = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }
  const AudioCtx = win.AudioContext ?? win.webkitAudioContext
  if (!AudioCtx) throw new Error('Web Audio API unavailable for client-side conversion')
  const ctx = new AudioCtx()
  try {
    const copy = rawBytes.slice().buffer
    const decoded = await ctx.decodeAudioData(copy)
    const wavBlob = encodeAudioBufferToWav(decoded)
    return new File([wavBlob], `${baseName}.wav`, { type: 'audio/wav' })
  } finally {
    void ctx.close().catch(() => undefined)
  }
}

export function formatBitrate(bps: number): string {
  if (!bps || bps <= 0) return ''
  return `${Math.round(bps / 1000)} kbps`
}

export function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return ''
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  return `${m}:${String(sec).padStart(2, '0')}`
}
