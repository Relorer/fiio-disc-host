/**
 * Online cover fallback: MusicBrainz/Cover Art Archive first, YouTube
 * thumbnail only when that yields nothing and mirrors are configured, plus
 * local checks before network, guarded writes, shared/queued work and
 * independent lyrics.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const idbMock = vi.hoisted(() => {
  const store = new Map<string, unknown>()
  return {
    store,
    cacheGet: vi.fn((key: string) => Promise.resolve(store.get(key))),
    cacheSet: vi.fn((key: string, value: unknown) => {
      store.set(key, value)
      return Promise.resolve()
    }),
    cacheDelete: vi.fn((key: string) => {
      store.delete(key)
      return Promise.resolve()
    }),
  }
})
vi.mock('../../src/lib/idb', () => idbMock)

type AddressModule = typeof import('../../src/gateway/address')
type ClientModule = typeof import('../../src/cardmode/client')
type EnrichmentModule = typeof import('../../src/stores/enrichment')
type MediaSyncModule = typeof import('../../src/cardmode/mediaSync')
type HostStateModule = typeof import('../../src/stores/hostState')
type MediaLookupModule = typeof import('../../src/lib/mediaLookup')
type CoverCoordModule = typeof import('../../src/lib/coverCoord')
type HostSettings = import('../../src/stores/hostState').HostMediaSettings

let address: AddressModule
let client: ClientModule
let enrichment: EnrichmentModule
let mediaSync: MediaSyncModule
let hostState: HostStateModule
let mediaLookup: MediaLookupModule
let coverCoord: CoverCoordModule

async function loadModules(): Promise<void> {
  vi.resetModules()
  address = await import('../../src/gateway/address')
  client = await import('../../src/cardmode/client')
  enrichment = await import('../../src/stores/enrichment')
  mediaSync = await import('../../src/cardmode/mediaSync')
  hostState = await import('../../src/stores/hostState')
  mediaLookup = await import('../../src/lib/mediaLookup')
  coverCoord = await import('../../src/lib/coverCoord')
}

const LOOKUP_KEY = 'fiio-disc-host.media-lookup.v1'
const LOCAL_STATE_KEY = 'fiio-disc-host.state.v1'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 11, 22, 33, 44, 0xff, 0xd9])
const LOCAL_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 55, 66, 77, 88, 0xff, 0xd9])

function imageBlob(bytes: Uint8Array = JPEG): Blob {
  return new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' })
}

/** A 44-byte PCM WAV header: 1 channel, 8000 Hz, 16-bit, 1000 samples. */
function wavBytes(): Uint8Array {
  const bytes = new Uint8Array(2044)
  bytes.set(new TextEncoder().encode('RIFF'), 0)
  bytes.set([0xfc, 0x07, 0x00, 0x00], 4)
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8)
  bytes.set([16, 0, 0, 0, 1, 0, 1, 0, 0x40, 0x1f, 0, 0, 0x80, 0x3e, 0, 0, 2, 0, 16, 0], 16)
  bytes.set(new TextEncoder().encode('data'), 36)
  bytes.set([0x00, 0x08, 0x00, 0x00], 40)
  return bytes
}

interface Gate {
  started: () => void
  wait: Promise<void>
}

function makeGate(): { gate: Gate; started: Promise<void>; release: () => void } {
  let markStarted!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { gate: { started: markStarted, wait }, started, release }
}

interface FakeFile {
  data: Uint8Array
  mtime: number
}

class FakeHost {
  files = new Map<string, FakeFile>()
  dirs = new Set<string>(['/'])
  requests: Array<{ path: string; query: string; method: string }> = []
  putStatus = 201
  listStatus = 200
  putGates = new Map<string, Gate>()
  revision = 1

  private ensureParent(path: string): void {
    const idx = path.lastIndexOf('/')
    const parent = idx <= 0 ? '/' : path.slice(0, idx)
    const parts = parent.split('/').filter(Boolean)
    let acc = ''
    this.dirs.add('/')
    for (const part of parts) {
      acc += `/${part}`
      this.dirs.add(acc)
    }
  }

  addFile(path: string, data: Uint8Array | string): void {
    this.ensureParent(path)
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
    this.files.set(path, { data: bytes, mtime: 200 })
    this.revision++
  }

  entries(): Array<{ name: string; path: string; is_dir: number; size: number; mtime: number }> {
    const out: Array<{ name: string; path: string; is_dir: number; size: number; mtime: number }> = []
    for (const dir of this.dirs) {
      if (dir === '/') continue
      out.push({ name: dir.slice(dir.lastIndexOf('/') + 1), path: dir, is_dir: 1, size: 0, mtime: 100 })
    }
    for (const [path, file] of this.files) {
      out.push({
        name: path.slice(path.lastIndexOf('/') + 1),
        path,
        is_dir: 0,
        size: file.data.length,
        mtime: file.mtime,
      })
    }
    return out.sort((a, b) => a.path.localeCompare(b.path))
  }

  private listing(folder: string) {
    const prefix = folder === '/' ? '/' : `${folder}/`
    return this.entries().filter((entry) => {
      if (!entry.path.startsWith(prefix)) return false
      const rest = entry.path.slice(prefix.length)
      return rest.length > 0 && !rest.includes('/')
    })
  }

  private manifest() {
    return {
      root: '/',
      deviceId: 'dev-test',
      cardId: 'card-test',
      revision: String(this.revision),
      truncated: false,
      entries: this.entries(),
    }
  }

  puts(): string[] {
    return this.requests
      .filter((r) => r.method === 'PUT' && r.path.startsWith('/files'))
      .map((r) => r.path.slice('/files'.length))
  }

  deletes(): string[] {
    return this.requests
      .filter((r) => r.method === 'DELETE' && r.path.startsWith('/files'))
      .map((r) => r.path.slice('/files'.length))
  }

  async fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    await Promise.resolve()
    const raw = input instanceof Request ? input.url : String(input)
    const url = new URL(raw, 'http://card.local')
    const path = decodeURIComponent(url.pathname)
    const method = init.method ?? 'GET'
    this.requests.push({ path, query: url.search, method })

    if (path === '/api/manifest') return new Response(JSON.stringify(this.manifest()), { status: 200 })
    if (path === '/api/library/status') return new Response('no', { status: 404 })
    if (!path.startsWith('/files')) return new Response('not found', { status: 404 })
    const cardPath = path.slice('/files'.length) || '/'
    if (url.searchParams.get('list') === '1') {
      if (this.listStatus >= 400) return new Response('error', { status: this.listStatus })
      const folder = cardPath === '/' ? '/' : cardPath.replace(/\/$/, '')
      if (!this.dirs.has(folder)) return new Response('missing', { status: 404 })
      return Response.json({ entries: this.listing(folder) }, { headers: { ETag: `"list-${folder}"` } })
    }
    if (method === 'DELETE') {
      const had = this.files.delete(cardPath)
      if (!had) return new Response('missing', { status: 404 })
      this.revision++
      return new Response(null, { status: 204 })
    }
    if (method === 'PUT') {
      const putGate = this.putGates.get(cardPath)
      if (putGate) {
        putGate.started()
        await putGate.wait
        this.putGates.delete(cardPath)
      }
      if (this.putStatus >= 400) return new Response(null, { status: this.putStatus })
      const body = init.body
      const bytes =
        body instanceof Blob
          ? new Uint8Array(await body.arrayBuffer())
          : body instanceof Uint8Array
            ? body
            : typeof body === 'string'
              ? new TextEncoder().encode(body)
              : new Uint8Array()
      this.addFile(cardPath, bytes)
      return new Response(null, { status: this.putStatus })
    }
    const file = this.files.get(cardPath)
    if (!file) return new Response('missing', { status: 404 })
    return new Response(new Uint8Array(file.data), { status: 200 })
  }
}

let host: FakeHost
let externalFetch: (url: string, init?: RequestInit) => Promise<Response>

function installFetcher(): void {
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
    const raw = input instanceof Request ? input.url : String(input)
    if (/^https?:\/\//i.test(raw) && !raw.startsWith('http://card.local')) return externalFetch(raw, init)
    return host.fetch(input, init)
  })
}

async function setup(files: Record<string, Uint8Array | string> = {}): Promise<void> {
  host = new FakeHost()
  for (const [path, data] of Object.entries(files)) host.addFile(path, data)
  externalFetch = () => Promise.resolve(new Response('not found', { status: 404 }))
  installFetcher()
  address.installCardTransport({
    fetch: client.cardFetch,
    audioUrl: client.cardAudioUrl,
    coverUrl: client.cardCoverUrl,
  })
  await client.ensureScan(true)
}

async function configure(settings: Partial<HostSettings>): Promise<void> {
  await hostState.updateHostSettings(settings)
}

const flush = async (ticks = 6): Promise<void> => {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function waitFor(check: () => boolean, tries = 80): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('timed out waiting for condition')
}

function track(path = '/Music/Song.wav', extra: { album?: string | null } = {}) {
  return {
    path,
    title: 'Night Drive',
    artist: 'Northline',
    album: extra.album ?? null,
    durationMs: 200_000,
  }
}

function video(id = 'vid1', title = 'Northline - Night Drive (Official Video)') {
  return {
    type: 'video',
    videoId: id,
    title,
    author: 'Northline - Topic',
    lengthSeconds: 200,
    videoThumbnails: [{ quality: 'maxresdefault', url: `/vi/${id}/maxresdefault.jpg` }],
    liveNow: false,
  }
}

/** External responder: MusicBrainz/CAA, Invidious, thumbnails (and LRCLIB 404). */
function external(options: {
  mbReleases?: Array<{ id: string; title?: string }>
  caa?: Blob | null
  invidious?: (url: URL, init?: RequestInit) => Promise<Response>
  thumb?: (url: string, init?: RequestInit) => Promise<Response>
}): { invidiousCalls: string[]; caaCalls: number; mbCalls: number; thumbCalls: string[] } {
  const stats = { invidiousCalls: [] as string[], caaCalls: 0, mbCalls: 0, thumbCalls: [] as string[] }
  externalFetch = (raw, init) => {
    const url = new URL(raw)
    if (url.host === 'musicbrainz.org') {
      stats.mbCalls++
      return Promise.resolve(Response.json({ releases: options.mbReleases ?? [] }))
    }
    if (url.host === 'coverartarchive.org') {
      stats.caaCalls++
      if (!options.caa) return Promise.resolve(new Response(null, { status: 404 }))
      return Promise.resolve(new Response(options.caa, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }))
    }
    if (url.pathname.startsWith('/api/v1/search')) {
      stats.invidiousCalls.push(raw)
      if (options.invidious) return options.invidious(url, init)
      return Promise.resolve(Response.json([video()]))
    }
    if (url.pathname.startsWith('/vi/')) {
      stats.thumbCalls.push(raw)
      if (options.thumb) return options.thumb(raw, init)
      return Promise.resolve(new Response(JPEG, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }))
    }
    if (url.host === 'lrclib.net') return Promise.resolve(new Response(null, { status: 404 }))
    return Promise.resolve(new Response('not found', { status: 404 }))
  }
  return stats
}

async function imageBytes(blob: Blob | undefined | null): Promise<Uint8Array | null> {
  if (!blob) return null
  return new Uint8Array(await blob.arrayBuffer())
}

beforeEach(async () => {
  localStorage.removeItem(LOOKUP_KEY)
  localStorage.removeItem(LOCAL_STATE_KEY)
  idbMock.store.clear()
  vi.clearAllMocks()
  await loadModules()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  address.installCardTransport(null)
})

describe('online cover chain', () => {
  it('keeps MusicBrainz/Cover Art Archive ahead of YouTube and updates the index after PUT', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })
    const onCover = vi.fn()

    const res = await mediaSync.lookupTrackMedia(track(path, { album: 'Album' }), { onCover })

    expect(res.coverFound).toBe(true)
    expect(res.coverSaved).toBe(true)
    expect(stats.invidiousCalls).toEqual([])
    expect(stats.mbCalls).toBe(1)
    expect(host.puts()).toEqual(['/Music/cover.jpg'])
    expect(onCover).toHaveBeenCalledTimes(1)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('ok')
    expect(enrichment.enrichment.covers[path]).toBeDefined()
    expect(enrichment.enrichment.albumCovers.Album).toBe(path)
    expect(await client.resolveCardCover(path)).toEqual({
      source: 'sidecar',
      path: '/Music/cover.jpg',
      shared: true,
    })
  })

  it('passes the browser lookup snapshot duration into YouTube ranking for tag lengths, unknown lengths and CUE tracks', async () => {
    const timedPath = '/Music/Timed.wav'
    const unknownPath = '/Music/Unknown.wav'
    const cuePath = '/Music/Cue.wav'
    await setup({ [timedPath]: wavBytes(), [unknownPath]: wavBytes(), [cuePath]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: false })
    const { browserLookupSnapshot } = await import('../../src/stores/browser')
    const browserTrack = (
      path: string,
      fields: { durationMs: number | null; tagDurationMs?: number; cueTitle: string | null },
    ) => ({
      podcast: false,
      path,
      title: 'Night Drive',
      artist: 'Northline',
      album: null,
      offsetMs: 0,
      durationMs: fields.durationMs,
      ...(fields.tagDurationMs === undefined ? {} : { tagDurationMs: fields.tagDurationMs }),
      cueTitle: fields.cueTitle,
    })
    const longVideo = { ...video('long'), lengthSeconds: 300 }

    const timed = browserLookupSnapshot(
      browserTrack(timedPath, { durationMs: null, tagDurationMs: 180_000, cueTitle: null }),
    )
    expect(timed.durationMs).toBe(180_000)
    let stats = external({ mbReleases: [], invidious: () => Promise.resolve(Response.json([longVideo])) })
    let res = await mediaSync.lookupTrackMedia(timed)
    expect(res.coverFound).toBe(false)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(stats.thumbCalls).toEqual([])

    const unknown = browserLookupSnapshot(browserTrack(unknownPath, { durationMs: null, cueTitle: null }))
    expect(unknown.durationMs).toBeNull()
    stats = external({ mbReleases: [], invidious: () => Promise.resolve(Response.json([longVideo])) })
    res = await mediaSync.lookupTrackMedia(unknown)
    expect(res.coverFound).toBe(true)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(stats.thumbCalls).toHaveLength(1)

    const cue = browserLookupSnapshot(
      browserTrack(cuePath, { durationMs: 45_000, tagDurationMs: 180_000, cueTitle: 'First' }),
    )
    expect(cue.durationMs).toBe(45_000)
    const shortVideo = { ...video('short'), lengthSeconds: 50 }
    stats = external({ mbReleases: [], invidious: () => Promise.resolve(Response.json([shortVideo])) })
    res = await mediaSync.lookupTrackMedia(cue)
    expect(res.coverFound).toBe(true)
    expect(stats.thumbCalls).toHaveLength(1)
  })

  it('falls back to YouTube only after an empty MusicBrainz result and saves per-track even with an album', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example/'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [] })
    const onCover = vi.fn()

    const res = await mediaSync.lookupTrackMedia(track(path, { album: 'Album' }), { onCover })

    expect(res.coverFound).toBe(true)
    expect(res.coverSaved).toBe(true)
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
    expect(onCover).toHaveBeenCalledTimes(1)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('ok')
    expect(enrichment.enrichment.covers[path]).toBeDefined()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(client.cardCoverUrl(path)).toBe('/files/Music/Song.jpg')
  })

  it('only caches a YouTube cover whose per-track name collides with a shared cover name', async () => {
    const path = '/Music/cover.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    external({ mbReleases: [] })

    const res = await mediaSync.lookupTrackMedia(track(path, { album: 'Album' }))

    expect(res.coverFound).toBe(true)
    expect(host.puts()).toEqual([])
    expect(enrichment.enrichment.covers[path]).toBeDefined()
    expect(enrichment.enrichment.albumCovers).toEqual({})
  })

  it('does not call YouTube when mirrors are empty or invalid, and remembers the miss', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['ftp://bad.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [] })

    const res = await mediaSync.lookupTrackMedia(track(path))

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('no-mirrors')
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('miss')
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBe('no-mirrors')
    expect(mediaLookup.lookupRecord('cover', path)?.mirrorConfig).toBe('')
    expect(mediaLookup.lookupRecord('cover', path)?.youtube).toBeUndefined()
  })

  it('stops the cover branch without a miss when the local source is unknown, while lyrics still run', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })
    const baseFetch = externalFetch
    externalFetch = (raw, init) => {
      if (raw.includes('lrclib.net')) {
        return Promise.resolve(Response.json({ syncedLyrics: '[00:01.00]Hello' }))
      }
      return baseFetch(raw, init)
    }
    host.listStatus = 500

    const res = await mediaSync.lookupTrackMedia(track(path))

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('unknown')
    expect(res.lyricsFound).toBe(true)
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual(['/Music/Song.lrc'])
    expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
    expect(mediaLookup.lookupRecord('lyrics', path)?.status).toBe('ok')
  })
})

describe('auto-save and playable cache', () => {
  it('with autoSave off only notifies onCover and stores in IndexedDB, waiting for the callback', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: false })
    external({ mbReleases: [] })
    const gate = makeGate()
    const onCover = vi.fn(() => {
      gate.gate.started()
      return gate.gate.wait
    })

    const lookup = mediaSync.lookupTrackMedia(track(path, { album: 'Album' }), { onCover })
    await gate.started
    let settled = false
    void lookup.then(() => {
      settled = true
    })
    await flush()
    expect(settled).toBe(false)
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(true)
    expect(res.coverSaved).toBe(false)
    expect(host.puts()).toEqual([])
    expect(onCover).toHaveBeenCalledTimes(1)
    expect(idbMock.store.has(`cover:v3:${path}`)).toBe(true)
    expect(enrichment.enrichment.covers[path]).toBeDefined()
    expect(enrichment.enrichment.albumCovers).toEqual({})
  })

  it('keeps the shown YouTube cover when PUT fails and does not try another video', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [] })
    host.putStatus = 500
    const onCover = vi.fn()

    const res = await mediaSync.lookupTrackMedia(track(path), { onCover })

    expect(res.coverFound).toBe(true)
    expect(res.coverSaved).toBe(false)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(stats.thumbCalls.filter((url) => url.includes('/vi/vid2/'))).toEqual([])
    expect(onCover).toHaveBeenCalledTimes(1)
    expect(enrichment.enrichment.covers[path]).toBeDefined()
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('ok')
  })

  it('restores a path-only YouTube cover after reload without filling album links', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: false })
    external({ mbReleases: [] })
    const trackInfo = track(path, { album: 'Album' })
    expect((await mediaSync.lookupTrackMedia(trackInfo)).coverFound).toBe(true)
    expect(enrichment.enrichment.albumCovers).toEqual({})

    vi.resetModules()
    enrichment = await import('../../src/stores/enrichment')
    await enrichment.loadEnrichment()

    const restored = enrichment.coverFor(trackInfo)
    expect(restored).not.toBeNull()
    expect(await imageBytes(restored)).toEqual(JPEG)
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(
      enrichment.albumCover({
        title: 'Album',
        trackArtists: ['Northline'],
        paths: { '': path },
      }),
    ).toBeNull()
    expect(enrichment.enrichment.albumCovers).toEqual({})
  })

  it('does not link a saved per-track YouTube sidecar to the album when wantCover reads it later', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    external({ mbReleases: [] })
    expect((await mediaSync.lookupTrackMedia(track(path, { album: 'Album' }))).coverFound).toBe(true)

    vi.resetModules()
    enrichment = await import('../../src/stores/enrichment')
    await enrichment.loadEnrichment()
    const restored = enrichment.coverFor(track(path, { album: 'Album' }))
    expect(restored).not.toBeNull()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
  })

  it('keeps a saved per-track sidecar private after a reload that lost the track-covers index', async () => {
    const path = '/Music/Song.wav'
    const neighbour = '/Music/Other.wav'
    await setup({ [path]: wavBytes(), [neighbour]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    external({ mbReleases: [] })
    const trackInfo = track(path, { album: 'Album' })
    const otherInfo = track(neighbour, { album: 'Album' })
    expect((await mediaSync.lookupTrackMedia(trackInfo)).coverFound).toBe(true)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])

    // The page reloaded before the IndexedDB track-covers write committed:
    // the sidecar is on the card, but the browser has forgotten it is private.
    idbMock.store.delete('enrichment:track-covers')
    vi.resetModules()
    address = await import('../../src/gateway/address')
    client = await import('../../src/cardmode/client')
    enrichment = await import('../../src/stores/enrichment')
    const connection = await import('../../src/stores/connection')
    address.installCardTransport({
      fetch: client.cardFetch,
      audioUrl: client.cardAudioUrl,
      coverUrl: client.cardCoverUrl,
    })
    await connection.probeGateway()
    await client.ensureScan(true)
    await enrichment.loadEnrichment()

    expect(enrichment.coverFor(trackInfo)).toBeNull()
    await waitFor(() => Boolean(enrichment.enrichment.covers[path]))
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.enrichment.covers[neighbour]).toBeUndefined()
    expect(enrichment.coverFor(otherInfo)).toBeNull()
    await flush(10)
    expect(enrichment.enrichment.covers[neighbour]).toBeUndefined()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.enrichment.coverMisses).toBeGreaterThanOrEqual(0)
  })
})

describe('cooldown, retry and timing', () => {
  it('honours the short network cooldown, returns the saved reason, and retries after it passes', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [], invidious: () => Promise.resolve(new Response('down', { status: 503 })) })
    const now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now)

    const first = await mediaSync.lookupTrackMedia(track(path))
    expect(first.coverFound).toBe(false)
    expect(first.coverReason).toBe('search-failed')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(mediaLookup.lookupRecord('cover', path)).toMatchObject({
      status: 'miss',
      reason: 'search-failed',
      mirrorConfig: mediaLookup.mirrorConfigId(['https://inv.example']),
    })

    nowSpy.mockReturnValue(now + mediaLookup.COVER_SHORT_RETRY_MS - 1)
    const waiting = await mediaSync.lookupTrackMedia(track(path))
    expect(waiting.coverFound).toBe(false)
    expect(waiting.coverReason).toBe('search-failed')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)

    nowSpy.mockReturnValue(now + mediaLookup.COVER_SHORT_RETRY_MS)
    const retried = await mediaSync.lookupTrackMedia(track(path))
    expect(retried.coverFound).toBe(false)
    expect(stats.mbCalls).toBe(2)
    expect(stats.invidiousCalls).toHaveLength(2)
  })

  it('keeps confirmed no-match misses for 15 minutes without repeated network calls', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [], invidious: () => Promise.resolve(Response.json([])) })
    const now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now)

    const first = await mediaSync.lookupTrackMedia(track(path))
    expect(first.coverReason).toBe('no-results')
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBe('no-results')

    nowSpy.mockReturnValue(now + mediaLookup.COVER_NO_MATCH_RETRY_MS - 1)
    const waiting = await mediaSync.lookupTrackMedia(track(path))
    expect(waiting.coverFound).toBe(false)
    expect(waiting.coverReason).toBe('no-results')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)

    nowSpy.mockReturnValue(now + mediaLookup.COVER_NO_MATCH_RETRY_MS)
    await mediaSync.lookupTrackMedia(track(path))
    expect(stats.mbCalls).toBe(2)
    expect(stats.invidiousCalls).toHaveLength(2)
  })

  it('suppresses repeated MusicBrainz lookups for a short time after a no-mirrors miss', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: [], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [] })
    const now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now)

    const first = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })
    expect(first.coverFound).toBe(false)
    expect(first.coverReason).toBe('no-mirrors')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toEqual([])
    expect(mediaLookup.lookupRecord('cover', path)).toMatchObject({
      status: 'miss',
      reason: 'no-mirrors',
      mirrorConfig: '',
    })

    nowSpy.mockReturnValue(now + mediaLookup.COVER_SHORT_RETRY_MS - 1)
    const waiting = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })
    expect(waiting.coverFound).toBe(false)
    expect(waiting.coverReason).toBe('no-mirrors')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])

    nowSpy.mockReturnValue(now + mediaLookup.COVER_SHORT_RETRY_MS)
    const retried = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })
    expect(retried.coverFound).toBe(false)
    expect(retried.coverReason).toBe('no-mirrors')
    expect(stats.mbCalls).toBe(2)
    expect(stats.invidiousCalls).toEqual([])
  })

  it('allows one YouTube attempt after mirrors are first configured for an older miss', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ autoSaveOnlineMedia: true })
    const before = external({ mbReleases: [] })
    expect((await mediaSync.lookupTrackMedia(track(path))).coverFound).toBe(false)
    expect(before.invidiousCalls).toEqual([])
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBe('no-mirrors')

    await configure({ invidiousMirrors: ['https://inv.example'] })
    const after = external({ mbReleases: [], invidious: vi.fn(() => Promise.resolve(Response.json([]))) })
    expect((await mediaSync.lookupTrackMedia(track(path))).coverFound).toBe(false)
    expect(after.invidiousCalls).toHaveLength(1)
    expect(after.mbCalls).toBe(0)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('miss')
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBe('no-results')
    expect(mediaLookup.lookupRecord('cover', path)?.mirrorConfig).toBe(
      mediaLookup.mirrorConfigId(['https://inv.example']),
    )

    const next = external({ mbReleases: [] })
    expect((await mediaSync.lookupTrackMedia(track(path))).coverFound).toBe(false)
    expect(next.invidiousCalls).toEqual([])
    expect(next.mbCalls).toBe(0)
  })

  it('aborts a YouTube fallback after 30 seconds including thumbnails and records one miss', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({
      mbReleases: [],
      invidious: () => new Promise<Response>(() => undefined),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const lookup = mediaSync.lookupTrackMedia(track(path))
    await vi.advanceTimersByTimeAsync(0)
    expect(stats.invidiousCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30_000)
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('search-failed')
    expect(host.puts()).toEqual([])
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('miss')
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBe('search-failed')
    expect(mediaLookup.lookupRecord('cover', path)?.youtube).toBeUndefined()
  })

  it('uses the existing per-mirror failover and 12-second attempt timeout', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://m1.example', 'https://m2.example'], autoSaveOnlineMedia: true })
    const asked: string[] = []
    const stats = external({
      mbReleases: [],
      invidious: (url, init) => {
        asked.push(url.origin)
        if (url.origin === 'https://m1.example') {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          })
        }
        return Promise.resolve(Response.json([video()]))
      },
      thumb: () => Promise.resolve(new Response(JPEG, { status: 200, headers: { 'Content-Type': 'image/jpeg' } })),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const lookup = mediaSync.lookupTrackMedia(track(path))
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toEqual(['https://m1.example'])
    await vi.advanceTimersByTimeAsync(12_000)
    const res = await lookup

    expect(res.coverFound).toBe(true)
    expect(asked).toEqual(['https://m1.example', 'https://m2.example'])
    expect(stats.invidiousCalls).toHaveLength(2)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
  })

  it('stops failover and holds the queue when the 30-second abort fires during a mirror attempt', async () => {
    const a = '/Music/A.wav'
    const b = '/Music/B.wav'
    await setup({ [a]: wavBytes(), [b]: wavBytes() })
    await configure({
      invidiousMirrors: ['https://m1.example', 'https://m2.example', 'https://m3.example', 'https://m4.example'],
      autoSaveOnlineMedia: true,
    })
    const asked: string[] = []
    let active = 0
    let maxActive = 0
    external({
      mbReleases: [],
      invidious: (url, init) => {
        const query = url.searchParams.get('q') ?? ''
        asked.push(`${url.origin} ${query}`)
        active++
        maxActive = Math.max(maxActive, active)
        if (!query.includes('First Song')) {
          active--
          return Promise.resolve(Response.json([video('vid2')]))
        }
        return new Promise<Response>((_, reject) => {
          const fail = () => {
            active--
            reject(new DOMException('Aborted', 'AbortError'))
          }
          if (init?.signal?.aborted) fail()
          else init?.signal?.addEventListener('abort', fail, { once: true })
        })
      },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const first = mediaSync.lookupTrackMedia({ ...track(a), title: 'First Song' })
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toEqual(['https://m1.example Northline First Song'])
    const second = mediaSync.lookupTrackMedia({ ...track(b), title: 'Night Drive' })
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(12_000)
    expect(asked).toEqual(['https://m1.example Northline First Song', 'https://m2.example Northline First Song'])
    await vi.advanceTimersByTimeAsync(12_000)
    expect(asked).toEqual([
      'https://m1.example Northline First Song',
      'https://m2.example Northline First Song',
      'https://m3.example Northline First Song',
    ])
    await vi.advanceTimersByTimeAsync(6_000)
    await vi.advanceTimersByTimeAsync(0)
    const [firstRes, secondRes] = await Promise.all([first, second])

    expect(firstRes.coverFound).toBe(false)
    expect(firstRes.coverReason).toBe('timeout')
    expect(secondRes.coverFound).toBe(true)
    expect(secondRes.coverReason).toBe('found')
    expect(asked).toEqual([
      'https://m1.example Northline First Song',
      'https://m2.example Northline First Song',
      'https://m3.example Northline First Song',
      'https://m1.example Northline Night Drive',
    ])
    expect(maxActive).toBe(1)
    expect(mediaLookup.lookupRecord('cover', a)?.status).toBe('miss')
  })

  it('aborts a hung MusicBrainz request after 8 seconds and starts the YouTube fallback', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [] })
    const baseFetch = externalFetch
    let mbSignal: AbortSignal | null | undefined
    externalFetch = (raw, init) => {
      if (new URL(raw).host === 'musicbrainz.org') {
        stats.mbCalls++
        mbSignal = init?.signal
        return new Promise<Response>(() => undefined)
      }
      return baseFetch(raw, init)
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const lookup = mediaSync.lookupTrackMedia(track(path, { album: 'Album' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(7_999)
    expect(mbSignal?.aborted).toBe(false)
    expect(stats.invidiousCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    const res = await lookup

    expect(mbSignal?.aborted).toBe(true)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(res.coverFound).toBe(true)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
  })

  it('shares the 8-second budget with a hung Cover Art Archive request and stops the release loop', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }, { id: 'rel-2' }] })
    const baseFetch = externalFetch
    const caaAsked: string[] = []
    const caaSignals: (AbortSignal | null | undefined)[] = []
    externalFetch = (raw, init) => {
      const url = new URL(raw)
      if (url.host === 'coverartarchive.org') {
        stats.caaCalls++
        caaAsked.push(url.pathname)
        caaSignals.push(init?.signal)
        return new Promise<Response>(() => undefined)
      }
      return baseFetch(raw, init)
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const lookup = mediaSync.lookupTrackMedia(track(path, { album: 'Album' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(caaAsked).toEqual(['/release/rel-1/front-500'])
    expect(stats.invidiousCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(8_000)
    const res = await lookup

    expect(caaSignals[0]?.aborted).toBe(true)
    expect(caaAsked).toEqual(['/release/rel-1/front-500'])
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(res.coverFound).toBe(true)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
  })

  it('aborts a hung Cover Art Archive body read after 8 seconds and falls back to YouTube', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }, { id: 'rel-2' }] })
    const baseFetch = externalFetch
    const caaAsked: string[] = []
    const caaSignals: (AbortSignal | null | undefined)[] = []
    externalFetch = (raw, init) => {
      const url = new URL(raw)
      if (url.host === 'coverartarchive.org') {
        stats.caaCalls++
        caaAsked.push(url.pathname)
        caaSignals.push(init?.signal)
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start() {
                // Body never completes.
              },
            }),
            { status: 200, headers: { 'Content-Type': 'image/jpeg' } },
          ),
        )
      }
      return baseFetch(raw, init)
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const lookup = mediaSync.lookupTrackMedia(track(path, { album: 'Album' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(caaAsked).toEqual(['/release/rel-1/front-500'])
    await vi.advanceTimersByTimeAsync(7_999)
    expect(stats.invidiousCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    const res = await lookup

    expect(caaSignals[0]?.aborted).toBe(true)
    expect(caaAsked).toEqual(['/release/rel-1/front-500'])
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(res.coverFound).toBe(true)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
  })

  it('ends a hung MusicBrainz lookup after 8 seconds when no YouTube fallback is configured', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: [], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [] })
    const baseFetch = externalFetch
    let mbSignal: AbortSignal | null | undefined
    externalFetch = (raw, init) => {
      if (new URL(raw).host === 'musicbrainz.org') {
        stats.mbCalls++
        mbSignal = init?.signal
        return new Promise<Response>(() => undefined)
      }
      return baseFetch(raw, init)
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const lookup = mediaSync.lookupTrackMedia(track(path, { album: 'Album' }), { force: true })
    await vi.advanceTimersByTimeAsync(8_000)
    const res = await lookup

    expect(mbSignal?.aborted).toBe(true)
    expect(res.coverFound).toBe(false)
    expect(host.puts()).toEqual([])
  })

  it('serializes the YouTube queue and rechecks the cover version when dequeued', async () => {
    const a = '/Music/A.wav'
    const b = '/Music/B.wav'
    await setup({ [a]: wavBytes(), [b]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const calls: string[] = []
    const stats = external({
      mbReleases: [],
      invidious: (url) => {
        calls.push(url.searchParams.get('q') ?? '')
        if (calls.length === 1) return gate.gate.wait.then(() => Response.json([video()]))
        return Promise.resolve(Response.json([video('vid2')]))
      },
    })

    const first = mediaSync.lookupTrackMedia(track(a))
    await flush()
    expect(calls).toHaveLength(1)
    const second = mediaSync.lookupTrackMedia(track(b))
    await flush()
    expect(calls).toHaveLength(1)
    gate.release()
    expect((await first).coverFound).toBe(true)
    expect((await second).coverFound).toBe(true)
    expect(stats.invidiousCalls).toHaveLength(2)
    expect(host.puts()).toEqual(['/Music/A.jpg', '/Music/B.jpg'])

    const c = '/Music/C.wav'
    host.addFile(c, wavBytes())
    coverCoord.bumpCoverVersion(c)
    const versionC = coverCoord.coverVersion(c)
    const gated = makeGate()
    external({
      mbReleases: [],
      invidious: () => gated.gate.wait.then(() => Response.json([video()])),
    })
    // Version changes while the task waits in the queue (behind another track).
    const blocker = mediaSync.lookupTrackMedia(track(a))
    await flush()
    const stale = mediaSync.lookupTrackMedia(track(c))
    coverCoord.bumpCoverVersion(c)
    expect(coverCoord.coverVersion(c)).toBe(versionC + 1)
    gated.release()
    await blocker
    const staleRes = await stale
    expect(staleRes.coverFound).toBe(false)
    expect(staleRes.coverReason).toBe('stale')
  })
})

describe('manual force and shared work', () => {
  it('shares one cover promise, one YouTube call and one PUT between force and auto', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => Response.json([video()])),
    })
    const autoCover = vi.fn()
    const forceCover = vi.fn()

    const auto = mediaSync.lookupTrackMedia(track(path), { onCover: autoCover })
    await flush()
    const force = mediaSync.lookupTrackMedia(track(path), { force: true, onCover: forceCover })
    await flush()
    gate.release()
    const [autoRes, forceRes] = await Promise.all([auto, force])

    expect(autoRes.coverFound).toBe(true)
    expect(autoRes.coverReason).toBe('found')
    expect(forceRes.coverFound).toBe(true)
    expect(forceRes.coverReason).toBe('found')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
    expect(autoCover).toHaveBeenCalledTimes(1)
    expect(forceCover).toHaveBeenCalledTimes(1)
  })

  it('force restores a hidden local sidecar first without network or PUT', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes(), '/Music/Song.jpg': LOCAL_JPEG })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [] })
    mediaLookup.markCoverRemoved(path)
    const onCover = vi.fn()

    const res = await mediaSync.lookupTrackMedia(track(path), { force: true, onCover })

    expect(res.coverFound).toBe(true)
    expect(res.coverSaved).toBe(false)
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
    expect(mediaLookup.isCoverRemoved(path)).toBe(false)
    expect(await imageBytes(enrichment.enrichment.covers[path])).toEqual(LOCAL_JPEG)
    expect(onCover).toHaveBeenCalledTimes(1)
    expect(onCover.mock.calls[0]?.[1]).toEqual({ source: 'local', saved: false })
  })

  it('force does not replace an existing visible cover', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes(), '/Music/Song.jpg': LOCAL_JPEG })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })
    await enrichment.setCustomCover(track(path), imageBlob())

    const res = await mediaSync.lookupTrackMedia(track(path), { force: true })

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('cached')
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
    expect(await imageBytes(enrichment.enrichment.covers[path])).toEqual(JPEG)
    expect(host.files.get('/Music/Song.jpg')?.data).toEqual(LOCAL_JPEG)
  })

  it('force retries a removed track after a miss and keeps removed on failure', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [], invidious: () => Promise.resolve(Response.json([])) })
    mediaLookup.markCoverRemoved(path)

    const res = await mediaSync.lookupTrackMedia(track(path), { force: true })

    expect(res.coverFound).toBe(false)
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(host.puts()).toEqual([])
    expect(mediaLookup.isCoverRemoved(path)).toBe(true)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('removed')
  })

  it('gives a local picture that appeared during the search priority over the online write', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [{ id: 'rel-1' }],
      caa: null,
      invidious: () => gate.gate.wait.then(() => Response.json([video()])),
    })
    const onCover = vi.fn()

    const lookup = mediaSync.lookupTrackMedia(track(path), { onCover })
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    host.addFile('/Music/Song.jpg', LOCAL_JPEG)
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('local')
    expect(host.puts()).toEqual([])
    expect(host.files.get('/Music/Song.jpg')?.data).toEqual(LOCAL_JPEG)
    expect(await imageBytes(enrichment.enrichment.covers[path])).toEqual(LOCAL_JPEG)
    expect(onCover).not.toHaveBeenCalled()
    expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
  })

  it('discards a YouTube result when the cover is removed while the search is running', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => Response.json([video()])),
    })
    const onCover = vi.fn()

    const lookup = mediaSync.lookupTrackMedia(track(path), { onCover })
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    mediaLookup.markCoverRemoved(path)
    coverCoord.bumpCoverVersion(path)
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('stale')
    expect(host.puts()).toEqual([])
    expect(onCover).not.toHaveBeenCalled()
    expect(enrichment.enrichment.covers[path]).toBeUndefined()
    expect(mediaLookup.isCoverRemoved(path)).toBe(true)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('removed')
  })
})

describe('cover lookup reasons', () => {
  it('fails over after a 503 from the first search mirror and succeeds on the second', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://m1.example', 'https://m2.example'], autoSaveOnlineMedia: true })
    const stats = external({
      mbReleases: [],
      invidious: (url) =>
        url.origin === 'https://m1.example'
          ? Promise.resolve(new Response('busy', { status: 503 }))
          : Promise.resolve(Response.json([video()])),
    })

    const res = await mediaSync.lookupTrackMedia(track(path))

    expect(res.coverFound).toBe(true)
    expect(res.coverReason).toBe('found')
    expect(stats.invidiousCalls.map((url) => new URL(url).origin)).toEqual(['https://m1.example', 'https://m2.example'])
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
  })

  it('fails over after a non-array HTTP 200 search body from the first mirror and succeeds on the second', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://m1.example', 'https://m2.example'], autoSaveOnlineMedia: true })
    const stats = external({
      mbReleases: [],
      invidious: (url) =>
        url.origin === 'https://m1.example'
          ? Promise.resolve(Response.json({ error: 'not an array' }))
          : Promise.resolve(Response.json([video()])),
    })

    const res = await mediaSync.lookupTrackMedia(track(path))

    expect(res.coverFound).toBe(true)
    expect(res.coverReason).toBe('found')
    expect(stats.invidiousCalls.map((url) => new URL(url).origin)).toEqual(['https://m1.example', 'https://m2.example'])
    expect(host.puts()).toEqual(['/Music/Song.jpg'])
  })

  it('keeps valid empty search, no matching candidate, mirror failure and broken thumbnails distinct', async () => {
    const emptyPath = '/Music/Empty.wav'
    const noMatchPath = '/Music/NoMatch.wav'
    const failedPath = '/Music/Failed.wav'
    const brokenPath = '/Music/Broken.wav'
    await setup({
      [emptyPath]: wavBytes(),
      [noMatchPath]: wavBytes(),
      [failedPath]: wavBytes(),
      [brokenPath]: wavBytes(),
    })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })

    external({ mbReleases: [], invidious: () => Promise.resolve(Response.json([])) })
    const empty = await mediaSync.lookupTrackMedia(track(emptyPath))
    expect(empty.coverFound).toBe(false)
    expect(empty.coverReason).toBe('no-results')

    external({
      mbReleases: [],
      invidious: () =>
        Promise.resolve(
          Response.json([{ ...video('other', 'Someone Else - Different Song'), author: 'Someone Else' }]),
        ),
    })
    const noMatch = await mediaSync.lookupTrackMedia(track(noMatchPath))
    expect(noMatch.coverFound).toBe(false)
    expect(noMatch.coverReason).toBe('no-match')

    external({ mbReleases: [], invidious: () => Promise.resolve(new Response('busy', { status: 503 })) })
    const failed = await mediaSync.lookupTrackMedia(track(failedPath))
    expect(failed.coverFound).toBe(false)
    expect(failed.coverReason).toBe('search-failed')

    external({
      mbReleases: [],
      invidious: () => Promise.resolve(Response.json([video()])),
      thumb: () => Promise.resolve(new Response('<html>not an image</html>', { status: 200 })),
    })
    const broken = await mediaSync.lookupTrackMedia(track(brokenPath))
    expect(broken.coverFound).toBe(false)
    expect(broken.coverReason).toBe('thumbnails-failed')

    expect(new Set([empty.coverReason, noMatch.coverReason, failed.coverReason, broken.coverReason]).size).toBe(4)
    expect(host.puts()).toEqual([])
    for (const path of [emptyPath, noMatchPath, failedPath, brokenPath]) {
      expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('miss')
    }
  })

  it('keeps unknown when the local cover listing fails during publication and never writes or notifies', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => Response.json([video()])),
    })
    const onCover = vi.fn()

    const lookup = mediaSync.lookupTrackMedia(track(path), { onCover })
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    host.listStatus = 500
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('unknown')
    expect(host.puts()).toEqual([])
    expect(onCover).not.toHaveBeenCalled()
    expect(enrichment.enrichment.covers[path]).toBeUndefined()
    expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
  })

  it('keeps unknown when a sidecar that appeared during search cannot be read before the write', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => Response.json([video()])),
    })
    const onCover = vi.fn()

    const lookup = mediaSync.lookupTrackMedia(track(path), { hasLyrics: true, onCover })
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    host.addFile('/Music/Song.jpg', LOCAL_JPEG)
    const baseFetch = globalThis.fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const url = new URL(raw, 'http://card.local')
      if (url.pathname === '/files/Music/Song.jpg' && (init.method ?? 'GET') === 'GET') {
        return Promise.resolve(new Response('unreadable', { status: 500 }))
      }
      return baseFetch(input, init)
    })
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('unknown')
    expect(host.puts()).toEqual([])
    expect(onCover).not.toHaveBeenCalled()
    expect(enrichment.enrichment.covers[path]).toBeUndefined()
    expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
  })

  it('keeps unknown when a local sidecar appearing during search has an empty body', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: false })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => Response.json([video()])),
    })
    const onCover = vi.fn()

    const lookup = mediaSync.lookupTrackMedia(track(path), { hasLyrics: true, onCover })
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    host.addFile('/Music/Song.jpg', new Uint8Array())
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('unknown')
    expect(host.puts()).toEqual([])
    expect(onCover).not.toHaveBeenCalled()
    expect(enrichment.enrichment.covers[path]).toBeUndefined()
    expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
  })

  it('reports local without network when a visible local cover is present', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes(), '/Music/Song.jpg': LOCAL_JPEG })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })
    const onCover = vi.fn()

    const res = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true, onCover })

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('local')
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
    expect(onCover).not.toHaveBeenCalled()
    expect(enrichment.enrichment.covers[path]).toBeUndefined()
    expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
  })

  it('reports removed without network when the cover is hidden and force is off', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })
    mediaLookup.markCoverRemoved(path)
    const onCover = vi.fn()

    const res = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true, onCover })

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('removed')
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
    expect(onCover).not.toHaveBeenCalled()
    expect(mediaLookup.isCoverRemoved(path)).toBe(true)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('removed')
  })

  it('keeps unknown and removed when a hidden local sidecar cannot be read on force', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes(), '/Music/Song.jpg': new Uint8Array() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })
    mediaLookup.markCoverRemoved(path)
    const onCover = vi.fn()

    const res = await mediaSync.lookupTrackMedia(track(path), { force: true, hasLyrics: true, onCover })

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('unknown')
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
    expect(onCover).not.toHaveBeenCalled()
    expect(enrichment.enrichment.covers[path]).toBeUndefined()
    expect(mediaLookup.isCoverRemoved(path)).toBe(true)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('removed')
  })

  it('reports skipped for a missing path or when neither cover nor lyrics are needed', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })

    const missing = await mediaSync.lookupTrackMedia({ ...track(path), path: null })
    expect(missing.coverFound).toBe(false)
    expect(missing.lyricsFound).toBe(false)
    expect(missing.coverReason).toBe('skipped')

    const notNeeded = await mediaSync.lookupTrackMedia(track(path), { hasCover: true, hasLyrics: true })
    expect(notNeeded.coverFound).toBe(false)
    expect(notNeeded.lyricsFound).toBe(false)
    expect(notNeeded.coverReason).toBe('skipped')

    const hintOnly = await mediaSync.lookupTrackMedia(track(path), { hasCover: true })
    expect(hintOnly.coverFound).toBe(false)
    expect(hintOnly.coverReason).toBe('skipped')

    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
  })

  it('reports error when publishing the search result throws unexpectedly', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: false })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => Response.json([video()])),
    })

    const lookup = mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    idbMock.cacheSet.mockRejectedValueOnce(new Error('storage failed'))
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('error')
    expect(host.puts()).toEqual([])
    expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
  })

  it('reports error and records a miss when the YouTube search throws unexpectedly', async () => {
    vi.doMock('../../src/lib/youtubeCover', () => ({
      findYouTubeCoverResult: vi.fn(() => Promise.reject(new Error('unexpected'))),
    }))
    try {
      await loadModules()
      const path = '/Music/Throw.wav'
      await setup({ [path]: wavBytes() })
      await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
      external({ mbReleases: [] })

      const res = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })

      expect(res.coverFound).toBe(false)
      expect(res.coverReason).toBe('error')
      expect(host.puts()).toEqual([])
      expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('miss')
    } finally {
      vi.doUnmock('../../src/lib/youtubeCover')
    }
  })

  it('reports stale without a miss when the YouTube search rejects after a version bump', async () => {
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })
    let rejectSearch!: (error: Error) => void
    vi.doMock('../../src/lib/youtubeCover', () => ({
      findYouTubeCoverResult: vi.fn(
        () =>
          new Promise((_, reject) => {
            rejectSearch = reject
            notifyStarted()
          }),
      ),
    }))
    try {
      await loadModules()
      const path = '/Music/StaleThrow.wav'
      await setup({ [path]: wavBytes() })
      await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
      external({ mbReleases: [] })

      const lookup = mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })
      await started
      coverCoord.bumpCoverVersion(path)
      rejectSearch(new Error('unexpected'))

      const res = await lookup

      expect(res.coverFound).toBe(false)
      expect(res.coverReason).toBe('stale')
      expect(host.puts()).toEqual([])
      expect(mediaLookup.lookupRecord('cover', path)).toBeUndefined()
    } finally {
      vi.doUnmock('../../src/lib/youtubeCover')
    }
  })

  it('reports error and records a miss when the queued YouTube task fails unexpectedly', async () => {
    vi.doMock('../../src/lib/youtubeCover', () => ({
      findYouTubeCoverResult: vi.fn(() =>
        Promise.resolve(
          Object.defineProperty({}, 'status', {
            get() {
              throw new Error('unexpected status')
            },
          }),
        ),
      ),
    }))
    try {
      await loadModules()
      const path = '/Music/QueueThrow.wav'
      await setup({ [path]: wavBytes() })
      await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
      external({ mbReleases: [] })

      const res = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })

      expect(res.coverFound).toBe(false)
      expect(res.coverReason).toBe('error')
      expect(host.puts()).toEqual([])
      expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('miss')
    } finally {
      vi.doUnmock('../../src/lib/youtubeCover')
    }
  })

  it('shares the same failure reason with both clients, one search and no callbacks', async () => {
    const path = '/Music/Song.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => new Response('down', { status: 503 })),
    })
    const autoCover = vi.fn()
    const forceCover = vi.fn()

    const auto = mediaSync.lookupTrackMedia(track(path), { onCover: autoCover })
    await flush()
    const force = mediaSync.lookupTrackMedia(track(path), { force: true, onCover: forceCover })
    await flush()
    gate.release()
    const [autoRes, forceRes] = await Promise.all([auto, force])

    expect(autoRes.coverFound).toBe(false)
    expect(forceRes.coverFound).toBe(false)
    expect(autoRes.coverReason).toBe('search-failed')
    expect(forceRes.coverReason).toBe('search-failed')
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(host.puts()).toEqual([])
    expect(autoCover).not.toHaveBeenCalled()
    expect(forceCover).not.toHaveBeenCalled()
  })

  it('keeps the enumerable result shape and exposes the reason non-enumerably', async () => {
    const path = '/Music/Shape.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: false })
    external({ mbReleases: [] })

    const res = await mediaSync.lookupTrackMedia(track(path))

    expect(res).toEqual({ coverFound: true, lyricsFound: false })
    expect(Object.keys(res)).toEqual(['coverFound', 'lyricsFound'])
    expect(res.coverSaved).toBe(false)
    expect(res.coverReason).toBe('found')
  })
})

describe('cover miss cache with mirror changes', () => {
  it('retries immediately after mirrors are reordered or replaced without clearing storage', async () => {
    const path = '/Music/Reorder.wav'
    const replacedPath = '/Music/Replace.wav'
    await setup({ [path]: wavBytes(), [replacedPath]: wavBytes() })
    await configure({
      invidiousMirrors: ['https://a.example', 'https://b.example'],
      autoSaveOnlineMedia: true,
    })
    const stats = external({
      mbReleases: [],
      invidious: () => Promise.resolve(new Response('down', { status: 503 })),
    })
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    expect((await mediaSync.lookupTrackMedia(track(path))).coverReason).toBe('search-failed')
    expect(stats.invidiousCalls).toHaveLength(2)
    expect(mediaLookup.lookupRecord('cover', path)?.mirrorConfig).toBe(
      mediaLookup.mirrorConfigId(['https://a.example', 'https://b.example']),
    )
    expect(localStorage.getItem(LOOKUP_KEY) ?? '').not.toContain('a.example')

    const waiting = external({ mbReleases: [] })
    const same = await mediaSync.lookupTrackMedia(track(path))
    expect(same.coverReason).toBe('search-failed')
    expect(waiting.mbCalls).toBe(0)
    expect(waiting.invidiousCalls).toEqual([])

    await configure({ invidiousMirrors: ['https://b.example', 'https://a.example'] })
    const reordered = external({ mbReleases: [] })
    const afterReorder = await mediaSync.lookupTrackMedia(track(path))
    expect(afterReorder.coverFound).toBe(true)
    expect(reordered.mbCalls).toBe(0)
    expect(reordered.invidiousCalls).toHaveLength(1)

    vi.spyOn(Date, 'now').mockReturnValue(now + 10)
    await configure({ invidiousMirrors: ['https://a.example', 'https://c.example'] })
    const replacedStats = external({
      mbReleases: [],
      invidious: () => Promise.resolve(new Response('down', { status: 503 })),
    })
    expect((await mediaSync.lookupTrackMedia(track(replacedPath, { album: 'Album' }))).coverReason).toBe(
      'search-failed',
    )
    expect(replacedStats.invidiousCalls).toHaveLength(2)
    vi.spyOn(Date, 'now').mockReturnValue(now + 11)
    await configure({ invidiousMirrors: ['https://a.example', 'https://d.example'] })
    const replaced = external({ mbReleases: [] })
    const afterReplace = await mediaSync.lookupTrackMedia(track(replacedPath))
    expect(afterReplace.coverFound).toBe(true)
    expect(replaced.mbCalls).toBe(0)
    expect(replaced.invidiousCalls).toHaveLength(1)
  })

  it('binds the stored miss to the mirror configuration of the actual attempt', async () => {
    const path = '/Music/Bound.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://a.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => new Response('down', { status: 503 })),
    })
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    const lookup = mediaSync.lookupTrackMedia(track(path))
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    await configure({ invidiousMirrors: ['https://b.example'] })
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('search-failed')
    expect(mediaLookup.lookupRecord('cover', path)?.mirrorConfig).toBe(
      mediaLookup.mirrorConfigId(['https://a.example']),
    )
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBe('search-failed')

    // The current config differs from the attempt that produced the miss,
    // so the next event may try immediately with the new mirror.
    const next = external({ mbReleases: [] })
    const retried = await mediaSync.lookupTrackMedia(track(path))
    expect(retried.coverFound).toBe(true)
    expect(next.mbCalls).toBe(0)
    expect(next.invidiousCalls).toHaveLength(1)
  })

  it('bypasses cover intervals with force and records the failure of the forced attempt', async () => {
    const path = '/Music/Force.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({
      mbReleases: [],
      invidious: () => Promise.resolve(new Response('down', { status: 503 })),
    })
    const now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now)

    expect((await mediaSync.lookupTrackMedia(track(path))).coverReason).toBe('search-failed')
    const waiting = await mediaSync.lookupTrackMedia(track(path))
    expect(waiting.coverReason).toBe('search-failed')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)

    nowSpy.mockReturnValue(now + 100)
    const forced = await mediaSync.lookupTrackMedia(track(path), { force: true })
    expect(forced.coverFound).toBe(false)
    expect(forced.coverReason).toBe('search-failed')
    expect(stats.mbCalls).toBe(2)
    expect(stats.invidiousCalls).toHaveLength(2)
    expect(mediaLookup.lookupRecord('cover', path)?.at).toBe(now + 100)
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBe('search-failed')
  })

  it('returns the saved reason without network during the wait while lyrics still load independently', async () => {
    const path = '/Music/Wait.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({
      mbReleases: [],
      invidious: () => Promise.resolve(new Response('down', { status: 503 })),
    })

    const first = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })
    expect(first.coverReason).toBe('search-failed')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)

    const baseFetch = externalFetch
    externalFetch = (raw, init) =>
      raw.includes('lrclib.net')
        ? Promise.resolve(Response.json({ syncedLyrics: '[00:01.00]Hello' }))
        : baseFetch(raw, init)
    const second = await mediaSync.lookupTrackMedia(track(path))

    expect(second.coverFound).toBe(false)
    expect(second.coverReason).toBe('search-failed')
    expect(second.lyricsFound).toBe(true)
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)
    expect(host.puts()).toEqual(['/Music/Wait.lrc'])
    expect(mediaLookup.lookupRecord('lyrics', path)?.status).toBe('ok')
  })

  it('keeps removed when the cover is hidden while the failing lookup is in flight', async () => {
    const path = '/Music/Hidden.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const gate = makeGate()
    const stats = external({
      mbReleases: [],
      invidious: () => gate.gate.wait.then(() => new Response('down', { status: 503 })),
    })

    const lookup = mediaSync.lookupTrackMedia(track(path))
    await flush()
    expect(stats.invidiousCalls).toHaveLength(1)
    mediaLookup.markCoverRemoved(path)
    gate.release()
    const res = await lookup

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('search-failed')
    expect(mediaLookup.isCoverRemoved(path)).toBe(true)
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('removed')
    expect(mediaLookup.lookupRecord('cover', path)?.reason).toBeUndefined()
    expect(host.puts()).toEqual([])

    const after = await mediaSync.lookupTrackMedia(track(path))
    expect(after.coverReason).toBe('removed')
    expect(stats.mbCalls).toBe(1)
    expect(stats.invidiousCalls).toHaveLength(1)
  })

  it('returns skipped without network for a cover record that is not a miss', async () => {
    const path = '/Music/AlreadyOk.wav'
    await setup({ [path]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    mediaLookup.recordLookup('cover', path, 'ok')
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })

    const res = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })

    expect(res.coverFound).toBe(false)
    expect(res.coverReason).toBe('skipped')
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
    expect(mediaLookup.lookupRecord('cover', path)?.status).toBe('ok')
  })

  it('returns skipped without network for a v1 legacy miss within its cooldown when no mirrors are configured', async () => {
    const plain = '/Music/LegacyNoMirrorPlain.wav'
    const youtube = '/Music/LegacyNoMirrorYoutube.wav'
    const past = Date.now() - 1_000
    await setup({ [plain]: wavBytes(), [youtube]: wavBytes() })
    await configure({ invidiousMirrors: [], autoSaveOnlineMedia: true })
    localStorage.setItem(
      LOOKUP_KEY,
      JSON.stringify({
        [`cover:${plain}`]: { status: 'miss', at: past },
        [`cover:${youtube}`]: { status: 'miss', at: past, youtube: true },
      }),
    )
    const stats = external({ mbReleases: [{ id: 'rel-1' }], caa: imageBlob() })

    for (const path of [plain, youtube]) {
      const res = await mediaSync.lookupTrackMedia(track(path), { hasLyrics: true })
      expect(res.coverFound).toBe(false)
      expect(res.coverReason).toBe('skipped')
      expect(mediaLookup.lookupRecord('cover', path)).toMatchObject({ status: 'miss', at: past })
    }
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toEqual([])
    expect(host.puts()).toEqual([])
  })

  it('retries both legacy v1 cover miss forms once after reload when mirrors are configured', async () => {
    const plain = '/Music/LegacyPlain.wav'
    const youtube = '/Music/LegacyYoutube.wav'
    const past = Date.now() - 1_000
    localStorage.setItem(
      LOOKUP_KEY,
      JSON.stringify({
        [`cover:${plain}`]: { status: 'miss', at: past },
        [`cover:${youtube}`]: { status: 'miss', at: past, youtube: true },
      }),
    )
    vi.resetModules()
    await loadModules()
    await setup({ [plain]: wavBytes(), [youtube]: wavBytes() })
    await configure({ invidiousMirrors: ['https://inv.example'], autoSaveOnlineMedia: true })
    const stats = external({ mbReleases: [], invidious: () => Promise.resolve(Response.json([])) })

    const firstPlain = await mediaSync.lookupTrackMedia(track(plain))
    const firstYoutube = await mediaSync.lookupTrackMedia(track(youtube))

    expect(firstPlain.coverReason).toBe('no-results')
    expect(firstYoutube.coverReason).toBe('no-results')
    expect(stats.mbCalls).toBe(0)
    expect(stats.invidiousCalls).toHaveLength(2)
    for (const path of [plain, youtube]) {
      expect(mediaLookup.lookupRecord('cover', path)).toMatchObject({
        status: 'miss',
        reason: 'no-results',
        mirrorConfig: mediaLookup.mirrorConfigId(['https://inv.example']),
      })
      expect(mediaLookup.lookupRecord('cover', path)?.youtube).toBeUndefined()
    }

    const next = external({ mbReleases: [] })
    const waitingPlain = await mediaSync.lookupTrackMedia(track(plain))
    const waitingYoutube = await mediaSync.lookupTrackMedia(track(youtube))
    expect(waitingPlain.coverReason).toBe('no-results')
    expect(waitingYoutube.coverReason).toBe('no-results')
    expect(next.mbCalls).toBe(0)
    expect(next.invidiousCalls).toEqual([])
  })
})
