import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  coverImageMime,
  fetchCoverImage,
  formatBitrate,
  formatDuration,
  parseYouTubeTarget,
  pickThumbnailUrl,
  sanitizeFilename,
  searchInvidious,
  youtubePlaylistUrl,
  youtubeVideoUrl,
} from '../../src/lib/invidious'
import { normalizeMirrorUrl } from '../../src/stores/hostState'
import { computeBackoffMs, isRetryableYouTubeError } from '../../src/stores/youtube'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('invidious helpers', () => {
  it('detects JPEG and PNG bytes', () => {
    expect(coverImageMime(JPEG)).toBe('image/jpeg')
    expect(coverImageMime(PNG)).toBe('image/png')
    expect(coverImageMime(new TextEncoder().encode('<html>'))).toBeNull()
    expect(coverImageMime(new Uint8Array([0xff, 0xd8]))).toBeNull()
  })

  it('downloads the first usable cover in order without duplicates', async () => {
    const asked: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        if (url.endsWith('/404')) return Promise.resolve(new Response(null, { status: 404 }))
        if (url.endsWith('/html')) {
          return Promise.resolve(new Response('<html>blocked</html>', { headers: { 'content-type': 'text/html' } }))
        }
        if (url.endsWith('/broken')) return Promise.reject(new TypeError('Failed to fetch'))
        if (url.endsWith('/png')) {
          return Promise.resolve(new Response(PNG, { headers: { 'content-type': 'application/octet-stream' } }))
        }
        return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'text/plain' } }))
      }),
    )

    const blob = await fetchCoverImage([
      'https://inv.example/404',
      'https://inv.example/html',
      'https://inv.example/broken',
      'https://inv.example/404',
      'https://inv.example/png',
      'https://inv.example/other-jpeg',
    ])
    expect(blob?.type).toBe('image/png')
    if (!blob) throw new Error('expected a cover blob')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PNG)
    expect(asked).toEqual([
      'https://inv.example/404',
      'https://inv.example/html',
      'https://inv.example/broken',
      'https://inv.example/png',
    ])
  })

  it('rethrows cancellation while loading a cover', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(fetchCoverImage(['https://inv.example/cover'], controller.signal)).rejects.toThrow()
  })

  it('does not fetch when cancelled before the request and stops an in-flight cover download', async () => {
    const asked: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start() {
                // Body never completes.
              },
            }),
            { status: 200 },
          ),
        )
      }),
    )

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      fetchCoverImage(['https://inv.example/hang', 'https://inv.example/next'], preAborted.signal),
    ).rejects.toThrow()
    expect(asked).toEqual([])

    const controller = new AbortController()
    const pending = fetchCoverImage(['https://inv.example/hang', 'https://inv.example/next'], controller.signal)
    await Promise.resolve()
    await Promise.resolve()
    expect(asked).toEqual(['https://inv.example/hang'])
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(asked).toEqual(['https://inv.example/hang'])
  })

  it('moves to the next cover URL after a 6-second timeout while reading the body', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const asked: string[] = []
    const signals: (AbortSignal | null | undefined)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        signals.push(init?.signal)
        if (url.endsWith('/hang')) {
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start() {
                  // Body never completes.
                },
              }),
              { status: 200 },
            ),
          )
        }
        return Promise.resolve(new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } }))
      }),
    )

    const pending = fetchCoverImage(['https://inv.example/hang', 'https://inv.example/ok'])
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toEqual(['https://inv.example/hang'])
    await vi.advanceTimersByTimeAsync(5_999)
    expect(asked).toEqual(['https://inv.example/hang'])
    await vi.advanceTimersByTimeAsync(1)
    const blob = await pending

    expect(blob?.type).toBe('image/jpeg')
    expect(asked).toEqual(['https://inv.example/hang', 'https://inv.example/ok'])
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)
  })

  it('works without AbortSignal.any, AbortSignal.timeout and throwIfAborted', async () => {
    const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
    const timeout = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout')
    const throwIfAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'throwIfAborted')
    const asked: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        if (url.includes('/api/v1/search')) {
          return Promise.resolve(
            Response.json([
              {
                type: 'video',
                videoId: 'vid1',
                title: 'Night Drive',
                author: 'Northline',
                lengthSeconds: 200,
                videoThumbnails: [{ quality: 'maxresdefault', url: '/vi/vid1/maxresdefault.jpg' }],
              },
            ]),
          )
        }
        return Promise.resolve(new Response(JPEG, { status: 200 }))
      }),
    )
    try {
      Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true })
      Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true })
      Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', {
        value: undefined,
        configurable: true,
        writable: true,
      })

      const blob = await fetchCoverImage(['https://inv.example/cover'])
      expect(blob?.type).toBe('image/jpeg')
      const search = await searchInvidious(['https://m1.example'], 'Night Drive', 'video')
      expect(search.items).toHaveLength(1)
      expect(asked).toEqual(['https://inv.example/cover', 'https://m1.example/api/v1/search?q=Night+Drive&type=video'])

      const aborted = new AbortController()
      aborted.abort()
      await expect(fetchCoverImage(['https://inv.example/cover'], aborted.signal)).rejects.toThrow()
      await expect(searchInvidious(['https://m1.example'], 'Night Drive', 'video', aborted.signal)).rejects.toThrow()
      expect(asked).toHaveLength(2)
    } finally {
      if (any) Object.defineProperty(AbortSignal, 'any', any)
      if (timeout) Object.defineProperty(AbortSignal, 'timeout', timeout)
      if (throwIfAborted) Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', throwIfAborted)
    }
  })

  it('stops mirror failover at abort without starting the next mirror request', async () => {
    const asked: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(new URL(url).origin)
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          })
        })
      }),
    )

    const controller = new AbortController()
    const search = searchInvidious(
      ['https://m1.example', 'https://m2.example'],
      'Northline Night Drive',
      'video',
      controller.signal,
    )
    await Promise.resolve()
    expect(asked).toEqual(['https://m1.example'])
    controller.abort()
    await expect(search).rejects.toThrow()
    expect(asked).toEqual(['https://m1.example'])

    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    await expect(
      searchInvidious(['https://m1.example', 'https://m2.example'], 'query', 'video', alreadyAborted.signal),
    ).rejects.toThrow()
    expect(asked).toEqual(['https://m1.example'])
  })

  it('fails over to the next mirror after a 503 or a non-array HTTP 200 search body', async () => {
    const rawItem = {
      type: 'video',
      videoId: 'vid2',
      title: 'Night Drive',
      author: 'Northline',
      lengthSeconds: 200,
      videoThumbnails: [{ quality: 'maxresdefault', url: '/vi/vid2/maxresdefault.jpg' }],
      liveNow: false,
    }
    const asked: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        const origin = new URL(url).origin
        if (origin === 'https://m1.example') return Promise.resolve(new Response('busy', { status: 503 }))
        if (origin === 'https://m2.example') return Promise.resolve(Response.json({ error: 'not an array' }))
        return Promise.resolve(Response.json([rawItem]))
      }),
    )

    const result = await searchInvidious(
      ['https://m1.example', 'https://m2.example', 'https://m3.example'],
      'Northline Night Drive',
      'video',
    )
    expect(result.mirror).toBe('https://m3.example')
    expect(result.items.map((item) => item.id)).toEqual(['vid2'])
    expect(result.items[0]?.thumbnailUrl).toBe('https://m3.example/vi/vid2/maxresdefault.jpg')
    expect(asked.map((url) => new URL(url).origin)).toEqual([
      'https://m1.example',
      'https://m2.example',
      'https://m3.example',
    ])
  })

  it('rejects when every mirror returns a non-array search body and accepts a valid empty array', async () => {
    const asked: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        const origin = new URL(url).origin
        if (origin === 'https://m1.example') return Promise.resolve(Response.json({ error: 'not an array' }))
        if (origin === 'https://m2.example') return Promise.resolve(Response.json(null))
        return Promise.resolve(Response.json([]))
      }),
    )

    await expect(searchInvidious(['https://m1.example', 'https://m2.example'], 'Night Drive')).rejects.toThrow(
      'Invalid search response',
    )
    expect(asked.map((url) => new URL(url).origin)).toEqual(['https://m1.example', 'https://m2.example'])

    const empty = await searchInvidious(['https://m3.example'], 'Night Drive')
    expect(empty).toEqual({ mirror: 'https://m3.example', items: [] })
  })

  it('normalizes mirror URLs and rejects invalid schemes', () => {
    expect(normalizeMirrorUrl('http://192.168.1.158:3000/')).toBe('http://192.168.1.158:3000')
    expect(normalizeMirrorUrl('https://inv.example.com///')).toBe('https://inv.example.com')
    expect(normalizeMirrorUrl('ftp://invalid')).toBe('')
    expect(normalizeMirrorUrl('   ')).toBe('')
  })

  it('parses YouTube video and playlist URLs and bare IDs', () => {
    expect(parseYouTubeTarget('https://www.youtube.com/watch?v=b9rgwin7NTM')).toEqual({
      kind: 'video',
      id: 'b9rgwin7NTM',
    })
    expect(parseYouTubeTarget('https://youtu.be/b9rgwin7NTM')).toEqual({
      kind: 'video',
      id: 'b9rgwin7NTM',
    })
    expect(parseYouTubeTarget('https://music.youtube.com/watch?v=b9rgwin7NTM&list=PL1234567890')).toEqual({
      kind: 'video',
      id: 'b9rgwin7NTM',
    })
    expect(parseYouTubeTarget('https://www.youtube.com/playlist?list=PL1234567890abcdef')).toEqual({
      kind: 'playlist',
      id: 'PL1234567890abcdef',
    })
    expect(parseYouTubeTarget('b9rgwin7NTM')).toEqual({ kind: 'video', id: 'b9rgwin7NTM' })
    expect(parseYouTubeTarget('lofi hip hop')).toBeNull()
  })

  it('resolves relative thumbnails against the active mirror', () => {
    expect(
      pickThumbnailUrl('http://192.168.1.158:3000/', [
        { quality: 'default', url: '/vi/abc/default.jpg' },
        { quality: 'maxresdefault', url: '/vi/abc/maxresdefault.jpg' },
      ]),
    ).toBe('http://192.168.1.158:3000/vi/abc/maxresdefault.jpg')
  })

  it('sanitizes filenames for exFAT and formats metadata', () => {
    expect(sanitizeFilename('Artist: Title / 2026?')).toBe('Artist Title 2026')
    expect(formatBitrate(143033)).toBe('143 kbps')
    expect(formatDuration(185)).toBe('3:05')
    expect(formatDuration(3665)).toBe('1:01:05')
    expect(youtubeVideoUrl('abc123')).toBe('https://www.youtube.com/watch?v=abc123')
    expect(youtubePlaylistUrl('PL999')).toBe('https://www.youtube.com/playlist?list=PL999')
  })

  it('classifies retryable errors and computes exponential backoff', () => {
    expect(isRetryableYouTubeError('HTTP 429')).toBe(true)
    expect(isRetryableYouTubeError('HTTP 503')).toBe(true)
    expect(isRetryableYouTubeError('Failed to fetch')).toBe(true)
    expect(isRetryableYouTubeError('HTTP 403')).toBe(true)
    expect(isRetryableYouTubeError('No audio-only streams available for this video')).toBe(false)
    expect(isRetryableYouTubeError('No Invidious mirrors configured')).toBe(false)
    expect(isRetryableYouTubeError('HTTP 404')).toBe(false)

    expect(computeBackoffMs(1, 0)).toBe(3000)
    expect(computeBackoffMs(2, 0)).toBe(8000)
    expect(computeBackoffMs(3, 0)).toBe(20000)
    expect(computeBackoffMs(1, 1)).toBeGreaterThan(3000)
  })
})
