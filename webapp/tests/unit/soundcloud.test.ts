import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SOUNDCLOUD_MAX_COVER_BYTES,
  SOUNDCLOUD_MAX_PART_BYTES,
  SoundCloudError,
  closeSession,
  fetchCover,
  fetchPart,
  prepareSoundCloud,
  resolveSoundCloudTrack,
  searchSoundCloud,
} from '../../src/lib/soundcloud'

const TRACK = {
  id: '1000001',
  title: 'Daylight Test Tone',
  artist: 'Synthetic Artist',
  permalink: 'https://soundcloud.com/synthetic-artist/daylight-test-tone',
  durationMs: 25000,
  hasCover: true,
  unavailableReason: null,
}

const PREPARED = {
  session: 'fixture-session-0001',
  quality: 'aac_160k',
  partCount: 4,
  durationMs: 25000,
  hasInit: true,
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  })
}

function streamResponse(
  chunks: Uint8Array[],
  options: { headers?: Record<string, string>; signal?: AbortSignal; onPull?: () => void } = {},
): Response {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      options.onPull?.()
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream', ...options.headers },
  })
}

function mockFetch(impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const fetchMock = vi.fn(impl)
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function rejected(promise: Promise<unknown>): Promise<SoundCloudError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof SoundCloudError) return error
    throw error
  }
  throw new Error('expected the promise to reject')
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('soundcloud client requests and validation', () => {
  it('encodes search queries and offset through same-origin URLSearchParams', async () => {
    const fetchMock = mockFetch(() => Promise.resolve(jsonResponse({ items: [TRACK], nextOffset: 2 })))
    const controller = new AbortController()
    const query = 'Кириллица & = # + ? 100%'
    const page = await searchSoundCloud(`  ${query}  `, 20, { signal: controller.signal })

    expect(page).toEqual({ items: [TRACK], nextOffset: 2 })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url.startsWith('/api/soundcloud/search?')).toBe(true)
    expect(new URL(url, 'https://player.test').origin).toBe('https://player.test')
    expect(url).not.toContain('Кириллица')
    expect(url).not.toContain('#')
    const params = new URL(url, 'https://player.test').searchParams
    expect(params.get('q')).toBe(query)
    expect(params.get('offset')).toBe('20')
    expect([...params.keys()]).toEqual(['q', 'offset'])
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
    expect(init.headers).toEqual({ Accept: 'application/json' })
    expect(init.signal).toBe(controller.signal)
  })

  it('sends offset 0 by default and rejects invalid queries/offsets before fetch', async () => {
    const fetchMock = mockFetch(() => Promise.resolve(jsonResponse({ items: [], nextOffset: null })))
    await expect(searchSoundCloud('  q  ')).resolves.toEqual({ items: [], nextOffset: null })
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(new URL(url, 'https://player.test').searchParams.get('offset')).toBe('0')
    fetchMock.mockClear()

    for (const run of [
      () => searchSoundCloud(''),
      () => searchSoundCloud('   '),
      () => searchSoundCloud('я'.repeat(201)),
      () => searchSoundCloud('ok', -1),
      () => searchSoundCloud('ok', 1.5),
      () => searchSoundCloud('ok', 100001),
    ]) {
      const error = await rejected(run())
      expect(error).toBeInstanceOf(SoundCloudError)
      expect(error.code).toBe('bad_request')
      expect(error.status).toBeNull()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('resolves a track URL and sends it as a single encoded url parameter', async () => {
    const fetchMock = mockFetch(() => Promise.resolve(jsonResponse(TRACK)))
    const link = 'https://soundcloud.com/artist/track?utm_source=x&y=1'
    await expect(resolveSoundCloudTrack(` ${link} `)).resolves.toEqual(TRACK)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url.startsWith('/api/soundcloud/resolve?')).toBe(true)
    const params = new URL(url, 'https://player.test').searchParams
    expect([...params.keys()]).toEqual(['url'])
    expect(params.get('url')).toBe(link)
    expect(init.method).toBe('GET')

    const empty = await rejected(resolveSoundCloudTrack('  '))
    expect(empty.code).toBe('bad_request')
  })

  it('prepares a track id and validates the id shape locally', async () => {
    const fetchMock = mockFetch(() => Promise.resolve(jsonResponse(PREPARED)))
    await expect(prepareSoundCloud('1000001')).resolves.toEqual(PREPARED)
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/soundcloud/prepare?id=1000001')
    fetchMock.mockClear()

    for (const bad of ['', 'abc', '01000001', '123456789012345678901', '10 01']) {
      const error = await rejected(prepareSoundCloud(bad))
      expect(error.code).toBe('bad_request')
      expect(error.status).toBeNull()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('soundcloud client responses', () => {
  it('parses tracks, unavailable reasons, pagination and session fields', async () => {
    mockFetch(() =>
      Promise.resolve(
        jsonResponse({
          items: [TRACK, { ...TRACK, id: '1000003', hasCover: false, unavailableReason: 'blocked' }],
          nextOffset: null,
        }),
      ),
    )
    const page = await searchSoundCloud('daylight', 2)
    expect(page.items[1]).toMatchObject({ id: '1000003', hasCover: false, unavailableReason: 'blocked' })
    expect(page.nextOffset).toBeNull()

    mockFetch(() => Promise.resolve(jsonResponse(PREPARED)))
    await expect(prepareSoundCloud('1000001')).resolves.toEqual({
      session: 'fixture-session-0001',
      quality: 'aac_160k',
      partCount: 4,
      durationMs: 25000,
      hasInit: true,
    })
  })

  it('classifies server error bodies, HTTP status, retryAfterSec and the local PIN 401', async () => {
    mockFetch(() => Promise.resolve(jsonResponse({ code: 'unavailable' }, 422)))
    expect(await rejected(prepareSoundCloud('1000001'))).toMatchObject({
      code: 'unavailable',
      status: 422,
      retryAfterSec: undefined,
    })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'unsupported_url' }, 400)))
    expect(await rejected(resolveSoundCloudTrack('https://soundcloud.com/x/sets/y'))).toMatchObject({
      code: 'unsupported_url',
      status: 400,
    })

    mockFetch(() => Promise.resolve(new Response('Authentication required', { status: 401 })))
    const pin = await rejected(searchSoundCloud('daylight'))
    expect(pin).toBeInstanceOf(SoundCloudError)
    expect(pin.code).toBe('http_error')
    expect(pin.status).toBe(401)
    expect(pin.retryAfterSec).toBeUndefined()

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'not_found' }, 404)))
    expect(await rejected(resolveSoundCloudTrack('https://soundcloud.com/a/b'))).toMatchObject({
      code: 'not_found',
      status: 404,
    })
  })

  it('reads 429 retryAfterSec from the JSON body or Retry-After and defaults to 1', async () => {
    mockFetch(() =>
      Promise.resolve(jsonResponse({ code: 'rate_limited', retryAfterSec: 7 }, 429, { 'Retry-After': '99' })),
    )
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({
      code: 'rate_limited',
      status: 429,
      retryAfterSec: 7,
    })

    mockFetch(() => Promise.resolve(new Response('Too many', { status: 429, headers: { 'Retry-After': '9' } })))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({
      code: 'rate_limited',
      status: 429,
      retryAfterSec: 9,
    })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'rate_limited' }, 429)))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({
      code: 'rate_limited',
      status: 429,
      retryAfterSec: 1,
    })
  })

  it('maps 410 session_expired and part/session not_found errors', async () => {
    mockFetch(() => Promise.resolve(jsonResponse({ code: 'session_expired' }, 410)))
    expect(await rejected(fetchPart('sess', 2))).toMatchObject({ code: 'session_expired', status: 410 })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'session_not_found' }, 404)))
    expect(await rejected(fetchPart('sess', 0))).toMatchObject({ code: 'session_not_found', status: 404 })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'upstream_unavailable', retryAfterSec: 1 }, 503)))
    expect(await rejected(fetchPart('sess', 0))).toMatchObject({
      code: 'upstream_unavailable',
      status: 503,
      retryAfterSec: 1,
    })
  })

  it('recognizes an older Host returning 404 without a SoundCloud error body', async () => {
    mockFetch(() => Promise.resolve(new Response('<html>404 Not Found</html>', { status: 404 })))
    const error = await rejected(searchSoundCloud('daylight'))
    expect(error).toBeInstanceOf(SoundCloudError)
    expect(error.code).toBe('host_unsupported')
    expect(error.status).toBe(404)

    mockFetch(() => Promise.resolve(jsonResponse({ error: 'missing' }, 404)))
    expect(await rejected(searchSoundCloud('daylight'))).toMatchObject({ code: 'host_unsupported', status: 404 })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'future_code' }, 404)))
    expect(await rejected(searchSoundCloud('daylight'))).toMatchObject({
      code: 'http_error',
      status: 404,
      serverCode: 'future_code',
    })
  })

  it('classifies 5xx failures with and without JSON error bodies', async () => {
    mockFetch(() => Promise.resolve(jsonResponse({ code: 'upstream_error' }, 502)))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({ code: 'upstream_error', status: 502 })

    mockFetch(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({ code: 'http_error', status: 502 })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'upstream_unavailable', retryAfterSec: 3 }, 503)))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({
      code: 'upstream_unavailable',
      status: 503,
      retryAfterSec: 3,
    })

    mockFetch(() => Promise.resolve(new Response('oops', { status: 500 })))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({ code: 'http_error', status: 500 })

    mockFetch(() => Promise.resolve(new Response('Method Not Allowed', { status: 405 })))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({ code: 'method_not_allowed', status: 405 })
    mockFetch(() => Promise.resolve(new Response('Gone', { status: 410 })))
    expect(await rejected(fetchPart('s', 0))).toMatchObject({ code: 'session_expired', status: 410 })
  })

  it('rejects invalid JSON and contract-breaking payloads', async () => {
    mockFetch(() => Promise.resolve(new Response('<html>index</html>', { status: 200 })))
    expect(await rejected(searchSoundCloud('x'))).toMatchObject({ code: 'invalid_response', status: 200 })

    const badPages: unknown[] = [
      null,
      [],
      {},
      { items: 'nope', nextOffset: null },
      { items: [], nextOffset: '2' },
      { items: [], nextOffset: -1 },
      { items: [{}], nextOffset: null },
      { items: [{ ...TRACK, id: '01000001' }], nextOffset: null },
      { items: [{ ...TRACK, title: '' }], nextOffset: null },
      { items: [{ ...TRACK, permalink: 'http://soundcloud.com/a/b' }], nextOffset: null },
      { items: [{ ...TRACK, durationMs: 1.5 }], nextOffset: null },
      { items: [{ ...TRACK, hasCover: 'yes' }], nextOffset: null },
      { items: [{ ...TRACK, unavailableReason: 42 }], nextOffset: null },
    ]
    for (const body of badPages) {
      mockFetch(() => Promise.resolve(jsonResponse(body)))
      const error = await rejected(searchSoundCloud('x'))
      expect(error, JSON.stringify(body)).toMatchObject({ code: 'invalid_response', status: 200 })
    }

    const badPrepared: unknown[] = [
      null,
      { ...PREPARED, session: '' },
      { ...PREPARED, quality: '' },
      { ...PREPARED, partCount: 0 },
      { ...PREPARED, partCount: 1.5 },
      { ...PREPARED, durationMs: -1 },
      { ...PREPARED, hasInit: 'true' },
    ]
    for (const body of badPrepared) {
      mockFetch(() => Promise.resolve(jsonResponse(body)))
      expect(await rejected(prepareSoundCloud('1000001')), JSON.stringify(body)).toMatchObject({
        code: 'invalid_response',
      })
    }
  })

  it('wraps network failures and passes aborts through untouched', async () => {
    mockFetch(() => Promise.reject(new TypeError('Failed to fetch')))
    const network = await rejected(searchSoundCloud('x'))
    expect(network).toMatchObject({ code: 'network_error', status: null })

    const aborted = new AbortController()
    aborted.abort()
    const fetchMock = mockFetch(() => Promise.resolve(jsonResponse({ items: [], nextOffset: null })))
    await expect(searchSoundCloud('x', 0, { signal: aborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fetchMock).not.toHaveBeenCalled()

    const running = new AbortController()
    mockFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          })
        }),
    )
    const pending = searchSoundCloud('x', 0, { signal: running.signal })
    running.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('soundcloud parts and covers', () => {
  it('reads a chunked part with unknown total and reports read progress', async () => {
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7, 8])]
    const fetchMock = mockFetch(() => Promise.resolve(streamResponse(chunks)))
    const progress: [number, number | null][] = []
    const bytes = await fetchPart('abc+/=', 2, { onProgress: (loaded, total) => progress.push([loaded, total]) })

    expect([...bytes]).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(progress).toEqual([
      [3, null],
      [8, null],
    ])
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url.startsWith('/api/soundcloud/part?')).toBe(true)
    const params = new URL(url, 'https://player.test').searchParams
    expect([...params.keys()]).toEqual(['session', 'index'])
    expect(params.get('session')).toBe('abc+/=')
    expect(params.get('index')).toBe('2')
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
  })

  it('reports Content-Length as the total when the Host provides it', async () => {
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])]
    mockFetch(() => Promise.resolve(streamResponse(chunks, { headers: { 'Content-Length': '4' } })))
    const progress: [number, number | null][] = []
    const bytes = await fetchPart('s', 0, { onProgress: (loaded, total) => progress.push([loaded, total]) })
    expect([...bytes]).toEqual([1, 2, 3, 4])
    expect(progress).toEqual([
      [2, 4],
      [4, 4],
    ])
  })

  it('stops when a streamed part exceeds maxBytes and rejects an oversized Content-Length before reading', async () => {
    mockFetch(() => Promise.resolve(streamResponse([new Uint8Array(5).fill(1), new Uint8Array(5).fill(2)])))
    const progress: number[] = []
    const streamed = await rejected(
      fetchPart('s', 0, {
        maxBytes: 8,
        onProgress: (loaded) => progress.push(loaded),
      }),
    )
    expect(streamed).toMatchObject({ code: 'response_too_large', status: 200 })
    expect(progress).toEqual([5])

    let pulls = 0
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++
          controller.enqueue(new Uint8Array(4))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    mockFetch(
      () =>
        new Promise((resolve) => {
          resolve(
            new Response(stream, {
              status: 200,
              headers: { 'Content-Length': '9000000' },
            }),
          )
        }),
    )
    const announced = await rejected(fetchPart('s', 0))
    expect(announced).toMatchObject({ code: 'response_too_large', status: 200 })
    expect(pulls).toBe(0)
    expect(SOUNDCLOUD_MAX_PART_BYTES).toBe(8 * 1024 * 1024)
  })

  it('accepts a part exactly at maxBytes and aborts mid-stream when the signal fires', async () => {
    mockFetch(() => Promise.resolve(streamResponse([new Uint8Array(8)])))
    await expect(fetchPart('s', 0, { maxBytes: 8 })).resolves.toHaveLength(8)

    const controller = new AbortController()
    mockFetch(() => Promise.resolve(streamResponse([new Uint8Array(4), new Uint8Array(4)])))
    const pending = fetchPart('s', 0, {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('validates part arguments and part error responses', async () => {
    const fetchMock = mockFetch(() => Promise.resolve(streamResponse([])))
    for (const run of [
      () => fetchPart('', 0),
      () => fetchPart('s', -1),
      () => fetchPart('s', 0.5),
      () => fetchPart('s', 0, { maxBytes: 0 }),
    ]) {
      expect((await rejected(run())).code).toBe('bad_request')
    }
    expect(fetchMock).not.toHaveBeenCalled()

    mockFetch(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })))
    expect(await rejected(fetchPart('s', 0))).toMatchObject({ code: 'http_error', status: 502 })
  })

  it('fetches covers with the expected mime type and a 4 MiB cap', async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    const fetchMock = mockFetch(
      () =>
        new Promise((resolve) => {
          resolve(
            new Response(bytes, {
              status: 200,
              headers: { 'Content-Type': 'image/jpeg; charset=binary' },
            }),
          )
        }),
    )
    const cover = await fetchCover('1000001')
    expect(cover.mimeType).toBe('image/jpeg')
    expect([...cover.bytes]).toEqual([...bytes])
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/soundcloud/cover?id=1000001')
    expect(init.method).toBe('GET')

    mockFetch(() => Promise.resolve(new Response('nope', { status: 200, headers: { 'Content-Type': 'text/html' } })))
    expect(await rejected(fetchCover('1000001'))).toMatchObject({ code: 'invalid_response', status: 200 })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'no_cover' }, 404)))
    expect(await rejected(fetchCover('1000001'))).toMatchObject({ code: 'no_cover', status: 404 })

    mockFetch(
      () =>
        new Promise((resolve) => {
          resolve(
            new Response(new Uint8Array(SOUNDCLOUD_MAX_COVER_BYTES + 1), {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            }),
          )
        }),
    )
    expect(await rejected(fetchCover('1000001'))).toMatchObject({ code: 'response_too_large', status: 200 })
  })

  it('closes sessions idempotently with DELETE', async () => {
    const firstFetch = mockFetch(() => Promise.resolve(new Response(null, { status: 204 })))
    await expect(closeSession('sess+/=')).resolves.toBeUndefined()
    const [url, init] = firstFetch.mock.calls[0] as [string, RequestInit]
    expect(url.startsWith('/api/soundcloud/session?')).toBe(true)
    expect(new URL(url, 'https://player.test').searchParams.get('session')).toBe('sess+/=')
    expect(init.method).toBe('DELETE')

    mockFetch(() => Promise.resolve(new Response('Not Found', { status: 404 })))
    await expect(closeSession('sess')).resolves.toBeUndefined()

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'bad_request' }, 400)))
    expect(await rejected(closeSession('sess'))).toMatchObject({ code: 'bad_request', status: 400 })

    mockFetch(() => Promise.resolve(jsonResponse({ code: 'upstream_error' }, 502)))
    expect(await rejected(closeSession('sess'))).toMatchObject({ code: 'upstream_error', status: 502 })

    mockFetch(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await rejected(closeSession('sess'))).toMatchObject({ code: 'network_error', status: null })

    const untouched = mockFetch(() => Promise.resolve(new Response(null, { status: 204 })))
    expect((await rejected(closeSession(''))).code).toBe('bad_request')
    expect((await rejected(closeSession('x'.repeat(129)))).code).toBe('bad_request')
    expect(untouched).not.toHaveBeenCalled()
  })
})
