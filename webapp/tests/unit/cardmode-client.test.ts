/**
 * The page-local card transport: one card (manifest + /files) answering the
 * gateway API over plain HTTP, without a Service Worker. Checks the full path
 * from /api/health through the library scan to audio Range streaming and media
 * metadata, and that non-gateway requests still go to the Host.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  cardAudioUrl,
  cardCoverUrl,
  cardFetch,
  ensureScan,
  forgetCardCover,
  getCardScanState,
  onCardIndexApplied,
  onCardScanState,
  refreshCardIndex,
  resolveCardCover,
  restoreCardCover,
} from '../../src/cardmode/client'
import { clearCoverRemoved, markCoverRemoved } from '../../src/lib/mediaLookup'
import type { DataResult } from '../../src/gateway/http'
import { audioUrl, coverUrl } from '../../src/gateway/media'
import { gatewayFetch, installCardTransport } from '../../src/gateway/address'

interface MediaInfoAnswer {
  path: string
  format: string
  bytes: number
  durationMs: number
  cover: string
  lyrics: string
}

const TRACK = '/Music/Track 01.wav'
/** The client encodes path components, keeping the leading slash (mediaPath). */
const ENCODED = '/Music/Track%2001.wav'

/** A 44-byte PCM WAV header: 1 channel, 8000 Hz, 16-bit, 1000 samples. */
function wavBytes(): Uint8Array {
  const bytes = new Uint8Array(2044)
  bytes.set(new TextEncoder().encode('RIFF'), 0)
  bytes.set([0xfc, 0x07, 0x00, 0x00], 4) // 2044 - 8
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8)
  bytes.set([16, 0, 0, 0, 1, 0, 1, 0, 0x40, 0x1f, 0, 0, 0x80, 0x3e, 0, 0, 2, 0, 16, 0], 16)
  bytes.set(new TextEncoder().encode('data'), 36)
  bytes.set([0x00, 0x08, 0x00, 0x00], 40) // 2048 bytes of samples
  return bytes
}

const FILES: Record<string, Uint8Array> = {
  [`/files${TRACK.split('/').map(encodeURIComponent).join('/')}`]: wavBytes(),
  '/files/Music/folder.jpg': new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  '/files/Music/Track%2001.lrc': new TextEncoder().encode('[00:01.00]Hello\n'),
}

interface StubEntry {
  name: string
  path: string
  is_dir: number
  size: number
  mtime: number
}

const BASE_ENTRIES: StubEntry[] = [
  { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
  { name: 'Track 01.wav', path: TRACK, is_dir: 0, size: 2044, mtime: 200 },
  { name: 'folder.jpg', path: '/Music/folder.jpg', is_dir: 0, size: 4, mtime: 200 },
  { name: 'Track 01.lrc', path: '/Music/Track 01.lrc', is_dir: 0, size: 17, mtime: 200 },
]

function entry(path: string, size: number, mtime = 200): StubEntry {
  return { name: path.slice(path.lastIndexOf('/') + 1), path, is_dir: 0, size, mtime }
}

function be32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

function syncsafe(value: number): number[] {
  return [(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]
}

/** A minimal ID3v2.3 MP3 head with an APIC JPEG cover. */
function mp3WithCover(jpeg: Uint8Array, title = 'Covered'): Uint8Array {
  const text = new TextEncoder()
  const titleBody = [3, ...text.encode(title), 0]
  const titleFrame = [...text.encode('TIT2'), ...be32(titleBody.length), 0, 0, ...titleBody]
  const apicBody = [0, ...text.encode('image/jpeg'), 0, 3, 0, ...jpeg]
  const apicFrame = [...text.encode('APIC'), ...be32(apicBody.length), 0, 0, ...apicBody]
  const payload = [...titleFrame, ...apicFrame]
  return Uint8Array.from([...text.encode('ID3'), 3, 0, 0, ...syncsafe(payload.length), ...payload])
}

function pluckEntries(entries: readonly StubEntry[], folder: string): StubEntry[] {
  return entries.filter((item) => {
    if (item.is_dir) return false
    const parent = item.path.slice(0, item.path.lastIndexOf('/')) || '/'
    return parent === folder
  })
}

describe('card-mode client transport', () => {
  const realFetch = globalThis.fetch
  let rangeFail = new Set<string>()

  function stubCard(
    options: {
      entries?: StubEntry[]
      listed?: StubEntry[]
      files?: Record<string, Uint8Array>
    } = {},
  ): void {
    rangeFail = new Set<string>()
    const entries = options.entries ?? BASE_ENTRIES
    const files = { ...FILES, ...(options.files ?? {}) }
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      const parsed = new URL(url, 'http://card.local')
      const path = parsed.pathname
      if (path === '/api/manifest') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              root: '/',
              truncated: false,
              entries,
            }),
            { status: 200 },
          ),
        )
      }
      if (parsed.searchParams.get('list') === '1') {
        const folder = decodeURIComponent(path.replace(/^\/files/, '').replace(/\/$/, '')) || '/'
        const listed = options.listed ?? entries
        return Promise.resolve(
          Response.json({ entries: pluckEntries(listed, folder) }, { headers: { ETag: '"list"' } }),
        )
      }
      const file = files[path]
      if (!file) return Promise.resolve(new Response('Not Found', { status: 404 }))
      const range = new Headers(init.headers).get('Range')
      if (range) {
        if (rangeFail.has(path)) return Promise.resolve(new Response('Range failed', { status: 500 }))
        const match = /^bytes=(\d+)-(\d*)$/.exec(range)
        if (!match) return Promise.resolve(new Response('Bad Range', { status: 400 }))
        const start = Number(match[1])
        const end = match[2] ? Math.min(Number(match[2]), file.length - 1) : file.length - 1
        return Promise.resolve(
          new Response(new Uint8Array(file.slice(start, end + 1)), {
            status: 206,
            headers: { 'Content-Range': `bytes ${start}-${end}/${file.length}` },
          }),
        )
      }
      return Promise.resolve(new Response(new Uint8Array(file), { status: 200 }))
    }
  }

  afterEach(() => {
    globalThis.fetch = realFetch
    installCardTransport(null)
    clearCoverRemoved(TRACK)
    clearCoverRemoved('/Music/Track 02.wav')
  })

  it('answers health and discovers the library from /api/manifest', async () => {
    stubCard()
    const health = await cardFetch('/api/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ api: 1, media: true, mediaServer: true, controlActive: false })

    // A cold scan is awaited inside the transport, so the first read already
    // answers with the discovered library (no 503 retry round trip).
    expect((await cardFetch('/api/data/library_summary')).status).toBe(200)
    const summary = (await (await cardFetch('/api/data/library_summary')).json()) as DataResult
    expect(summary.rows).toEqual([[1, 0, 0, 0, 200, 1]])

    const tracks = (await (await cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as DataResult
    expect(tracks.columns[1]).toBe('PATH')
    expect(tracks.rows).toHaveLength(1)
    expect(tracks.rows[0]?.[1]).toBe(TRACK)
    expect(tracks.rows[0]?.[3]).toBe('Track 01')
    expect(tracks.rows[0]?.[10]).toBe(128) // 2048 bytes / (8000 Hz * 2)
    expect(tracks.rows[0]?.[11]).toBe(8000)
  })

  it('streams audio ranges and serves media info, sidecar cover and lyrics', async () => {
    stubCard()
    await ensureScan()

    const audio = await cardFetch(`/api/media/audio${ENCODED}`, { headers: { Range: 'bytes=0-15' } })
    expect(audio.status).toBe(206)
    expect(audio.headers.get('Content-Range')).toBe('bytes 0-15/2044')
    expect(new Uint8Array(await audio.arrayBuffer())).toEqual(wavBytes().slice(0, 16))

    const info = (await (await cardFetch(`/api/media/info${ENCODED}`)).json()) as MediaInfoAnswer
    expect(info).toMatchObject({
      path: TRACK,
      format: 'wav',
      bytes: 2044,
      durationMs: 128,
      cover: 'folder',
      lyrics: 'sidecar',
    })

    const cover = await cardFetch(`/api/media/cover${ENCODED}`)
    expect(cover.status).toBe(200)
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(FILES['/files/Music/folder.jpg'])

    const lyrics = await cardFetch(`/api/media/lyrics${ENCODED}`)
    expect(lyrics.status).toBe(200)
    expect(lyrics.headers.get('X-Lyrics-Source')).toBe('sidecar')
    expect(await lyrics.text()).toBe('[00:01.00]Hello\n')
    expect((await cardFetch('/api/media/current-lyrics')).status).toBe(204)
  })

  it('passes the player-owned Books API reads and edits through to the Host', async () => {
    const calls: { path: string; method: string; body: string | null }[] = []
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      const path = new URL(url, 'http://card.local').pathname
      calls.push({ path, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : null })
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    }
    expect((await cardFetch('/api/books?refresh=1')).status).toBe(200)
    expect((await cardFetch('/api/books/book/bk-1', { method: 'PUT', body: '{"title":"x"}' })).status).toBe(200)
    expect((await cardFetch('/api/books/book/bk-1/attach', { method: 'POST', body: '{"fileId":"bf-1"}' })).status).toBe(
      200,
    )
    expect(calls).toEqual([
      { path: '/api/books', method: 'GET', body: null },
      { path: '/api/books/book/bk-1', method: 'PUT', body: '{"title":"x"}' },
      { path: '/api/books/book/bk-1/attach', method: 'POST', body: '{"fileId":"bf-1"}' },
    ])
  })

  it('passes only the exact playback ping path to the Host with headers and signal intact', async () => {
    stubCard()
    const calls: { url: string; init: RequestInit }[] = []
    const localFetch = globalThis.fetch
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      const path = new URL(url, 'http://card.local').pathname
      if (path === '/api/playback/ping') {
        calls.push({ url, init })
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      return localFetch(input, init)
    }
    const controller = new AbortController()
    const headers = { 'X-Test': 'keep' }
    const response = await cardFetch('/api/playback/ping', {
      method: 'POST',
      headers,
      signal: controller.signal,
    })
    expect(response.status).toBe(204)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/playback/ping')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.headers).toBe(headers)
    expect(calls[0]?.init.signal).toBe(controller.signal)

    // Neighbouring paths stay local: they are not proxied to the Host.
    for (const path of ['/api/playback/ping/extra', '/api/playback/pingx', '/api/playback']) {
      expect((await cardFetch(path, { method: 'POST' })).status).toBe(404)
    }
    expect(calls).toHaveLength(1)
  })

  it('refuses unknown API routes but passes the Host files through', async () => {
    stubCard()
    expect((await cardFetch('/api/unknown')).status).toBe(404)
    expect((await cardFetch('/api/data/nonexistent?limit=1&offset=0')).status).toBe(404)
    expect((await cardFetch('/files/Music/folder.jpg')).status).toBe(200)
  })

  it('wires into gatewayFetch and points audio and cover URLs at /files', async () => {
    stubCard()
    installCardTransport({ fetch: cardFetch, audioUrl: cardAudioUrl, coverUrl: cardCoverUrl })
    expect((await gatewayFetch('/api/health')).status).toBe(200)
    expect(audioUrl(TRACK)).toBe('/files/Music/Track%2001.wav')
    await ensureScan()
    await cardFetch(`/api/media/cover${ENCODED}`)
    expect(coverUrl(TRACK)).toMatch(/^(blob:|\/files\/Music\/folder\.jpg)/)
  })

  it('prefers an embedded cover over an existing sidecar', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9])
    const mp3 = mp3WithCover(jpeg)
    const path = '/Music/Embedded.mp3'
    stubCard({
      entries: [
        { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
        entry(path, mp3.length),
        entry('/Music/folder.jpg', 4),
      ],
      files: { [`/files${path}`]: mp3 },
    })
    await ensureScan(true)
    const resolved = await resolveCardCover(path)
    expect(resolved.source).toBe('embedded')
    if (resolved.source === 'embedded') {
      expect(new Uint8Array(await resolved.blob.arrayBuffer())).toEqual(jpeg)
    }
    const cover = await cardFetch(`/api/media/cover${path}`)
    expect(cover.status).toBe(200)
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(jpeg)
  })

  it('resolves sidecar extensions in order, not only jpg folder covers', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const webp = new Uint8Array([1, 2, 3, 4])
    stubCard({
      entries: [
        { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
        entry(TRACK, 2044),
        entry('/Music/folder.png', png.length),
        entry('/Music/Track 01.webp', webp.length),
      ],
      files: {
        '/files/Music/folder.png': png,
        '/files/Music/Track%2001.webp': webp,
      },
    })
    await ensureScan(true)
    expect(await resolveCardCover(TRACK)).toEqual({
      source: 'sidecar',
      path: '/Music/folder.png',
      shared: true,
    })
    const cover = await cardFetch(`/api/media/cover${ENCODED}`)
    expect(cover.status).toBe(200)
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(png)
  })

  it('marks folder and same-stem sidecars shared, and keeps a solo stem cover private', async () => {
    const entries = [
      { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
      entry('/Music/Same/Song.ogg', 32),
      entry('/Music/Same/Song.opus', 32),
      entry('/Music/Same/Song.jpg', 4),
      entry('/Music/Solo/Song.ogg', 32),
      entry('/Music/Solo/Song.jpg', 4),
      entry('/Music/Cover/cover.mp3', 32),
      entry('/Music/Cover/cover.jpg', 4),
    ]
    const files: Record<string, Uint8Array> = {}
    for (const item of entries) {
      if (item.is_dir) continue
      files[`/files${item.path.split('/').map(encodeURIComponent).join('/')}`] = new Uint8Array(item.size)
    }
    stubCard({ entries, files })
    await ensureScan(true)
    expect(await resolveCardCover('/Music/Same/Song.ogg')).toEqual({
      source: 'sidecar',
      path: '/Music/Same/Song.jpg',
      shared: true,
    })
    expect(await resolveCardCover('/Music/Solo/Song.ogg')).toEqual({
      source: 'sidecar',
      path: '/Music/Solo/Song.jpg',
      shared: false,
    })
    expect(await resolveCardCover('/Music/Cover/cover.mp3')).toEqual({
      source: 'sidecar',
      path: '/Music/Cover/cover.jpg',
      shared: true,
    })
    const sharedCover = await cardFetch('/api/media/cover/Music/Same/Song.ogg')
    expect(sharedCover.status).toBe(200)
    expect(sharedCover.headers.get('X-Cover-Scope')).toBeNull()
    const soloCover = await cardFetch('/api/media/cover/Music/Solo/Song.ogg')
    expect(soloCover.status).toBe(200)
    expect(soloCover.headers.get('X-Cover-Scope')).toBe('track')
  })

  it('restoreCardCover reports embedded art as album-scope and a solo stem sidecar as track-only', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9])
    const mp3 = mp3WithCover(jpeg)
    const sidecar = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7, 0xff, 0xd9])
    const embedded = '/Music/Embedded.mp3'
    const solo = '/Music/Solo/Song.ogg'
    stubCard({
      entries: [
        { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
        entry(embedded, mp3.length),
        { name: 'Solo', path: '/Music/Solo', is_dir: 1, size: 0, mtime: 100 },
        entry(solo, 32),
        entry('/Music/Solo/Song.jpg', sidecar.length),
      ],
      files: {
        [`/files${embedded}`]: mp3,
        [`/files${solo}`]: new Uint8Array(32),
        '/files/Music/Solo/Song.jpg': sidecar,
      },
    })
    await ensureScan(true)

    const fromEmbedded = await restoreCardCover(embedded)
    if (!fromEmbedded) throw new Error('expected embedded art')
    expect(fromEmbedded.trackOnly).toBe(false)
    expect(new Uint8Array(await fromEmbedded.blob.arrayBuffer())).toEqual(jpeg)

    const fromSolo = await restoreCardCover(solo)
    if (!fromSolo) throw new Error('expected solo sidecar art')
    expect(fromSolo.trackOnly).toBe(true)
    expect(new Uint8Array(await fromSolo.blob.arrayBuffer())).toEqual(sidecar)
  })

  it('reads a fresh folder listing for mutations and stays unknown when it fails', async () => {
    const path = '/Music/Fresh.ogg'
    const bytes = new Uint8Array(32)
    stubCard({
      entries: [{ name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 }, entry(path, bytes.length)],
      listed: [
        { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
        entry(path, bytes.length),
        entry('/Music/Cover.JPG', 4),
      ],
      files: { [`/files${path}`]: bytes },
    })
    await ensureScan(true)
    expect(await resolveCardCover(path)).toEqual({ source: 'absent' })
    expect(await resolveCardCover(path, { fresh: true })).toEqual({
      source: 'sidecar',
      path: '/Music/Cover.JPG',
      shared: true,
    })
    expect(
      await resolveCardCover(path, {
        fresh: true,
        readFolder: () => Promise.reject(new Error('500')),
      }),
    ).toEqual({ source: 'unknown' })
  })

  it('keeps an unreadable sidecar present so a write is still blocked', async () => {
    const path = '/Music/Blocked.ogg'
    const bytes = new Uint8Array(32)
    stubCard({
      entries: [
        { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
        entry(path, bytes.length),
        entry('/Music/Blocked.jpg', 4),
      ],
      files: { [`/files${path}`]: bytes },
    })
    await ensureScan(true)
    expect(await resolveCardCover(path)).toEqual({
      source: 'sidecar',
      path: '/Music/Blocked.jpg',
      shared: false,
    })
    const cover = await cardFetch(`/api/media/cover${path}`)
    expect(cover.status).toBe(204)
  })

  it('keeps a Range read error unknown and retries instead of caching a miss', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8, 0xff, 0xd9])
    const mp3 = mp3WithCover(jpeg, 'Retry')
    const path = '/Music/Retry.mp3'
    stubCard({
      entries: [{ name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 }, entry(path, mp3.length)],
      files: { [`/files${path}`]: mp3 },
    })
    await ensureScan(true)
    rangeFail.add(`/files${path}`)
    expect(await resolveCardCover(path)).toEqual({ source: 'unknown' })
    rangeFail.delete(`/files${path}`)
    const retried = await resolveCardCover(path)
    expect(retried.source).toBe('embedded')
    if (retried.source === 'embedded') {
      expect(new Uint8Array(await retried.blob.arrayBuffer())).toEqual(jpeg)
    }
  })

  it('hides a removed track cover, revokes its cached URL and leaves the shared sidecar for neighbours', async () => {
    const second = '/Music/Track 02.wav'
    const entries = [
      { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
      { name: 'Track 01.wav', path: TRACK, is_dir: 0, size: 2044, mtime: 200 },
      { name: 'Track 02.wav', path: second, is_dir: 0, size: 2044, mtime: 200 },
      { name: 'folder.jpg', path: '/Music/folder.jpg', is_dir: 0, size: 4, mtime: 200 },
    ]
    stubCard({
      entries,
      files: {
        [`/files${second}`]: wavBytes(),
      },
    })
    await ensureScan(true)

    const cover = await cardFetch(`/api/media/cover${ENCODED}`)
    expect(cover.status).toBe(200)
    const cached = cardCoverUrl(TRACK)
    expect(cached).not.toBe('')
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    forgetCardCover(TRACK)
    if (cached.startsWith('blob:')) expect(revoke).toHaveBeenCalledWith(cached)
    revoke.mockRestore()
    expect(cardCoverUrl(TRACK)).toBe('/files/Music/folder.jpg')

    markCoverRemoved(TRACK)
    expect(cardCoverUrl(TRACK)).toBe('')
    expect((await cardFetch(`/api/media/cover${ENCODED}`)).status).toBe(204)
    expect(cardCoverUrl(second)).toBe('/files/Music/folder.jpg')
    const neighbour = await cardFetch(`/api/media/cover${second.split('/').map(encodeURIComponent).join('/')}`)
    expect(neighbour.status).toBe(200)
    expect(new Uint8Array(await neighbour.arrayBuffer())).toEqual(FILES['/files/Music/folder.jpg'])
  })

  it('resolves a cover on a cold start before any scan', async () => {
    stubCard()
    vi.resetModules()
    const fresh = await import('../../src/cardmode/client')
    expect(await fresh.resolveCardCover(TRACK)).toEqual({
      source: 'sidecar',
      path: '/Music/folder.jpg',
      shared: true,
    })
    const cover = await fresh.cardFetch(`/api/media/cover${ENCODED}`)
    expect(cover.status).toBe(200)
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(FILES['/files/Music/folder.jpg'])
  })

  it('notifies after an incremental index applies a new track while full scans keep their ready transition', async () => {
    const added = '/Music/Track 02.wav'
    const entries: StubEntry[] = [...BASE_ENTRIES]
    stubCard({
      entries,
      files: { [`/files${added.split('/').map(encodeURIComponent).join('/')}`]: wavBytes() },
    })
    const applied = vi.fn()
    const scanPhases: string[] = []
    const stopScan = onCardScanState((state) => scanPhases.push(state.phase))
    const stopApplied = onCardIndexApplied(applied)
    try {
      await ensureScan(true)
      expect(scanPhases.slice(-2)).toEqual(['scanning', 'ready'])
      expect(applied).not.toHaveBeenCalled()

      entries.push(entry(added, wavBytes().byteLength, 300))
      await refreshCardIndex(new Set([added]))

      expect(applied).toHaveBeenCalledTimes(1)
      expect(getCardScanState()).toMatchObject({ phase: 'ready', total: 2 })
      const tracks = (await (await cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as DataResult
      expect(tracks.rows.map((row) => row[1])).toContain(added)

      // A cover sidecar updates card paths without changing the track list.
      const cover = '/Music/Track 01.jpg'
      entries.push(entry(cover, 4, 300))
      await refreshCardIndex(new Set([cover]))
      expect(applied).toHaveBeenCalledTimes(1)
    } finally {
      stopApplied()
      stopScan()
    }
  })
})
