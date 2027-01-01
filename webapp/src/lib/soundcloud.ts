/**
 * Typed same-origin client for the Host SoundCloud API (/api/soundcloud/*).
 *
 * Every request goes directly to the page's own origin: the Host performs all
 * upstream SoundCloud HTTPS traffic, and the browser never contacts SoundCloud.
 * Responses are validated at runtime; failures become SoundCloudError carrying
 * the server error code (or a client code), the HTTP status and retryAfterSec.
 * The Host contract lives in docs/soundcloud.md.
 */

export interface Track {
  id: string
  title: string
  artist: string
  permalink: string
  durationMs: number
  hasCover: boolean
  unavailableReason: string | null
}

export interface Page {
  items: Track[]
  nextOffset: number | null
}

export interface PreparedSession {
  session: string
  quality: string
  partCount: number
  durationMs: number
  hasInit: boolean
}

export type Session = PreparedSession

export interface CoverImage {
  bytes: Uint8Array<ArrayBuffer>
  mimeType: 'image/jpeg' | 'image/png'
}

export const SOUNDCLOUD_SERVER_ERROR_CODES = [
  'bad_request',
  'not_found',
  'method_not_allowed',
  'unsupported_url',
  'unavailable',
  'no_cover',
  'rate_limited',
  'service_unavailable',
  'upstream_error',
  'session_expired',
  'session_not_found',
  'upstream_unavailable',
] as const

export type SoundCloudServerErrorCode = (typeof SOUNDCLOUD_SERVER_ERROR_CODES)[number]

export type SoundCloudClientErrorCode =
  /** A 404 without a SoundCloud error body: an older Host that has no /api/soundcloud routes. */
  | 'host_unsupported'
  /** Any non-2xx answer without a recognized SoundCloud error body (for example the local Host PIN 401). */
  | 'http_error'
  /** fetch() rejected before an HTTP response arrived (offline, connection refused, ...). */
  | 'network_error'
  /** A 2xx answer whose body is not JSON or breaks the documented shape. */
  | 'invalid_response'
  /** A response body exceeded the byte cap while reading it. */
  | 'response_too_large'

export type SoundCloudErrorCode = SoundCloudServerErrorCode | SoundCloudClientErrorCode

export interface SoundCloudErrorDetails {
  /** HTTP status of the answer; null when no HTTP response was received. */
  status?: number | null
  /** Present on rate_limited and optionally on retryable upstream_unavailable. */
  retryAfterSec?: number
  /** Raw server code when it is not one of the documented codes. */
  serverCode?: string
  cause?: unknown
}

export class SoundCloudError extends Error {
  readonly code: SoundCloudErrorCode
  readonly status: number | null
  readonly retryAfterSec: number | undefined
  readonly serverCode: string | undefined

  constructor(code: SoundCloudErrorCode, message: string, details: SoundCloudErrorDetails = {}) {
    super(message, { cause: details.cause })
    this.name = 'SoundCloudError'
    this.code = code
    this.status = details.status ?? null
    this.retryAfterSec = details.retryAfterSec
    this.serverCode = details.serverCode
  }
}

const API_BASE = '/api/soundcloud'
/** The Host bounds a single part to 8 MiB; init segments and media parts share the cap. */
export const SOUNDCLOUD_MAX_PART_BYTES = 8 * 1024 * 1024
/** The Host bounds a cover image to 4 MiB. */
export const SOUNDCLOUD_MAX_COVER_BYTES = 4 * 1024 * 1024

const TRACK_ID = /^[1-9][0-9]{0,19}$/
const KNOWN_SERVER_CODES: ReadonlySet<string> = new Set<string>(SOUNDCLOUD_SERVER_ERROR_CODES)
const STATUS_FALLBACK_CODES: Readonly<Record<number, SoundCloudServerErrorCode>> = {
  405: 'method_not_allowed',
  410: 'session_expired',
  429: 'rate_limited',
}

export interface SoundCloudRequestOptions {
  signal?: AbortSignal
}

export interface PartRequestOptions extends SoundCloudRequestOptions {
  /** Called after each read chunk with the total bytes read so far and the Content-Length (null when chunked). */
  onProgress?: (loadedBytes: number, totalBytes: number | null) => void
  /** Maximum accepted part size; defaults to SOUNDCLOUD_MAX_PART_BYTES (8 MiB). */
  maxBytes?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function invalidArgument(message: string): SoundCloudError {
  return new SoundCloudError('bad_request', message, { status: null })
}

function invalidResponse(message: string, status: number, cause?: unknown): SoundCloudError {
  return new SoundCloudError('invalid_response', message, { status, cause })
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  )
}

function isAbortLike(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || isAbortError(error)
}

function parseTrack(raw: unknown, where: string, status: number): Track {
  if (!isRecord(raw)) throw invalidResponse(`${where}: track is not an object`, status)
  const { id, title, artist, permalink, durationMs, hasCover, unavailableReason } = raw
  if (typeof id !== 'string' || !TRACK_ID.test(id)) throw invalidResponse(`${where}: invalid track id`, status)
  if (typeof title !== 'string' || !title) throw invalidResponse(`${where}: invalid track title`, status)
  if (typeof artist !== 'string') throw invalidResponse(`${where}: invalid track artist`, status)
  if (typeof permalink !== 'string' || !/^https:\/\//i.test(permalink)) {
    throw invalidResponse(`${where}: invalid track permalink`, status)
  }
  if (!isNonNegativeInt(durationMs)) throw invalidResponse(`${where}: invalid track durationMs`, status)
  if (typeof hasCover !== 'boolean') throw invalidResponse(`${where}: invalid track hasCover`, status)
  if (unavailableReason !== null && typeof unavailableReason !== 'string') {
    throw invalidResponse(`${where}: invalid track unavailableReason`, status)
  }
  return { id, title, artist, permalink, durationMs, hasCover, unavailableReason }
}

function parsePage(raw: unknown, status: number): Page {
  if (!isRecord(raw)) throw invalidResponse('search: page is not an object', status)
  const { items, nextOffset } = raw
  if (!Array.isArray(items)) throw invalidResponse('search: items is not an array', status)
  if (nextOffset !== null && !isNonNegativeInt(nextOffset)) {
    throw invalidResponse('search: invalid nextOffset', status)
  }
  return {
    items: items.map((item, index) => parseTrack(item, `search.items[${index}]`, status)),
    nextOffset,
  }
}

function parsePrepared(raw: unknown, status: number): PreparedSession {
  if (!isRecord(raw)) throw invalidResponse('prepare: response is not an object', status)
  const { session, quality, partCount, durationMs, hasInit } = raw
  if (typeof session !== 'string' || !session) throw invalidResponse('prepare: invalid session', status)
  if (typeof quality !== 'string' || !quality) throw invalidResponse('prepare: invalid quality', status)
  if (!isNonNegativeInt(partCount) || partCount < 1) throw invalidResponse('prepare: invalid partCount', status)
  if (!isNonNegativeInt(durationMs)) throw invalidResponse('prepare: invalid durationMs', status)
  if (typeof hasInit !== 'boolean') throw invalidResponse('prepare: invalid hasInit', status)
  return { session, quality, partCount, durationMs, hasInit }
}

function retryAfterFromHeader(response: Response): number | undefined {
  const header = response.headers.get('retry-after')?.trim()
  if (!header || !/^[0-9]+$/.test(header)) return undefined
  const seconds = Number(header)
  return seconds > 0 ? seconds : undefined
}

async function soundCloudErrorFromResponse(response: Response, label: string): Promise<SoundCloudError> {
  let text = ''
  try {
    text = await response.text()
  } catch {
    // An unreadable error body leaves the status and headers as the only signal.
  }

  let bodyCode: string | undefined
  let bodyRetryAfter: number | undefined
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) {
        if (typeof parsed.code === 'string' && parsed.code.trim()) bodyCode = parsed.code
        bodyRetryAfter = positiveInt(parsed.retryAfterSec)
      }
    } catch {
      // Non-JSON error body (older Host, local PIN challenge, proxy HTML).
    }
  }

  const headerRetryAfter = retryAfterFromHeader(response)
  const fallback = STATUS_FALLBACK_CODES[response.status]
  let code: SoundCloudErrorCode
  let serverCode: string | undefined
  if (bodyCode && KNOWN_SERVER_CODES.has(bodyCode)) {
    code = bodyCode as SoundCloudServerErrorCode
  } else if (bodyCode) {
    code = 'http_error'
    serverCode = bodyCode
  } else if (fallback) {
    code = fallback
  } else if (response.status === 404) {
    code = 'host_unsupported'
  } else {
    code = 'http_error'
  }

  const retryAfterSec = bodyRetryAfter ?? headerRetryAfter ?? (code === 'rate_limited' ? 1 : undefined)
  const suffix = serverCode ? ` (${serverCode})` : ''
  const detail = text ? '' : ' with an empty body'
  return new SoundCloudError(code, `${label} failed: ${code}${suffix} (HTTP ${response.status})${detail}`, {
    status: response.status,
    retryAfterSec,
    serverCode,
  })
}

function urlFor(path: string, params: URLSearchParams): string {
  const query = params.toString()
  return query ? `${API_BASE}/${path}?${query}` : `${API_BASE}/${path}`
}

async function request(
  path: string,
  params: URLSearchParams,
  method: 'GET' | 'DELETE',
  options: SoundCloudRequestOptions & { accept?: string },
): Promise<Response> {
  options.signal?.throwIfAborted()
  try {
    return await fetch(urlFor(path, params), {
      method,
      headers: options.accept ? { Accept: options.accept } : undefined,
      cache: 'no-store',
      signal: options.signal,
    })
  } catch (error) {
    if (isAbortLike(error, options.signal)) throw error
    throw new SoundCloudError('network_error', `${method} ${path} failed: network error`, {
      status: null,
      cause: error,
    })
  }
}

async function readJson(
  path: string,
  params: URLSearchParams,
  options: SoundCloudRequestOptions,
): Promise<{ data: unknown; status: number }> {
  const response = await request(path, params, 'GET', { ...options, accept: 'application/json' })
  if (!response.ok) throw await soundCloudErrorFromResponse(response, `GET /api/soundcloud/${path}`)
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    if (isAbortLike(error, options.signal)) throw error
    throw new SoundCloudError('network_error', `GET ${path} failed while reading the body`, {
      status: response.status,
      cause: error,
    })
  }
  try {
    return { data: JSON.parse(text) as unknown, status: response.status }
  } catch (error) {
    throw invalidResponse(`GET ${path}: response is not valid JSON`, response.status, error)
  }
}

async function readBytes(
  response: Response,
  maxBytes: number,
  options: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number | null) => void },
): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = response.headers.get('content-length')?.trim()
  const total = contentLength && /^[0-9]+$/.test(contentLength) ? Number(contentLength) : null
  const tooLarge = (): SoundCloudError =>
    new SoundCloudError('response_too_large', `Response exceeds ${maxBytes} bytes`, { status: response.status })

  if (total !== null && total > maxBytes) {
    if (response.body) await response.body.cancel().catch(() => undefined)
    throw tooLarge()
  }

  if (!response.body) {
    let buffer: ArrayBuffer
    try {
      buffer = await response.arrayBuffer()
    } catch (error) {
      if (isAbortLike(error, options.signal)) throw error
      throw new SoundCloudError('network_error', 'Failed while reading the response body', {
        status: response.status,
        cause: error,
      })
    }
    if (buffer.byteLength > maxBytes) throw tooLarge()
    options.onProgress?.(buffer.byteLength, total)
    return new Uint8Array(buffer)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  try {
    for (;;) {
      options.signal?.throwIfAborted()
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch (error) {
        if (isAbortLike(error, options.signal)) throw error
        throw new SoundCloudError('network_error', 'Failed while reading the response body', {
          status: response.status,
          cause: error,
        })
      }
      if (chunk.done) break
      const value = chunk.value
      if (value.byteLength === 0) continue
      loaded += value.byteLength
      if (loaded > maxBytes) throw tooLarge()
      chunks.push(value)
      options.onProgress?.(loaded, total)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(new ArrayBuffer(loaded))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** Search tracks. `q` is trimmed; empty or >200 characters is rejected locally as bad_request. */
export async function searchSoundCloud(q: string, offset = 0, options: SoundCloudRequestOptions = {}): Promise<Page> {
  if (typeof q !== 'string') throw invalidArgument('search: query must be a string')
  const query = q.trim()
  const length = Array.from(query).length
  if (length < 1 || length > 200) throw invalidArgument('search: query must be 1-200 characters')
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) {
    throw invalidArgument('search: offset must be an integer in 0..100000')
  }
  const params = new URLSearchParams()
  params.set('q', query)
  params.set('offset', String(offset))
  const { data, status } = await readJson('search', params, options)
  return parsePage(data, status)
}

/** Resolve a canonical public SoundCloud track URL; the Host validates the URL shape. */
export async function resolveSoundCloudTrack(url: string, options: SoundCloudRequestOptions = {}): Promise<Track> {
  if (typeof url !== 'string') throw invalidArgument('resolve: url must be a string')
  const value = url.trim()
  if (!value) throw invalidArgument('resolve: url is required')
  const params = new URLSearchParams()
  params.set('url', value)
  const { data, status } = await readJson('resolve', params, options)
  return parseTrack(data, 'resolve', status)
}

/** Prepare a track for download and obtain a bounded Host session. */
export async function prepareSoundCloud(id: string, options: SoundCloudRequestOptions = {}): Promise<PreparedSession> {
  if (typeof id !== 'string' || !TRACK_ID.test(id)) throw invalidArgument('prepare: invalid track id')
  const params = new URLSearchParams()
  params.set('id', id)
  const { data, status } = await readJson('prepare', params, options)
  return parsePrepared(data, status)
}

/**
 * Fetch one part of a prepared session. The Host streams chunked without a
 * Content-Length, so progress reports bytes actually read; `totalBytes` is
 * null when the response length is unknown. Reading stops with
 * `response_too_large` as soon as the body exceeds `maxBytes` (8 MiB default);
 * an announced Content-Length above the cap is rejected before reading.
 */
export async function fetchPart(
  session: string,
  index: number,
  options: PartRequestOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof session !== 'string' || !session) throw invalidArgument('part: session is required')
  if (!Number.isInteger(index) || index < 0) throw invalidArgument('part: index must be a non-negative integer')
  const maxBytes = options.maxBytes ?? SOUNDCLOUD_MAX_PART_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw invalidArgument('part: maxBytes must be a positive integer')
  }
  const params = new URLSearchParams()
  params.set('session', session)
  params.set('index', String(index))
  const response = await request('part', params, 'GET', { signal: options.signal, accept: 'application/octet-stream' })
  if (!response.ok) throw await soundCloudErrorFromResponse(response, 'GET /api/soundcloud/part')
  return readBytes(response, maxBytes, { signal: options.signal, onProgress: options.onProgress })
}

/** Fetch the cover image (JPEG or PNG, capped at 4 MiB) for a track id. */
export async function fetchCover(id: string, options: SoundCloudRequestOptions = {}): Promise<CoverImage> {
  if (typeof id !== 'string' || !TRACK_ID.test(id)) throw invalidArgument('cover: invalid track id')
  const params = new URLSearchParams()
  params.set('id', id)
  const response = await request('cover', params, 'GET', {
    signal: options.signal,
    accept: 'image/jpeg, image/png',
  })
  if (!response.ok) throw await soundCloudErrorFromResponse(response, 'GET /api/soundcloud/cover')
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (contentType !== 'image/jpeg' && contentType !== 'image/png') {
    if (response.body) await response.body.cancel().catch(() => undefined)
    throw invalidResponse(`cover: unexpected content type "${contentType}"`, response.status)
  }
  const bytes = await readBytes(response, SOUNDCLOUD_MAX_COVER_BYTES, { signal: options.signal })
  if (bytes.byteLength === 0) throw invalidResponse('cover: empty image', response.status)
  return { bytes, mimeType: contentType }
}

/**
 * Close a prepared session. Idempotent: `204` and `404` both resolve (an
 * unknown/already-closed session has nothing to release, and an older Host
 * without the route returns 404). Other HTTP failures and network errors
 * reject with SoundCloudError so callers may ignore them when cleaning up.
 */
export async function closeSession(session: string, options: SoundCloudRequestOptions = {}): Promise<void> {
  if (typeof session !== 'string' || !session) throw invalidArgument('session: session is required')
  if (new TextEncoder().encode(session).byteLength > 128) throw invalidArgument('session: session is too long')
  const params = new URLSearchParams()
  params.set('session', session)
  const response = await request('session', params, 'DELETE', { signal: options.signal })
  if (response.ok || response.status === 404) {
    if (response.body) await response.body.cancel().catch(() => undefined)
    return
  }
  throw await soundCloudErrorFromResponse(response, 'DELETE /api/soundcloud/session')
}
