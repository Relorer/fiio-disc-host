/**
 * The page-local card transport: one card (manifest + /files) answering the
 * gateway API over plain HTTP, without a Service Worker. Checks the full path
 * from /api/health through the library scan to audio Range streaming and media
 * metadata, and that non-gateway requests still go to the Host.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { cardAudioUrl, cardCoverUrl, cardFetch, ensureScan } from '../../src/cardmode/client'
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

describe('card-mode client transport', () => {
  const realFetch = globalThis.fetch

  function stubCard(): void {
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      const path = new URL(url, 'http://card.local').pathname
      if (path === '/api/manifest') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              root: '/',
              truncated: false,
              entries: [
                { name: 'Music', path: '/Music', is_dir: 1, size: 0, mtime: 100 },
                { name: 'Track 01.wav', path: TRACK, is_dir: 0, size: 2044, mtime: 200 },
                { name: 'folder.jpg', path: '/Music/folder.jpg', is_dir: 0, size: 4, mtime: 200 },
                { name: 'Track 01.lrc', path: '/Music/Track 01.lrc', is_dir: 0, size: 17, mtime: 200 },
              ],
            }),
            { status: 200 },
          ),
        )
      }
      const file = FILES[path]
      if (!file) return Promise.resolve(new Response('Not Found', { status: 404 }))
      const range = new Headers(init.headers).get('Range')
      if (range) {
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
})
