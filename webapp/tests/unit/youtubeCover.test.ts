import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InvidiousSearchItem } from '../../src/lib/invidious'
import {
  coverThumbnailUrls,
  downloadCoverThumbnail,
  findYouTubeCover,
  rankCoverVideos,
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
