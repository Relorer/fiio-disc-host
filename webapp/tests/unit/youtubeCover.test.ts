import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InvidiousSearchItem } from '../../src/lib/invidious'
import {
  coverThumbnailUrls,
  downloadCoverThumbnail,
  findYouTubeCover,
  findYouTubeCoverResult,
  rankCoverVideos,
  type CoverVideoTrack,
} from '../../src/lib/youtubeCover'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

function video(overrides: Partial<InvidiousSearchItem> = {}): InvidiousSearchItem {
  return {
    type: 'video',
    id: 'vid1',
    title: 'Northline - Night Drive (Official Video)',
    author: 'Northline - Topic',
    lengthSeconds: 200,
    videoCount: 0,
    thumbnailUrl: 'https://inv.example/vi/vid1/maxresdefault.jpg',
    youtubeUrl: 'https://www.youtube.com/watch?v=vid1',
    liveNow: false,
    ...overrides,
  }
}

const track = { artist: 'Northline', title: 'Night Drive', lengthSeconds: 200 }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('rankCoverVideos', () => {
  it('ranks the best match even when it is the second result', () => {
    const ranked = rankCoverVideos(
      [video({ id: 'bad', title: 'Northline - Night Drive (Karaoke)', author: 'Karaoke Hits' }), video({ id: 'good' })],
      track,
    )
    expect(ranked.map((candidate) => candidate.id)).toEqual(['good'])
    expect(ranked[0]?.score).toBeCloseTo(100)
  })

  it('removes Topic from the author and service words from the title', () => {
    const ranked = rankCoverVideos(
      [video({ title: 'Northline - Night Drive (Official Audio)', author: 'Northline - Topic' })],
      track,
    )
    expect(ranked).toHaveLength(1)
    expect(ranked[0]?.titleScore).toBeCloseTo(1)
    expect(ranked[0]?.artistScore).toBeCloseTo(1)
  })

  it('matches Cyrillic titles and artists', () => {
    const ranked = rankCoverVideos([video({ title: 'Кино - Группа крови (Official Video)', author: 'Кино - Topic' })], {
      artist: 'Кино',
      title: 'Группа крови',
      lengthSeconds: 200,
    })
    expect(ranked).toHaveLength(1)
    expect(ranked[0]?.titleScore).toBeCloseTo(1)
    expect(ranked[0]?.artistScore).toBeCloseTo(1)
  })

  it('ignores diacritics through NFKD', () => {
    const ranked = rankCoverVideos([video({ title: 'Beyoncé - Deja Vu (Official Video)', author: 'Beyoncé' })], {
      artist: 'Beyoncé',
      title: 'Déjà Vu',
      lengthSeconds: 200,
    })
    expect(ranked).toHaveLength(1)
    expect(ranked[0]?.titleScore).toBeCloseTo(1)
    expect(ranked[0]?.artistScore).toBeCloseTo(1)
  })

  it('scores short one-word titles', () => {
    const ranked = rankCoverVideos([video({ title: 'Artist - Up (Official Video)', author: 'Artist' })], {
      artist: 'Artist',
      title: 'Up',
      lengthSeconds: 200,
    })
    expect(ranked).toHaveLength(1)
    expect(ranked[0]?.titleScore).toBeCloseTo(1)
    expect(ranked[0]?.score).toBeCloseTo(100)
  })

  it('rejects a video by another artist when the track artist is known', () => {
    const ranked = rankCoverVideos([video({ title: 'Night Drive (Official Video)', author: 'Someone Else' })], track)
    expect(ranked).toEqual([])
  })

  it('penalizes a foreign version and accepts it when it is asked for', () => {
    const foreign = rankCoverVideos([video({ title: 'Northline - Night Drive (Remix)', author: 'Northline' })], track)
    expect(foreign).toEqual([])

    const requested = rankCoverVideos([video({ title: 'Northline - Night Drive (Remix)', author: 'Northline' })], {
      ...track,
      title: 'Night Drive (Remix)',
    })
    expect(requested).toHaveLength(1)
    expect(requested[0]?.score).toBeCloseTo(100)
  })

  it('renormalizes weights when artist or duration data is missing', () => {
    const noArtist = rankCoverVideos([video({ title: 'Night Drive (Official Video)', author: 'Anyone' })], {
      title: 'Night Drive',
      lengthSeconds: 200,
    })
    expect(noArtist).toHaveLength(1)
    expect(noArtist[0]?.artistScore).toBeNull()
    expect(noArtist[0]?.score).toBeCloseTo(100)

    const noArtistExtra = rankCoverVideos([video({ title: 'Night Drive Extended Cut', author: 'Anyone' })], {
      title: 'Night Drive',
      lengthSeconds: 200,
    })
    expect(noArtistExtra).toEqual([])

    const unknownVideoDuration = rankCoverVideos(
      [video({ title: 'Northline - Night Drive Extended', author: 'Northline', lengthSeconds: 0 })],
      track,
    )
    expect(unknownVideoDuration).toHaveLength(1)
    expect(unknownVideoDuration[0]?.durationScore).toBeNull()
    expect(unknownVideoDuration[0]?.score).toBeCloseTo(((55 * 0.8 + 30) / 85) * 100)

    const unknownTrackDuration = rankCoverVideos([video({ lengthSeconds: 9999 })], {
      artist: 'Northline',
      title: 'Night Drive',
    })
    expect(unknownTrackDuration).toHaveLength(1)
    expect(unknownTrackDuration[0]?.durationScore).toBeNull()
    expect(unknownTrackDuration[0]?.score).toBeCloseTo(100)
  })

  it('uses a 180000 ms tag duration to exclude a 300 s video and ranks by text when the length is unknown', () => {
    const timed = { artist: 'Northline', title: 'Night Drive', durationMs: 180_000 }
    expect(rankCoverVideos([video({ id: 'long', lengthSeconds: 300 })], timed)).toEqual([])
    const matched = rankCoverVideos([video({ id: 'right', lengthSeconds: 180 })], timed)
    expect(matched).toHaveLength(1)
    expect(matched[0]?.deltaSeconds).toBe(0)
    expect(matched[0]?.score).toBeCloseTo(100)

    const unknown = { artist: 'Northline', title: 'Night Drive', durationMs: null }
    const byText = rankCoverVideos([video({ id: 'long', lengthSeconds: 300 })], unknown)
    expect(byText).toHaveLength(1)
    expect(byText[0]?.durationScore).toBeNull()
    expect(byText[0]?.score).toBeCloseTo(100)
  })

  it('cuts off a duration mismatch over max(30 s, 20%)', () => {
    const track200 = { artist: 'Northline', title: 'Night Drive', lengthSeconds: 200 }
    const atLimit = rankCoverVideos([video({ lengthSeconds: 230 })], track200)
    expect(atLimit).toHaveLength(1)
    expect(atLimit[0]?.deltaSeconds).toBe(30)
    expect(atLimit[0]?.durationScore).toBe(0)

    const tooFar = rankCoverVideos([video({ lengthSeconds: 245 })], track200)
    expect(tooFar).toEqual([])
  })

  it('breaks ties by smaller known delta, then API order', () => {
    const same = rankCoverVideos([video({ id: 'first' }), video({ id: 'second' })], track)
    expect(same.map((candidate) => candidate.id)).toEqual(['first', 'second'])

    const track300 = { artist: 'Northline', title: 'Night Drive', lengthSeconds: 300 }
    const deltas = rankCoverVideos(
      [video({ id: 'far', lengthSeconds: 355 }), video({ id: 'near', lengthSeconds: 345 })],
      track300,
    )
    expect(deltas.map((candidate) => candidate.id)).toEqual(['near', 'far'])
    expect(deltas[0]?.score).toBeCloseTo(deltas[1]?.score ?? 0)
  })

  it('drops non-videos, liveNow, empty ids/titles, duplicates and results past 20', () => {
    const filtered = rankCoverVideos(
      [
        video({ id: 'pl', type: 'playlist' }),
        video({ id: 'live', liveNow: true }),
        video({ id: '' }),
        video({ id: 'empty', title: '   ' }),
        video({ id: 'dup' }),
        video({ id: 'dup' }),
      ],
      track,
    )
    expect(filtered.map((candidate) => candidate.id)).toEqual(['dup'])

    const firstTwenty = [
      ...Array.from({ length: 20 }, (_, index) => video({ id: `filler-${index}`, title: 'Unrelated Song' })),
      video({ id: 'after' }),
    ]
    expect(rankCoverVideos(firstTwenty, track)).toEqual([])
    const atTwentieth = [
      ...Array.from({ length: 19 }, (_, index) => video({ id: `filler-${index}`, title: 'Unrelated Song' })),
      video({ id: 'twentieth' }),
    ]
    expect(rankCoverVideos(atTwentieth, track).map((candidate) => candidate.id)).toEqual(['twentieth'])
  })
})

describe('YouTube cover thumbnails', () => {
  it('tries the thumbnail URL, mirror hqdefault, then ytimg without duplicates', () => {
    expect(
      coverThumbnailUrls({ id: 'abc', thumbnailUrl: '/vi/abc/maxresdefault.jpg' }, [
        'https://inv.example/',
        'https://mirror2.example',
      ]),
    ).toEqual([
      'https://inv.example/vi/abc/maxresdefault.jpg',
      'https://mirror2.example/vi/abc/maxresdefault.jpg',
      'https://inv.example/vi/abc/hqdefault.jpg',
      'https://mirror2.example/vi/abc/hqdefault.jpg',
      'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    ])

    expect(
      coverThumbnailUrls({ id: 'abc', thumbnailUrl: 'https://inv.example/vi/abc/hqdefault.jpg' }, [
        'https://inv.example',
      ]),
    ).toEqual(['https://inv.example/vi/abc/hqdefault.jpg', 'https://i.ytimg.com/vi/abc/hqdefault.jpg'])

    expect(coverThumbnailUrls({ id: 'abc', thumbnailUrl: '//i.ytimg.com/vi/abc/maxres.jpg' }, [])).toEqual([
      'https://i.ytimg.com/vi/abc/maxres.jpg',
      'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    ])
  })

  it('falls back after a failed relative maxres and sets the MIME from bytes', async () => {
    const asked: string[] = []
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()
      asked.push(url)
      if (url.includes('maxresdefault')) return Promise.resolve(new Response(null, { status: 404 }))
      if (url.includes('inv.example')) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'text/html' } }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const blob = await downloadCoverThumbnail(['https://inv.example'], {
      id: 'abc',
      thumbnailUrl: '/vi/abc/maxresdefault.jpg',
    })
    expect(blob?.type).toBe('image/jpeg')
    if (!blob) throw new Error('expected a cover blob')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(JPEG)
    expect(asked).toEqual([
      'https://inv.example/vi/abc/maxresdefault.jpg',
      'https://inv.example/vi/abc/hqdefault.jpg',
      'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    ])
  })

  it('accepts PNG bytes even when the server labels them as another type', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(PNG, { headers: { 'content-type': 'application/octet-stream' } }))),
    )
    const blob = await downloadCoverThumbnail(['https://inv.example'], { id: 'abc', thumbnailUrl: 'https://x/thumb' })
    expect(blob?.type).toBe('image/png')
  })

  it('searches by artist and title, tries at most two passing videos, and skips details', async () => {
    const asked: string[] = []
    const rawItems = ['v1', 'v2', 'v3'].map((id) => ({
      type: 'video',
      videoId: id,
      title: `Northline - Night Drive ${id === 'v1' ? '(Official Video)' : ''}`,
      author: 'Northline',
      lengthSeconds: 200,
      videoThumbnails: [{ quality: 'maxresdefault', url: `/vi/${id}/maxresdefault.jpg` }],
      liveNow: false,
    }))
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()
      asked.push(url)
      if (url.includes('/api/v1/search')) {
        return Promise.resolve(Response.json(rawItems))
      }
      if (url.includes('/vi/v2/maxresdefault.jpg') || url.includes('/vi/v2/hqdefault.jpg')) {
        return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }))
      }
      return Promise.resolve(new Response(null, { status: 404 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const match = await findYouTubeCover(['https://inv.example'], track)
    expect(match?.id).toBe('v2')
    expect(match?.item.author).toBe('Northline')
    expect(match?.blob.type).toBe('image/jpeg')

    const search = new URL(asked[0] ?? '')
    expect(search.pathname).toBe('/api/v1/search')
    expect(search.searchParams.get('q')).toBe('Northline Night Drive')
    expect(search.searchParams.get('type')).toBe('video')
    expect(asked.some((url) => url.includes('/vi/v3/'))).toBe(false)
    expect(asked.some((url) => url.includes('/api/v1/videos/'))).toBe(false)
  })

  it('excludes a 300 s video for a 180 s track in cover search and matches it when the length is unknown', async () => {
    const asked: string[] = []
    const rawItems = [
      {
        type: 'video',
        videoId: 'long',
        title: 'Northline - Night Drive (Official Video)',
        author: 'Northline - Topic',
        lengthSeconds: 300,
        videoThumbnails: [{ quality: 'maxresdefault', url: '/vi/long/maxresdefault.jpg' }],
        liveNow: false,
      },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        if (url.includes('/api/v1/search')) return Promise.resolve(Response.json(rawItems))
        if (url.includes('/vi/long/')) {
          return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }))
        }
        return Promise.resolve(new Response(null, { status: 404 }))
      }),
    )

    const timed = { artist: 'Northline', title: 'Night Drive', durationMs: 180_000 }
    expect(await findYouTubeCover(['https://inv.example'], timed)).toBeNull()
    expect(asked.some((url) => url.includes('/vi/long/'))).toBe(false)

    const match = await findYouTubeCover(['https://inv.example'], { artist: 'Northline', title: 'Night Drive' })
    expect(match?.id).toBe('long')
    expect(match?.blob.type).toBe('image/jpeg')
  })

  it('returns null when both of the first two passing videos have no usable thumbnail', async () => {
    const asked: string[] = []
    const rawItems = ['v1', 'v2', 'v3'].map((id) => ({
      type: 'video',
      videoId: id,
      title: 'Northline - Night Drive',
      author: 'Northline',
      lengthSeconds: 200,
      videoThumbnails: [{ quality: 'maxresdefault', url: `/vi/${id}/maxresdefault.jpg` }],
      liveNow: false,
    }))
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        if (url.includes('/api/v1/search')) return Promise.resolve(Response.json(rawItems))
        return Promise.resolve(new Response('<html>not an image</html>', { status: 200 }))
      }),
    )

    expect(await findYouTubeCover(['https://inv.example'], track)).toBeNull()
    expect(asked.some((url) => url.includes('/vi/v1/'))).toBe(true)
    expect(asked.some((url) => url.includes('/vi/v2/'))).toBe(true)
    expect(asked.some((url) => url.includes('/vi/v3/'))).toBe(false)
  })
})

describe('findYouTubeCoverResult reasons', () => {
  it('reports a found match with the chosen item and blob', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url.includes('/api/v1/search')) {
          return Promise.resolve(
            Response.json([rawSearchVideo('vid1', 'Northline - Night Drive (Official Video)', 'Northline')]),
          )
        }
        return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }))
      }),
    )

    const result = await findYouTubeCoverResult(['https://inv.example'], track)
    expect(result.status).toBe('found')
    if (result.status !== 'found') throw new Error('expected a found result')
    expect(result.match.id).toBe('vid1')
    expect(result.match.blob.type).toBe('image/jpeg')
  })

  it('reports no usable mirrors without making a request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(await findYouTubeCoverResult([], track)).toEqual({ status: 'not-found', reason: 'no-mirrors' })
    expect(await findYouTubeCoverResult(['ftp://invalid'], track)).toEqual({
      status: 'not-found',
      reason: 'no-mirrors',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a search failure when every mirror is down or returns invalid JSON', async () => {
    const asked: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        asked.push(url)
        if (new URL(url).origin === 'https://m1.example') {
          return Promise.resolve(new Response('busy', { status: 503 }))
        }
        return Promise.resolve(Response.json({ error: 'not an array' }))
      }),
    )

    const result = await findYouTubeCoverResult(['https://m1.example', 'https://m2.example'], track)
    expect(result).toEqual({ status: 'not-found', reason: 'search-failed' })
    expect(asked.map((url) => new URL(url).origin)).toEqual(['https://m1.example', 'https://m2.example'])
    expect(await findYouTubeCover(['https://m1.example', 'https://m2.example'], track)).toBeNull()
  })

  it('distinguishes a valid empty search, no matching candidate and failed thumbnails', async () => {
    let response: () => Promise<Response> = () => Promise.resolve(Response.json([]))
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url.includes('/api/v1/search')) return response()
        return Promise.resolve(new Response('<html>not an image</html>', { status: 200 }))
      }),
    )

    expect(await findYouTubeCoverResult(['https://inv.example'], track)).toEqual({
      status: 'not-found',
      reason: 'no-results',
    })

    response = () =>
      Promise.resolve(Response.json([rawSearchVideo('other', 'Someone Else - Night Drive', 'Someone Else')]))
    expect(await findYouTubeCoverResult(['https://inv.example'], track)).toEqual({
      status: 'not-found',
      reason: 'no-match',
    })

    response = () =>
      Promise.resolve(Response.json([rawSearchVideo('vid1', 'Northline - Night Drive (Official Video)', 'Northline')]))
    expect(await findYouTubeCoverResult(['https://inv.example'], track)).toEqual({
      status: 'not-found',
      reason: 'thumbnails-failed',
    })
  })

  it('reports cancellation separately, both before and during a request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const preAborted = new AbortController()
    preAborted.abort()
    expect(await findYouTubeCoverResult(['https://inv.example'], track, preAborted.signal)).toEqual({
      status: 'cancelled',
    })
    expect(fetchMock).not.toHaveBeenCalled()

    const controller = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn((_: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          }),
        ),
      ),
    )
    const pending = findYouTubeCoverResult(['https://inv.example'], track, controller.signal)
    await Promise.resolve()
    controller.abort()
    expect(await pending).toEqual({ status: 'cancelled' })
  })

  it('keeps the old wrapper rethrowing cancellation and returning null for misses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json([]))),
    )
    expect(await findYouTubeCover(['https://inv.example'], track)).toBeNull()

    const aborted = new AbortController()
    aborted.abort()
    await expect(findYouTubeCover(['https://inv.example'], track, aborted.signal)).rejects.toThrow()
  })

  it('reports cancellation when aborted during a hung thumbnail download', async () => {
    const controller = new AbortController()
    let thumbStarted!: () => void
    const started = new Promise<void>((resolve) => {
      thumbStarted = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url.includes('/api/v1/search')) {
          return Promise.resolve(
            Response.json([rawSearchVideo('vid1', 'Northline - Night Drive (Official Video)', 'Northline')]),
          )
        }
        thumbStarted()
        return new Promise<Response>((_, reject) => {
          const fail = () => reject(new DOMException('Aborted', 'AbortError'))
          if (init?.signal?.aborted) fail()
          else init?.signal?.addEventListener('abort', fail, { once: true })
        })
      }),
    )

    const pending = findYouTubeCoverResult(['https://inv.example'], track, controller.signal)
    await started
    controller.abort()
    expect(await pending).toEqual({ status: 'cancelled' })
  })

  it('reports cancellation when aborted right after a successful search', async () => {
    const controller = new AbortController()
    const data = [rawSearchVideo('vid1', 'Northline - Night Drive (Official Video)', 'Northline')]
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url.includes('/api/v1/search')) {
        // Resolve the JSON body, then abort before the search await resumes.
        const body = {
          then(onFulfilled: (value: unknown) => void) {
            onFulfilled(data)
            controller.abort()
          },
        }
        return Promise.resolve({ ok: true, status: 200, json: () => body } as unknown as Response)
      }
      return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }))
    })
    vi.stubGlobal('fetch', fetchMock)

    expect(await findYouTubeCoverResult(['https://inv.example'], track, controller.signal)).toEqual({
      status: 'cancelled',
    })
    expect(
      fetchMock.mock.calls.some(([input]) => {
        const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input
        return /\/vi\//.test(url)
      }),
    ).toBe(false)
  })

  it('reports cancellation when aborted after the thumbnail download resolves', async () => {
    const controller = new AbortController()
    const real = new Blob([JPEG], { type: 'image/jpeg' })
    const fakeBlob = {
      size: real.size,
      slice: (start?: number, end?: number, type?: string) => {
        if (start === 0 && end === 8) {
          return {
            arrayBuffer: () => {
              const head = real.slice(0, 8).arrayBuffer()
              void head.then(() => {
                queueMicrotask(() => controller.abort())
              })
              return head
            },
          }
        }
        return real.slice(start, end, type)
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url.includes('/api/v1/search')) {
          return Promise.resolve(
            Response.json([rawSearchVideo('vid1', 'Northline - Night Drive (Official Video)', 'Northline')]),
          )
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: () => Promise.resolve(fakeBlob),
        } as unknown as Response)
      }),
    )

    expect(await findYouTubeCoverResult(['https://inv.example'], track, controller.signal)).toEqual({
      status: 'cancelled',
    })
  })

  it('preserves the abort reason in the wrapper for error, string and empty reasons', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const reason = new Error('stopped')
    const errorAbort = new AbortController()
    errorAbort.abort(reason)
    await expect(findYouTubeCover(['https://inv.example'], track, errorAbort.signal)).rejects.toBe(reason)

    const stringAbort = new AbortController()
    stringAbort.abort('stopped')
    await expect(findYouTubeCover(['https://inv.example'], track, stringAbort.signal)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'stopped',
    })

    const emptyAbort = new AbortController()
    emptyAbort.abort('')
    await expect(findYouTubeCover(['https://inv.example'], track, emptyAbort.signal)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Aborted',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

function rawSearchVideo(id: string, title: string, author = 'Кино', lengthSeconds = 200): Record<string, unknown> {
  return {
    type: 'video',
    videoId: id,
    title,
    author,
    lengthSeconds,
    videoThumbnails: [{ quality: 'maxresdefault', url: `/vi/${id}/maxresdefault.jpg` }],
    liveNow: false,
  }
}

async function searchQueryAndWinner(
  trackTags: CoverVideoTrack,
  items: Record<string, unknown>[],
): Promise<{ q: string | null; winner: string | null }> {
  const asked: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()
      asked.push(url)
      if (url.includes('/api/v1/search')) return Promise.resolve(Response.json(items))
      if (url.includes('.jpg')) {
        return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }))
      }
      return Promise.resolve(new Response(null, { status: 404 }))
    }),
  )
  const match = await findYouTubeCover(['https://inv.example'], trackTags)
  const searchUrl = asked.find((url) => url.includes('/api/v1/search'))
  return {
    q: searchUrl ? new URL(searchUrl).searchParams.get('q') : null,
    winner: match?.id ?? null,
  }
}

const ruTrack: CoverVideoTrack = { artist: 'Кино', title: 'Группа крови', lengthSeconds: 200 }
const targetCandidate = rawSearchVideo('target', 'Кино — Группа крови (Официальный клип)', 'Кино - Topic')

function trackTagVariants(suffix: string): { label: string; title: string; artist?: string }[] {
  const variants: { label: string; title: string; artist?: string }[] = [
    { label: 'parens suffix', title: `Группа крови (${suffix})` },
    { label: 'edge suffix', title: `Группа крови ${suffix}` },
    { label: 'separator suffix', title: `Группа крови — ${suffix}` },
    { label: 'separator prefix', title: `${suffix} — Группа крови` },
    { label: 'parens prefix', title: `(${suffix}) Группа крови` },
  ]
  if (!/^(?:feat|ft)\./.test(suffix)) {
    variants.push({ label: 'edge prefix', title: `${suffix} Группа крови` })
  }
  return variants
}

function candidateTitleVariants(suffix: string): { label: string; title: string }[] {
  const variants: { label: string; title: string }[] = [
    { label: 'parens suffix', title: `Кино — Группа крови (${suffix})` },
    { label: 'edge suffix', title: `Кино — Группа крови ${suffix}` },
    { label: 'separator suffix', title: `Кино — Группа крови — ${suffix}` },
    { label: 'separator prefix', title: `${suffix} — Кино — Группа крови` },
    { label: 'parens prefix', title: `(${suffix}) Кино — Группа крови` },
  ]
  if (!/^(?:feat|ft)\./.test(suffix)) {
    variants.push({ label: 'edge prefix', title: `${suffix} Кино — Группа крови` })
    variants.push({ label: 'priority prefix', title: `${suffix} Кино — Группа крови`.toUpperCase() })
  }
  return variants
}

const SERVICE_SUFFIXES = [
  'Официальный клип',
  'Официальное видео',
  'Официальный видеоклип',
  'Official Video',
  'Official Clip',
  'Премьера клипа 2020',
  'Премьера видео 2020',
  'Премьера',
  'Lyrics',
  'Remastered 2011',
  '2011 Remastered',
  '2011 Remaster',
  'Radio Edit',
  'Album Version',
  'feat. Гость',
  'ft. Гость',
]

describe('tag cleaning and cover search query', () => {
  it.each(SERVICE_SUFFIXES.flatMap((suffix) => trackTagVariants(suffix).map((variant) => ({ suffix, ...variant }))))(
    'cleans track tag suffix "$suffix" ($label) and builds q',
    async ({ title, artist }) => {
      const result = await searchQueryAndWinner({ ...ruTrack, artist: artist ?? ruTrack.artist, title }, [
        targetCandidate,
      ])
      expect(result.q).toBe('Кино Группа крови')
      expect(result.winner).toBe('target')
    },
  )

  it('cleans feat. from the artist tag without changing the original tags', async () => {
    const tags = { ...ruTrack, artist: 'Кино feat. Гость' }
    const result = await searchQueryAndWinner(tags, [targetCandidate])
    expect(result.q).toBe('Кино Группа крови')
    expect(result.winner).toBe('target')
    expect(tags.artist).toBe('Кино feat. Гость')
  })

  it.each(
    SERVICE_SUFFIXES.flatMap((suffix) => candidateTitleVariants(suffix).map((variant) => ({ suffix, ...variant }))),
  )('accepts candidate title with suffix "$suffix" ($label)', async ({ title }) => {
    const result = await searchQueryAndWinner(ruTrack, [rawSearchVideo('target', title)])
    expect(result.q).toBe('Кино Группа крови')
    expect(result.winner).toBe('target')
  })

  it.each([
    {
      label: 'official clip + remastered tag, premiere + lyrics candidate',
      trackTitle: 'Официальный клип Группа крови (Remastered 2011)',
      candidateTitle: 'Кино — Группа крови (Премьера клипа 2020) (Lyrics)',
      artist: 'Кино',
    },
    {
      label: 'radio edit + feat tag, album version/remastered/feat candidate',
      trackTitle: 'Группа крови — Radio Edit (feat. Гость)',
      candidateTitle: 'Album Version — Кино — Группа крови (2011 Remastered) (feat. Гость)',
      artist: 'Кино',
    },
    {
      label: 'premiere video + official clip tag, long separator candidate',
      trackTitle: '2020 Премьера видео — Группа крови (Официальный клип)',
      candidateTitle: 'Кино — Группа крови — Премьера клипа 2020 — Official Video',
      artist: 'Кино',
    },
    {
      label: 'artist feat + official video tag, feat + official clip candidate',
      trackTitle: 'Группа крови (Official Video)',
      candidateTitle: 'Кино — Группа крови (Официальный клип) (feat. Гость)',
      artist: 'Кино feat. Гость',
    },
  ])('cleans combinations: $label', async ({ trackTitle, candidateTitle, artist }) => {
    const result = await searchQueryAndWinner({ ...ruTrack, artist, title: trackTitle }, [
      rawSearchVideo('target', candidateTitle, 'Кино - Topic'),
    ])
    expect(result.q).toBe('Кино Группа крови')
    expect(result.winner).toBe('target')
  })

  it('handles the full title "Кино — Группа крови (Официальный клип)" in tags without duplicating the artist', async () => {
    const result = await searchQueryAndWinner(
      { artist: 'Кино', title: 'Кино — Группа крови (Официальный клип)', lengthSeconds: 200 },
      [rawSearchVideo('target', 'Кино — Группа крови')],
    )
    expect(result.q).toBe('Кино Группа крови')
    expect(result.winner).toBe('target')
  })

  it('uses Unicode boundaries and NFC/NFKD normalization for Cyrillic service words', async () => {
    const decomposed = 'Кино — Мой друг (Официальный клип)'.normalize('NFD')
    const result = await searchQueryAndWinner(
      { artist: 'Кино', title: 'Мой друг (Официальный клип)'.normalize('NFD'), lengthSeconds: 200 },
      [rawSearchVideo('target', decomposed)],
    )
    expect(result.q).toBe('Кино Мой друг')
    expect(result.winner).toBe('target')

    const ranked = rankCoverVideos([video({ title: decomposed.normalize('NFD'), author: 'Кино - Topic' })], {
      artist: 'Кино',
      title: 'Мой друг'.normalize('NFD'),
      lengthSeconds: 200,
    })
    expect(ranked).toHaveLength(1)
    expect(ranked[0]?.titleScore).toBeCloseTo(1)
  })
})

describe('standalone titles, arbitrary blocks and composite version blocks', () => {
  it.each(['Премьера', 'Видео', 'Lyrics'])('keeps standalone title %s in tags and results', async (title) => {
    const result = await searchQueryAndWinner({ ...ruTrack, title }, [rawSearchVideo('target', `Кино — ${title}`)])
    expect(result.q).toBe(`Кино ${title}`)
    expect(result.winner).toBe('target')
  })

  it('preserves arbitrary parenthesis content instead of deleting every block', () => {
    const withExtended = rankCoverVideos(
      [video({ title: 'Кино — Группа крови (Extended Cut)', author: 'Кино - Topic' })],
      { ...ruTrack, title: 'Группа крови (Extended Cut)' },
    )
    expect(withExtended).toHaveLength(1)
    expect(withExtended[0]?.titleScore).toBeCloseTo(1)

    expect(
      rankCoverVideos([video({ title: 'Кино — Группа крови (Extended Cut)', author: 'Кино - Topic' })], ruTrack),
    ).toEqual([])
  })

  it('keeps version markers inside composite blocks instead of stripping the whole block', () => {
    const requested = rankCoverVideos(
      [video({ title: 'Кино — Группа крови (Official Video | Remix)', author: 'Кино - Topic' })],
      { ...ruTrack, title: 'Группа крови (Remix)' },
    )
    expect(requested).toHaveLength(1)
    expect(requested[0]?.titleScore).toBeCloseTo(1)
    expect(requested[0]?.score).toBeCloseTo(100)

    expect(
      rankCoverVideos(
        [video({ title: 'Кино — Группа крови (Official Video | Remix)', author: 'Кино - Topic' })],
        ruTrack,
      ),
    ).toEqual([])
  })
})

describe('versions, guests and ranking against false candidates', () => {
  it.each(['Кавер', 'Ремикс', 'Караоке', 'Лайв', 'Концертная версия'])(
    'detects Russian version marker %s and rejects it unless requested',
    (marker) => {
      const candidate = video({ title: `Кино — Группа крови (${marker})`, author: 'Кино - Topic' })
      expect(rankCoverVideos([candidate], ruTrack)).toEqual([])

      const requested = rankCoverVideos([candidate], { ...ruTrack, title: `Группа крови (${marker})` })
      expect(requested).toHaveLength(1)
      expect(requested[0]?.score).toBeCloseTo(100)
    },
  )

  it('does not count a guest as the main artist and rejects conflicting guests', () => {
    const withGuest = { artist: 'Кино feat. Гость', title: 'Группа крови', lengthSeconds: 200 }
    const matching = rankCoverVideos(
      [video({ title: 'Кино — Группа крови (feat. Гость)', author: 'Кино - Topic' })],
      withGuest,
    )
    expect(matching).toHaveLength(1)
    expect(matching[0]?.score).toBeCloseTo(100)

    expect(rankCoverVideos([video({ title: 'Гость — Группа крови', author: 'Гость' })], withGuest)).toEqual([])

    expect(
      rankCoverVideos([video({ title: 'Кино — Группа крови (feat. Другой)', author: 'Кино' })], withGuest),
    ).toEqual([])
  })

  it('puts the correct candidate above foreign artist, cover, concert, remix and wrong duration', () => {
    const falseCandidates = [
      video({ id: 'foreign', title: 'Другой — Группа крови (Официальный клип)', author: 'Другой' }),
      video({ id: 'cover', title: 'Кино — Группа крови (Кавер)', author: 'Кино' }),
      video({ id: 'concert', title: 'Кино — Группа крови (Концертная версия)', author: 'Кино' }),
      video({ id: 'remix', title: 'Кино — Группа крови (Remix)', author: 'Кино' }),
      video({ id: 'duration', title: 'Кино — Группа крови (Официальный клип)', author: 'Кино', lengthSeconds: 300 }),
    ]
    for (const bad of falseCandidates) {
      expect(rankCoverVideos([bad], ruTrack)).toEqual([])
    }
    const ranked = rankCoverVideos(
      [
        ...falseCandidates,
        video({ id: 'good', title: 'Кино — Группа крови (Официальный клип)', author: 'Кино - Topic' }),
      ],
      ruTrack,
    )
    expect(ranked[0]?.id).toBe('good')
    expect(ranked.map((candidate) => candidate.id)).toEqual(['good'])
  })
})
