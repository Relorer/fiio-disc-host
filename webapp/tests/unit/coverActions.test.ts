/**
 * Cover removal and cache consistency: unique stem sidecars are deleted one
 * active file at a time, shared folder/album pictures are only hidden for the
 * track in this browser, cached copies and the overview indices are cleaned,
 * late online searches and wantCover responses are discarded, failures keep
 * the shown cover/status, and neighbours and lyrics keep working.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed } from 'vue'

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
type ConnectionModule = typeof import('../../src/stores/connection')
type EnrichmentModule = typeof import('../../src/stores/enrichment')
type CoverActionsModule = typeof import('../../src/cardmode/coverActions')
type MediaSyncModule = typeof import('../../src/cardmode/mediaSync')
type HostStateModule = typeof import('../../src/stores/hostState')
type MediaLookupModule = typeof import('../../src/lib/mediaLookup')

let address: AddressModule
let client: ClientModule
let connection: ConnectionModule
let enrichment: EnrichmentModule
let coverActions: CoverActionsModule
let mediaSync: MediaSyncModule
let hostState: HostStateModule
let mediaLookup: MediaLookupModule

async function loadModules(): Promise<void> {
  vi.resetModules()
  address = await import('../../src/gateway/address')
  client = await import('../../src/cardmode/client')
  connection = await import('../../src/stores/connection')
  enrichment = await import('../../src/stores/enrichment')
  coverActions = await import('../../src/cardmode/coverActions')
  mediaSync = await import('../../src/cardmode/mediaSync')
  hostState = await import('../../src/stores/hostState')
  mediaLookup = await import('../../src/lib/mediaLookup')
}

const LOOKUP_KEY = 'fiio-disc-host.media-lookup.v1'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9])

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

function be32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

function syncsafe(value: number): number[] {
  return [(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]
}

/** A minimal ID3v2.3 MP3 head with an APIC JPEG cover. */
function mp3WithCover(jpeg: Uint8Array = JPEG): Uint8Array {
  const text = new TextEncoder()
  const titleBody = [3, ...text.encode('Covered'), 0]
  const titleFrame = [...text.encode('TIT2'), ...be32(titleBody.length), 0, 0, ...titleBody]
  const apicBody = [0, ...text.encode('image/jpeg'), 0, 3, 0, ...jpeg]
  const apicFrame = [...text.encode('APIC'), ...be32(apicBody.length), 0, 0, ...apicBody]
  const payload = [...titleFrame, ...apicFrame]
  return Uint8Array.from([...text.encode('ID3'), 3, 0, 0, ...syncsafe(payload.length), ...payload])
}

interface FakeFile {
  data: Uint8Array
  mtime: number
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

class FakeHost {
  files = new Map<string, FakeFile>()
  dirs = new Set<string>(['/'])
  requests: Array<{ path: string; query: string; method: string }> = []
  deleteStatus = 204
  putStatus = 201
  getGates = new Map<string, Gate>()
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

  removeFile(path: string): void {
    this.files.delete(path)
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

  deletes(): string[] {
    return this.requests
      .filter((r) => r.method === 'DELETE' && r.path.startsWith('/files'))
      .map((r) => r.path.slice('/files'.length))
  }

  puts(): string[] {
    return this.requests
      .filter((r) => r.method === 'PUT' && r.path.startsWith('/files'))
      .map((r) => r.path.slice('/files'.length))
  }

  async fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    await Promise.resolve()
    const raw = input instanceof Request ? input.url : String(input)
    const url = new URL(raw, 'http://card.local')
    const path = decodeURIComponent(url.pathname)
    const method = init.method ?? 'GET'
    this.requests.push({ path, query: url.search, method })

    if (path === '/api/manifest') {
      return new Response(JSON.stringify(this.manifest()), { status: 200 })
    }
    if (path === '/api/library/status') return new Response('no', { status: 404 })
    if (!path.startsWith('/files')) return new Response('not found', { status: 404 })
    const cardPath = path.slice('/files'.length) || '/'
    if (url.searchParams.get('list') === '1') {
      const folder = cardPath === '/' ? '/' : cardPath.replace(/\/$/, '')
      if (!this.dirs.has(folder)) return new Response('missing', { status: 404 })
      return Response.json({ entries: this.listing(folder) }, { headers: { ETag: `"list-${folder}"` } })
    }
    if (method === 'DELETE') {
      if (this.deleteStatus >= 400) return new Response(null, { status: this.deleteStatus })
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
      const body: BodyInit | null | undefined = init.body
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
    const getGate = this.getGates.get(cardPath)
    if (getGate) {
      getGate.started()
      await getGate.wait
      this.getGates.delete(cardPath)
    }
    const headers = new Headers(init.headers)
    const range = headers.get('Range')
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range)
      if (!match) return new Response('bad', { status: 400 })
      const start = Number(match[1])
      const end = match[2] ? Math.min(Number(match[2]), file.data.length - 1) : file.data.length - 1
      return new Response(new Uint8Array(file.data.slice(start, end + 1)), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${file.data.length}` },
      })
    }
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

async function setup(files: Record<string, Uint8Array | string>, connectMedia = false): Promise<void> {
  host = new FakeHost()
  for (const [path, data] of Object.entries(files)) host.addFile(path, data)
  externalFetch = () => Promise.resolve(new Response('not found', { status: 404 }))
  installFetcher()
  address.installCardTransport({
    fetch: client.cardFetch,
    audioUrl: client.cardAudioUrl,
    coverUrl: client.cardCoverUrl,
  })
  if (connectMedia) await connection.probeGateway()
  await client.ensureScan(true)
}

async function waitFor(check: () => boolean, tries = 80): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('timed out waiting for condition')
}

const flush = async (ticks = 4): Promise<void> => {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(async () => {
  localStorage.removeItem(LOOKUP_KEY)
  idbMock.store.clear()
  vi.clearAllMocks()
  await loadModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
  address.installCardTransport(null)
})

describe('media lookup status compatibility', () => {
  it('keeps ok/miss and lyrics behaviour while making removed permanent in this browser', () => {
    expect(mediaLookup.shouldLookupMedia('cover', '/a.wav')).toBe(true)
    mediaLookup.recordLookup('cover', '/a.wav', 'ok')
    expect(mediaLookup.shouldLookupMedia('cover', '/a.wav')).toBe(false)
    expect(mediaLookup.shouldLookupMedia('lyrics', '/a.wav')).toBe(true)
    mediaLookup.recordLookup('lyrics', '/a.wav', 'miss')
    expect(mediaLookup.shouldLookupMedia('lyrics', '/a.wav')).toBe(false)
    mediaLookup.recordLookup('cover', '/b.wav', 'removed')
    expect(mediaLookup.isCoverRemoved('/b.wav')).toBe(true)
    expect(mediaLookup.shouldLookupMedia('cover', '/b.wav')).toBe(false)
    expect(mediaLookup.shouldLookupMedia('cover', '/b.wav', true)).toBe(true)
    // A failed restore must not replace removed with miss.
    mediaLookup.recordCoverMissUnlessRemoved('/b.wav')
    expect(mediaLookup.isCoverRemoved('/b.wav')).toBe(true)
    mediaLookup.recordLookup('lyrics', '/b.wav', 'ok')
    expect(mediaLookup.shouldLookupMedia('lyrics', '/b.wav')).toBe(false)
    mediaLookup.clearCoverRemoved('/b.wav')
    expect(mediaLookup.isCoverRemoved('/b.wav')).toBe(false)
    expect(mediaLookup.shouldLookupMedia('cover', '/b.wav')).toBe(true)
  })
})

describe('removeTrackCover', () => {
  it('deletes only the active private stem sidecar, syncs caches/snapshot and keeps lyrics', async () => {
    const track = '/Music/Song.wav'
    await setup({
      [track]: wavBytes(),
      '/Music/Song.jpg': JPEG,
      '/Music/Song.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      '/Music/Song.lrc': '[00:01.00]Hello\n',
    })
    mediaLookup.recordLookup('lyrics', track, 'ok')
    await enrichment.setCustomCover({ path: track, album: 'Album', artist: 'Artist' }, imageBlob())
    const missesBefore = enrichment.enrichment.coverMisses

    const cover = await client.cardFetch(`/api/media/cover${track}`)
    expect(cover.status).toBe(200)
    const url = client.cardCoverUrl(track)
    expect(url).not.toBe('')
    const revoke = vi.spyOn(URL, 'revokeObjectURL')

    const plan = await coverActions.planCoverRemoval({ path: track, album: 'Album', artist: 'Artist' })
    expect(plan).toEqual({
      action: 'delete',
      source: 'sidecar',
      path: '/Music/Song.jpg',
      shared: false,
      memberPath: null,
    })
    const result = await coverActions.removeTrackCover(
      { path: track, album: 'Album', artist: 'Artist' },
      { expected: plan },
    )
    expect(result.outcome).toBe('deleted')
    expect(host.deletes()).toEqual(['/Music/Song.jpg'])
    expect(host.puts()).toEqual([])
    expect(host.files.has('/Music/Song.jpg')).toBe(false)
    // The other active stem cover and the lyrics are not touched.
    expect(host.files.has('/Music/Song.png')).toBe(true)
    expect(host.files.has('/Music/Song.lrc')).toBe(true)

    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    expect(mediaLookup.shouldLookupMedia('cover', track)).toBe(false)
    expect(mediaLookup.shouldLookupMedia('lyrics', track)).toBe(false)
    expect(revoke).toHaveBeenCalledWith(url)
    expect(client.cardCoverUrl(track)).toBe('')
    expect((await client.cardFetch(`/api/media/cover${track}`)).status).toBe(204)
    expect((await client.cardFetch(`/api/media/lyrics${track}`)).status).toBe(200)
    expect(await (await client.cardFetch(`/api/media/lyrics${track}`)).text()).toBe('[00:01.00]Hello\n')

    expect(enrichment.enrichment.covers[track]).toBeUndefined()
    expect(enrichment.enrichment.albumCovers.Album).toBeUndefined()
    expect(enrichment.enrichment.scopedCovers[JSON.stringify(['Album', 'Artist'])]).toBeUndefined()
    expect(idbMock.cacheDelete).toHaveBeenCalledWith(`cover:v3:${track}`)
    expect(enrichment.enrichment.coverMisses).toBe(missesBefore + 1)
    const noCover = idbMock.store.get('enrichment:no-cover:v4') as Record<string, number>
    expect(noCover[track]).toBeTypeOf('number')
    expect(noCover[JSON.stringify(['Album'])]).toBeTypeOf('number')

    const snapshot = idbMock.store.get('cardmode:snapshot:v4') as {
      paths: string[]
      tracks: Array<{ path: string; hasCover: boolean }>
    }
    expect(snapshot.paths).not.toContain('/Music/Song.jpg')
    expect(snapshot.paths).toContain('/Music/Song.png')
    expect(snapshot.paths).toContain('/Music/Song.lrc')
    expect(snapshot.tracks.find((item) => item.path === track)?.hasCover).toBe(false)
    // The cached index (cardPaths) reads the next active sidecar, not the deleted one.
    expect(await client.resolveCardCover(track)).toEqual({
      source: 'sidecar',
      path: '/Music/Song.png',
      shared: false,
    })
    expect(await coverActions.planCoverRemoval({ path: track, album: 'Album', artist: 'Artist' })).toMatchObject({
      action: 'delete',
      path: '/Music/Song.png',
    })
  })

  it('keeps the UI and status when DELETE fails', async () => {
    const track = '/Music/Fail.wav'
    await setup({ [track]: wavBytes(), '/Music/Fail.jpg': JPEG })
    host.deleteStatus = 500
    await enrichment.setCustomCover({ path: track, album: 'Album', artist: 'Artist' }, imageBlob())
    mediaLookup.recordLookup('cover', track, 'ok')
    const before = enrichment.enrichment.covers[track]
    const plan = await coverActions.planCoverRemoval({ path: track, album: 'Album', artist: 'Artist' })
    expect(plan.action).toBe('delete')
    const result = await coverActions.removeTrackCover(
      { path: track, album: 'Album', artist: 'Artist' },
      { expected: plan },
    )
    expect(result.outcome).toBe('failed')
    expect(host.deletes()).toEqual(['/Music/Fail.jpg'])
    expect(host.files.has('/Music/Fail.jpg')).toBe(true)
    expect(mediaLookup.isCoverRemoved(track)).toBe(false)
    expect(mediaLookup.lookupRecord('cover', track)?.status).toBe('ok')
    expect(enrichment.enrichment.covers[track]).toBe(before)
    expect(client.cardCoverUrl(track)).not.toBe('')
    const snapshot = idbMock.store.get('cardmode:snapshot:v4') as { paths: string[] } | undefined
    if (snapshot) expect(snapshot.paths).toContain('/Music/Fail.jpg')
  })

  it('cancels after a confirmation when the source or path changed', async () => {
    const track = '/Music/Change.wav'
    await setup({ [track]: wavBytes(), '/Music/Change.jpg': JPEG })
    const plan = await coverActions.planCoverRemoval({ path: track })
    expect(plan).toMatchObject({ action: 'delete', path: '/Music/Change.jpg' })
    host.removeFile('/Music/Change.jpg')
    host.addFile('/Music/Change.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    const cancelled = await coverActions.removeTrackCover(
      { path: track },
      { expected: plan, readFolder: (folder) => readFolderFromHost(folder) },
    )
    expect(cancelled.outcome).toBe('cancelled')
    expect(host.deletes()).toEqual([])
    expect(host.files.has('/Music/Change.png')).toBe(true)
    expect(mediaLookup.isCoverRemoved(track)).toBe(false)
    // Confirming the fresh plan deletes the newly active file.
    const fresh = await coverActions.planCoverRemoval({ path: track })
    expect(fresh).toMatchObject({ action: 'delete', path: '/Music/Change.png' })
    const removed = await coverActions.removeTrackCover({ path: track }, { expected: fresh })
    expect(removed.outcome).toBe('deleted')
    expect(host.deletes()).toEqual(['/Music/Change.png'])
  })

  it('hides a shared folder cover without DELETE and preserves album, neighbours and reload', async () => {
    const a = '/Music/Album/01.wav'
    const b = '/Music/Album/02.wav'
    await setup({ [a]: wavBytes(), [b]: wavBytes(), '/Music/Album/folder.jpg': JPEG }, true)
    await enrichment.loadEnrichment()
    const album = { title: 'Album', trackArtists: ['Artist'], paths: { '': a, Artist: a } }

    enrichment.coverFor({ path: a, album: 'Album', artist: 'Artist' })
    await waitFor(() => Boolean(enrichment.enrichment.covers[a]))
    const blob = enrichment.coverFor({ path: b, album: 'Album', artist: 'Artist' })
    expect(blob).not.toBeNull()
    expect(blob).toBe(enrichment.enrichment.covers[a])
    expect(enrichment.albumCover(album, 'Artist')).not.toBeNull()
    await client.cardFetch(`/api/media/cover${a}`)
    expect(client.cardCoverUrl(b)).toBe('/files/Music/Album/folder.jpg')

    const plan = await coverActions.planCoverRemoval({ path: a, album: 'Album', artist: 'Artist' })
    expect(plan).toEqual({
      action: 'hide',
      source: 'sidecar',
      path: '/Music/Album/folder.jpg',
      shared: true,
      memberPath: null,
    })
    const result = await coverActions.removeTrackCover(
      { path: a, album: 'Album', artist: 'Artist' },
      { expected: plan },
    )
    expect(result.outcome).toBe('hidden')
    expect(host.deletes()).toEqual([])
    expect(host.files.has('/Music/Album/folder.jpg')).toBe(true)
    expect(mediaLookup.isCoverRemoved(a)).toBe(true)
    expect(mediaLookup.isCoverRemoved(b)).toBe(false)
    expect(enrichment.coverFor({ path: a, album: 'Album', artist: 'Artist' })).toBeNull()
    expect(enrichment.coverFor({ path: b, album: 'Album', artist: 'Artist' })).toBe(blob)
    expect(enrichment.albumCover(album, 'Artist')).toBe(blob)
    expect(client.cardCoverUrl(a)).toBe('')
    expect(client.cardCoverUrl(b)).toBe('/files/Music/Album/folder.jpg')
    expect((await client.cardFetch(`/api/media/cover${b}`)).status).toBe(200)
    expect((await client.cardFetch(`/api/media/cover${a}`)).status).toBe(204)

    // Reload: removed survives in localStorage; neighbour/album still see the shared file.
    await loadModules()
    installFetcher()
    address.installCardTransport({
      fetch: client.cardFetch,
      audioUrl: client.cardAudioUrl,
      coverUrl: client.cardCoverUrl,
    })
    await connection.probeGateway()
    await client.ensureScan(true)
    await enrichment.loadEnrichment()
    expect(mediaLookup.isCoverRemoved(a)).toBe(true)
    expect(enrichment.coverFor({ path: a, album: 'Album', artist: 'Artist' })).toBeNull()
    expect(enrichment.coverFor({ path: b, album: 'Album', artist: 'Artist' })).not.toBeNull()
    expect(
      enrichment.albumCover({ title: 'Album', trackArtists: ['Artist'], paths: { '': a } }, 'Artist'),
    ).not.toBeNull()
    expect(client.cardCoverUrl(a)).toBe('')
    expect((await client.cardFetch(`/api/media/cover${a}`)).status).toBe(204)
  })

  it('hides an inherited album picture without deleting the member file', async () => {
    const member = '/Music/Album/CD1/01.wav'
    const inherited = '/Music/Album/CD2/02.wav'
    await setup({ [member]: wavBytes(), [inherited]: wavBytes(), '/Music/Album/CD1/folder.jpg': JPEG }, true)
    await enrichment.setCustomCover({ path: member, album: 'Album', artist: 'Artist' }, imageBlob())
    const blob = enrichment.enrichment.covers[member]
    const plan = await coverActions.planCoverRemoval({ path: inherited, album: 'Album', artist: 'Artist' })
    expect(plan).toEqual({
      action: 'hide',
      source: 'album',
      path: null,
      shared: false,
      memberPath: member,
    })
    const result = await coverActions.removeTrackCover(
      { path: inherited, album: 'Album', artist: 'Artist' },
      { expected: plan },
    )
    expect(result.outcome).toBe('hidden')
    expect(host.deletes()).toEqual([])
    expect(enrichment.enrichment.covers[member]).toBe(blob)
    expect(enrichment.enrichment.albumCovers.Album).toBe(member)
    expect(enrichment.coverFor({ path: inherited, album: 'Album', artist: 'Artist' })).toBeNull()
    expect(enrichment.coverFor({ path: member, album: 'Album', artist: 'Artist' })).toBe(blob)
  })

  it('forgets only the cached copy and saves the three indices', async () => {
    const a = '/Music/Cached/01.wav'
    const c = '/Music/Other/03.wav'
    await setup({ [a]: wavBytes(), [c]: wavBytes() })
    await enrichment.setCustomCover({ path: a, album: 'First', artist: 'One' }, imageBlob())
    await enrichment.setCustomCover({ path: c, album: 'Second', artist: 'Two' }, imageBlob())
    const missesBefore = enrichment.enrichment.coverMisses

    const plan = await coverActions.planCoverRemoval({ path: a, album: 'First', artist: 'One' })
    expect(plan).toEqual({
      action: 'forget',
      source: 'cached',
      path: null,
      shared: false,
      memberPath: null,
    })
    const result = await coverActions.removeTrackCover({ path: a, album: 'First', artist: 'One' }, { expected: plan })
    expect(result.outcome).toBe('forgotten')
    expect(host.deletes()).toEqual([])
    expect(host.puts()).toEqual([])
    expect(mediaLookup.isCoverRemoved(a)).toBe(true)
    expect(enrichment.enrichment.covers[a]).toBeUndefined()
    expect(enrichment.enrichment.covers[c]).toBeDefined()
    expect(enrichment.enrichment.albumCovers.First).toBeUndefined()
    expect(enrichment.enrichment.albumCovers.Second).toBe(c)
    expect(enrichment.enrichment.scopedCovers[JSON.stringify(['First', 'One'])]).toBeUndefined()
    expect(enrichment.enrichment.scopedCovers[JSON.stringify(['Second', 'Two'])]).toBe(c)
    expect(enrichment.enrichment.coverMisses).toBe(missesBefore + 1)
    expect(idbMock.cacheDelete).toHaveBeenCalledWith(`cover:v3:${a}`)
    expect(idbMock.store.has(`cover:v3:${a}`)).toBe(false)
    expect(idbMock.store.has(`cover:v3:${c}`)).toBe(true)
    const albums = idbMock.store.get('enrichment:album-covers') as Record<string, string>
    const scoped = idbMock.store.get('enrichment:scoped-album-covers') as Record<string, string>
    const noCover = idbMock.store.get('enrichment:no-cover:v4') as Record<string, number>
    expect(albums.Second).toBe(c)
    expect(albums.First).toBeUndefined()
    expect(scoped[JSON.stringify(['Second', 'Two'])]).toBe(c)
    expect(scoped[JSON.stringify(['First', 'One'])]).toBeUndefined()
    expect(noCover[a]).toBeTypeOf('number')
    expect(noCover[JSON.stringify(['First'])]).toBeTypeOf('number')
    expect(noCover[JSON.stringify(['First', 'One'])]).toBeTypeOf('number')
  })

  it('leaves embedded art available read-only and keeps its embedded cache', async () => {
    const track = '/Music/Embedded.mp3'
    await setup({ [track]: mp3WithCover() })
    const cover = await client.cardFetch(`/api/media/cover${track}`)
    expect(cover.status).toBe(200)
    const keysBefore = [...idbMock.store.keys()].filter((key) => key.startsWith('cardmode:cover:v3:'))
    expect(keysBefore.length).toBe(1)
    const plan = await coverActions.planCoverRemoval({ path: track })
    expect(plan).toEqual({
      action: 'embedded',
      source: 'embedded',
      path: null,
      shared: false,
      memberPath: null,
    })
    const result = await coverActions.removeTrackCover({ path: track }, { expected: plan })
    expect(result.outcome).toBe('embedded')
    expect(host.deletes()).toEqual([])
    expect(mediaLookup.isCoverRemoved(track)).toBe(false)
    expect([...idbMock.store.keys()].filter((key) => key.startsWith('cardmode:cover:v3:'))).toEqual(keysBefore)
    expect((await client.cardFetch(`/api/media/cover${track}`)).status).toBe(200)
  })

  it('serializes a sidecar write and delete by destination path', async () => {
    const track = '/Music/Serial.wav'
    await setup({ [track]: wavBytes(), '/Music/Serial.jpg': JPEG })
    const gate = makeGate()
    host.putGates.set('/Music/Serial.jpg', gate.gate)
    const save = hostState.saveCoverSidecar(track, imageBlob(), true)
    await gate.started
    const plan = await coverActions.planCoverRemoval({ path: track })
    const remove = coverActions.removeTrackCover({ path: track }, { expected: plan })
    await flush(6)
    // The delete waits for the write on the same destination path.
    expect(host.deletes()).toEqual([])
    gate.release()
    expect(await save).toBe(true)
    expect((await remove).outcome).toBe('deleted')
    expect(
      host.requests
        .filter((r) => r.path.startsWith('/files') && (r.method === 'PUT' || r.method === 'DELETE'))
        .map((r) => r.method),
    ).toEqual(['PUT', 'DELETE'])
    expect(host.deletes()).toEqual(['/Music/Serial.jpg'])
  })

  it('clears removed on a successful manual upload/restore and leaves it on failure', async () => {
    const track = '/Music/Upload.wav'
    await setup({ [track]: wavBytes() })
    mediaLookup.markCoverRemoved(track)
    host.putStatus = 500
    expect(await hostState.saveCoverSidecar(track, imageBlob(), true)).toBe(false)
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    host.putStatus = 201
    expect(await hostState.saveCoverSidecar(track, imageBlob(), true)).toBe(true)
    expect(mediaLookup.isCoverRemoved(track)).toBe(false)
    expect(host.files.has('/Music/Upload.jpg')).toBe(true)

    mediaLookup.markCoverRemoved(track)
    await enrichment.setCustomCover({ path: track, album: 'Album', artist: 'Artist' }, imageBlob())
    expect(mediaLookup.isCoverRemoved(track)).toBe(false)
  })

  it('clears removed only for the restored scope after an actual album cover read', async () => {
    const a = '/Music/Album/01.wav'
    const b = '/Music/Album/02.wav'
    await setup({ [a]: wavBytes(), [b]: wavBytes(), '/Music/Album/folder.jpg': JPEG }, true)
    mediaLookup.markCoverRemoved(a)
    mediaLookup.markCoverRemoved(b)
    await enrichment.recheckAlbumCover(
      { title: 'Album', trackArtists: ['Artist', 'Other'], paths: { Artist: a, Other: b } },
      'Artist',
    )
    expect(mediaLookup.isCoverRemoved(a)).toBe(false)
    expect(mediaLookup.isCoverRemoved(b)).toBe(true)
    expect(enrichment.enrichment.covers[a]).toBeDefined()
    expect(enrichment.enrichment.scopedCovers[JSON.stringify(['Album', 'Artist'])]).toBe(a)
  })

  it('keeps removed when an album cover restore finds no picture', async () => {
    const track = '/Music/Album/03.wav'
    await setup({ [track]: wavBytes() }, true)
    mediaLookup.markCoverRemoved(track)
    await enrichment.recheckAlbumCover(
      { title: 'Album', trackArtists: ['Artist'], paths: { '': track, Artist: track } },
      'Artist',
    )
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    expect(enrichment.enrichment.covers[track]).toBeUndefined()
  })

  it('invalidates a queued album wantCover before forgetCover awaits IndexedDB', async () => {
    const a = '/Music/Cached/01.wav'
    await setup({ [a]: wavBytes(), '/Music/Cached/folder.jpg': JPEG }, true)
    await enrichment.setCustomCover({ path: a, album: 'Other', artist: 'One' }, imageBlob())
    const missesBefore = enrichment.enrichment.coverMisses
    const fetchGate = makeGate()
    host.getGates.set('/Music/Cached/folder.jpg', fetchGate.gate)
    // The Target album has no association yet, so it queues a media read for a
    // under the album key (key !== path), held on the shared sidecar fetch.
    enrichment.albumCover({ title: 'Target', trackArtists: ['One'], paths: { '': a } }, 'One')
    await fetchGate.started
    const deleteGate = makeGate()
    let markDeleteStarted!: () => void
    const deleteStarted = new Promise<void>((resolve) => {
      markDeleteStarted = resolve
    })
    idbMock.cacheDelete.mockImplementationOnce(async (key: string) => {
      markDeleteStarted()
      await deleteGate.gate.wait
      idbMock.store.delete(key)
    })
    const emptyFolder = () => Promise.resolve({ entries: [], legacy: false, etag: null })
    const removal = coverActions.removeTrackCover(
      { path: a, album: 'Other', artist: 'One' },
      { readFolder: emptyFolder },
    )
    await deleteStarted
    fetchGate.release()
    await flush(30)
    deleteGate.release()
    expect((await removal).outcome).toBe('forgotten')
    expect(enrichment.enrichment.covers[a]).toBeUndefined()
    expect(enrichment.enrichment.albumCovers.Target).toBeUndefined()
    expect(enrichment.enrichment.scopedCovers[JSON.stringify(['Target', 'One'])]).toBeUndefined()
    expect(idbMock.store.has(`cover:v3:${a}`)).toBe(false)
    expect(enrichment.enrichment.coverMisses).toBe(missesBefore + 1)
  })
})

describe('cover removal reactivity', () => {
  it('updates coverFor dependents immediately when a cover is hidden and restored', async () => {
    const a = '/Music/React/01.wav'
    const b = '/Music/React/02.wav'
    await setup({ [a]: wavBytes(), [b]: wavBytes(), '/Music/React/folder.jpg': JPEG }, true)
    await enrichment.loadEnrichment()
    const trackA = { path: a, album: 'React', artist: 'Artist' }
    const trackB = { path: b, album: 'React', artist: 'Artist' }
    enrichment.coverFor(trackA)
    await waitFor(() => Boolean(enrichment.enrichment.covers[a]))
    const shownA = computed(() => enrichment.coverFor(trackA))
    const shownB = computed(() => enrichment.coverFor(trackB))
    expect(shownA.value).not.toBeNull()
    expect(shownB.value).not.toBeNull()

    const plan = await coverActions.planCoverRemoval(trackA)
    expect(plan.action).toBe('hide')
    expect((await coverActions.removeTrackCover(trackA, { expected: plan })).outcome).toBe('hidden')
    expect(shownA.value).toBeNull()
    expect(shownB.value).not.toBeNull()

    await enrichment.setCustomCover(trackA, imageBlob())
    expect(shownA.value).not.toBeNull()
    expect(shownB.value).not.toBeNull()
  })
})

describe('path-only cover links', () => {
  it('drops an album association left by a late wantCover when the track gets its own cover', async () => {
    const track = '/Music/Album/Song.wav'
    const neighbour = '/Music/Other/Other.wav'
    await setup(
      {
        [track]: wavBytes(),
        [neighbour]: wavBytes(),
        '/Music/Album/folder.jpg': JPEG,
      },
      true,
    )
    const trackInfo = { path: track, album: 'Album', artist: 'Artist' }
    const neighbourInfo = { path: neighbour, album: 'Album', artist: 'Artist' }
    expect(enrichment.coverFor(trackInfo)).toBeNull()
    await waitFor(() => Boolean(enrichment.enrichment.covers[track]))
    expect(enrichment.enrichment.albumCovers.Album).toBe(track)
    expect(enrichment.enrichment.scopedCovers[JSON.stringify(['Album', 'Artist'])]).toBe(track)

    const own = imageBlob(new Uint8Array([...JPEG, 9, 9]))
    await enrichment.setPathCover(track, own)

    expect(enrichment.enrichment.covers[track]).toBe(own)
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(idbMock.store.get('enrichment:album-covers')).toEqual({})
    expect(idbMock.store.get('enrichment:scoped-album-covers')).toEqual({})
    expect(enrichment.coverFor(neighbourInfo)).toBeNull()

    vi.resetModules()
    enrichment = await import('../../src/stores/enrichment')
    await enrichment.loadEnrichment()
    expect(enrichment.enrichment.covers[track]).toBeDefined()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.coverFor(neighbourInfo)).toBeNull()
  })

  it('drops links from a wantCover that persists while setPathCover unlinks them', async () => {
    const track = '/Music/Race/Song.wav'
    const neighbour = '/Music/Race/Other.wav'
    await setup(
      {
        [track]: wavBytes(),
        [neighbour]: wavBytes(),
        '/Music/Race/folder.jpg': JPEG,
      },
      true,
    )
    const trackInfo = { path: track, album: 'Race', artist: 'Artist' }
    const neighbourInfo = { path: neighbour, album: 'Race', artist: 'Artist' }
    const gate = makeGate()
    let gated = false
    const defaultSet = idbMock.cacheSet.getMockImplementation()
    idbMock.cacheSet.mockImplementation(async (key: string, value: unknown) => {
      if (!gated && key === 'enrichment:scoped-album-covers') {
        gated = true
        gate.gate.started()
        await gate.gate.wait
      }
      idbMock.store.set(key, value)
    })
    try {
      expect(enrichment.coverFor(trackInfo)).toBeNull()
      await gate.started
      expect(enrichment.enrichment.scopedCovers[JSON.stringify(['Race', 'Artist'])]).toBe(track)

      const own = imageBlob(new Uint8Array([...JPEG, 7, 7]))
      const pathCover = enrichment.setPathCover(track, own)
      gate.release()
      await pathCover
      await flush(10)

      expect(enrichment.enrichment.covers[track]).toBe(own)
      expect(enrichment.enrichment.albumCovers).toEqual({})
      expect(enrichment.enrichment.scopedCovers).toEqual({})
      expect(idbMock.store.get('enrichment:album-covers')).toEqual({})
      expect(idbMock.store.get('enrichment:scoped-album-covers')).toEqual({})
      expect(enrichment.coverFor(neighbourInfo)).toBeNull()
    } finally {
      if (defaultSet) idbMock.cacheSet.mockImplementation(defaultSet)
    }
  })

  it('keeps other album and scoped associations when a path-only cover unlinks the track', async () => {
    const track = '/Music/Album/Song.wav'
    const other = '/Music/Other/Other.wav'
    await setup({ [track]: wavBytes(), [other]: wavBytes() }, true)
    const trackInfo = { path: track, album: 'Album', artist: 'Artist' }
    const otherInfo = { path: other, album: 'Other', artist: 'OtherArtist' }
    await enrichment.setCustomCover(trackInfo, imageBlob(new Uint8Array([...JPEG, 3, 3])))
    await enrichment.setCustomCover(otherInfo, imageBlob(new Uint8Array([...JPEG, 5, 5])))
    const trackScope = JSON.stringify(['Album', 'Artist'])
    const otherScope = JSON.stringify(['Other', 'OtherArtist'])
    expect(enrichment.enrichment.albumCovers).toEqual({ Album: track, Other: other })
    expect(enrichment.enrichment.scopedCovers).toEqual({ [trackScope]: track, [otherScope]: other })
    expect(idbMock.store.get('enrichment:album-covers')).toEqual({ Album: track, Other: other })
    expect(idbMock.store.get('enrichment:scoped-album-covers')).toEqual({
      [trackScope]: track,
      [otherScope]: other,
    })

    const own = imageBlob(new Uint8Array([...JPEG, 9, 9]))
    await enrichment.setPathCover(track, own)

    expect(enrichment.enrichment.covers[track]).toBe(own)
    expect(enrichment.enrichment.albumCovers).toEqual({ Other: other })
    expect(enrichment.enrichment.scopedCovers).toEqual({ [otherScope]: other })
    expect(idbMock.store.get('enrichment:album-covers')).toEqual({ Other: other })
    expect(idbMock.store.get('enrichment:scoped-album-covers')).toEqual({ [otherScope]: other })
    expect(enrichment.coverFor(otherInfo)).not.toBeNull()
  })

  it('keeps a restored path-only cover from linking to its album during a cover read', async () => {
    const track = '/Music/RestoreRace/Song.wav'
    const neighbour = '/Music/RestoreRace/Other.wav'
    await setup(
      {
        [track]: wavBytes(),
        [neighbour]: wavBytes(),
        '/Music/RestoreRace/Song.jpg': JPEG,
      },
      true,
    )
    const persisted = imageBlob(new Uint8Array([...JPEG, 11, 11]))
    idbMock.store.set('enrichment:track-covers', [track])
    idbMock.store.set(`cover:v3:${track}`, persisted)
    const restoreGate = makeGate()
    let restoreStarted!: () => void
    const restoreStartedPromise = new Promise<void>((resolve) => {
      restoreStarted = resolve
    })
    const defaultGet = idbMock.cacheGet.getMockImplementation()
    idbMock.cacheGet.mockImplementation(async (key: string) => {
      if (key === 'enrichment:track-covers') {
        restoreStarted()
        await restoreGate.gate.wait
      }
      return defaultGet?.(key)
    })
    const fetchGate = makeGate()
    host.getGates.set('/Music/RestoreRace/Song.jpg', fetchGate.gate)
    try {
      const trackInfo = { path: track, album: 'RestoreRace', artist: 'Artist' }
      const neighbourInfo = { path: neighbour, album: 'RestoreRace', artist: 'Artist' }
      const loading = enrichment.loadEnrichment()
      await restoreStartedPromise
      expect(enrichment.coverFor(trackInfo)).toBeNull()
      // Let the cover read finish before the stored path-only list is known.
      fetchGate.release()
      await flush(10)
      restoreGate.release()
      await loading
      await waitFor(() => Boolean(enrichment.enrichment.covers[track]))
      await flush(20)

      expect(enrichment.enrichment.covers[track]).toBeDefined()
      expect(enrichment.enrichment.albumCovers).toEqual({})
      expect(enrichment.enrichment.scopedCovers).toEqual({})
      expect(idbMock.store.get('enrichment:album-covers')).toBeUndefined()
      expect(idbMock.store.get('enrichment:scoped-album-covers')).toBeUndefined()
      expect(enrichment.coverFor(neighbourInfo)).toBeNull()
    } finally {
      if (defaultGet) idbMock.cacheGet.mockImplementation(defaultGet)
    }
  })
})

describe('private stem sidecar recovery', () => {
  it('recheckAlbumCover keeps a solo stem sidecar path-only and drops an earlier album link', async () => {
    const track = '/Music/Album/Song.wav'
    const neighbour = '/Music/Album/Other.wav'
    const solo = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6, 0xff, 0xd9])
    await setup(
      {
        [track]: wavBytes(),
        [neighbour]: wavBytes(),
        '/Music/Album/Song.jpg': solo,
      },
      true,
    )
    await enrichment.loadEnrichment()
    const info = { path: track, album: 'Album', artist: 'Artist' }
    const other = { path: neighbour, album: 'Album', artist: 'Artist' }
    const scope = JSON.stringify(['Album', 'Artist'])
    const prior = imageBlob(new Uint8Array([...JPEG, 1, 1]))
    await enrichment.setCustomCover({ path: track, album: 'Album', artist: 'Artist' }, prior)
    expect(enrichment.enrichment.albumCovers.Album).toBe(track)
    expect(enrichment.enrichment.scopedCovers[scope]).toBe(track)
    expect(enrichment.coverFor(other)).not.toBeNull()
    mediaLookup.markCoverRemoved(track)

    await enrichment.recheckAlbumCover({ title: 'Album', trackArtists: ['Artist'], paths: { Artist: track } }, 'Artist')

    const cover = enrichment.enrichment.covers[track]
    if (!cover) throw new Error('expected solo sidecar cover')
    expect(cover).toBeInstanceOf(Blob)
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(solo)
    expect(enrichment.coverFor(info)).not.toBeNull()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(idbMock.store.get('enrichment:album-covers')).toEqual({})
    expect(idbMock.store.get('enrichment:scoped-album-covers')).toEqual({})
    expect(idbMock.store.get('enrichment:track-covers')).toEqual([track])
    expect(idbMock.store.has(`cover:v3:${track}`)).toBe(true)
    const noCover = idbMock.store.get('enrichment:no-cover:v4') as Record<string, number>
    expect(noCover[track]).toBeUndefined()
    expect(noCover[scope]).toBeUndefined()
    expect(mediaLookup.isCoverRemoved(track)).toBe(false)
    expect(enrichment.enrichment.covers[neighbour]).toBeUndefined()
    expect(enrichment.coverFor(other)).toBeNull()

    vi.resetModules()
    enrichment = await import('../../src/stores/enrichment')
    await enrichment.loadEnrichment()
    expect(enrichment.enrichment.covers[track]).toBeDefined()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.coverFor(info)).not.toBeNull()
    expect(enrichment.coverFor(other)).toBeNull()
  })

  it('recheckAlbumCover keeps a solo stem sidecar path-only when the track is already track-only', async () => {
    const track = '/Music/Album/Song.wav'
    const neighbour = '/Music/Album/Other.wav'
    const solo = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 4, 3, 2, 0xff, 0xd9])
    await setup(
      {
        [track]: wavBytes(),
        [neighbour]: wavBytes(),
        '/Music/Album/Song.jpg': solo,
      },
      true,
    )
    const info = { path: track, album: 'Album', artist: 'Artist' }
    const other = { path: neighbour, album: 'Album', artist: 'Artist' }
    await enrichment.setPathCover(track, imageBlob(new Uint8Array([...JPEG, 2, 2])))
    expect(idbMock.store.get('enrichment:track-covers')).toEqual([track])

    await enrichment.recheckAlbumCover({ title: 'Album', trackArtists: ['Artist'], paths: { Artist: track } }, 'Artist')

    const cover = enrichment.enrichment.covers[track]
    if (!cover) throw new Error('expected solo sidecar cover')
    expect(cover).toBeInstanceOf(Blob)
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(solo)
    expect(enrichment.coverFor(info)).not.toBeNull()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(idbMock.store.get('enrichment:track-covers')).toEqual([track])
    expect(enrichment.enrichment.covers[neighbour]).toBeUndefined()
    expect(enrichment.coverFor(other)).toBeNull()
  })

  it('restores a solo stem sidecar as path-only on a cold load without giving it to the album', async () => {
    const track = '/Music/Album/Song.wav'
    const neighbour = '/Music/Album/Other.wav'
    await setup(
      {
        [track]: wavBytes(),
        [neighbour]: wavBytes(),
        '/Music/Album/Song.jpg': JPEG,
      },
      true,
    )
    await enrichment.loadEnrichment()
    const info = { path: track, album: 'Album', artist: 'Artist' }
    const other = { path: neighbour, album: 'Album', artist: 'Artist' }
    expect(enrichment.coverFor(info)).toBeNull()
    await waitFor(() => Boolean(enrichment.enrichment.covers[track]))
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.enrichment.covers[neighbour]).toBeUndefined()
    expect(enrichment.coverFor(other)).toBeNull()
    await flush(10)
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.enrichment.covers[neighbour]).toBeUndefined()
    expect(idbMock.store.get('enrichment:track-covers')).toEqual([track])

    vi.resetModules()
    enrichment = await import('../../src/stores/enrichment')
    await enrichment.loadEnrichment()
    expect(enrichment.coverFor(info)).not.toBeNull()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.coverFor(other)).toBeNull()
  })
})

describe('removed status and late responses', () => {
  it('discards a late wantCover response after a removal and lets a neighbour fetch the shared file', async () => {
    const track = '/Music/Late.wav'
    const neighbour = '/Music/Neighbor.wav'
    await setup({ [track]: wavBytes(), [neighbour]: wavBytes(), '/Music/folder.jpg': JPEG }, true)
    const gate = makeGate()
    host.getGates.set('/Music/folder.jpg', gate.gate)
    expect(enrichment.coverFor({ path: track, album: null, artist: null })).toBeNull()
    await gate.started
    const result = await coverActions.removeTrackCover({ path: track })
    expect(result.outcome).toBe('hidden')
    gate.release()
    await flush(10)
    expect(enrichment.enrichment.covers[track]).toBeUndefined()
    expect(enrichment.enrichment.albumCovers).toEqual({})
    expect(enrichment.enrichment.scopedCovers).toEqual({})
    expect(enrichment.coverFor({ path: track, album: null, artist: null })).toBeNull()
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)

    const neighbourCover = enrichment.coverFor({ path: neighbour, album: null, artist: null })
    await waitFor(() => Boolean(enrichment.enrichment.covers[neighbour]))
    expect(enrichment.coverFor({ path: neighbour, album: null, artist: null })).not.toBeNull()
    expect(neighbourCover).toBeNull()
  })

  it('rolls back a late sidecar PUT after a removal and keeps removed', async () => {
    const track = '/Music/PutLate.wav'
    await setup({ [track]: wavBytes() })
    const putGate = makeGate()
    host.putGates.set('/Music/PutLate.jpg', putGate.gate)
    externalFetch = (url) => {
      if (url.includes('musicbrainz.org')) {
        return Promise.resolve(Response.json({ releases: [{ id: 'rel-1', title: 'Album' }] }))
      }
      if (url.includes('coverartarchive.org')) {
        return Promise.resolve(
          new Response(new Uint8Array(JPEG), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
        )
      }
      return Promise.resolve(new Response('', { status: 404 }))
    }
    const onCover = vi.fn()
    const lookup = mediaSync.lookupTrackMedia(
      { path: track, title: 'Song', artist: 'Artist', album: null, durationMs: 1000 },
      { force: true, onCover },
    )
    await putGate.started
    const removed = await coverActions.removeTrackCover({ path: track })
    expect(removed.outcome).toBe('hidden')
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    putGate.release()
    expect(await lookup).toEqual({ coverFound: false, lyricsFound: false })
    await flush(4)
    expect(host.puts()).toEqual(['/Music/PutLate.jpg'])
    expect(host.deletes()).toEqual(['/Music/PutLate.jpg'])
    expect(host.files.has('/Music/PutLate.jpg')).toBe(false)
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    expect(mediaLookup.lookupRecord('cover', track)?.status).toBe('removed')
    expect(enrichment.enrichment.covers[track]).toBeUndefined()
    expect(onCover).not.toHaveBeenCalled()
  })

  it('keeps the shared album picture reachable for neighbours when a member path is removed', async () => {
    const a = '/Music/Album/01.wav'
    const b = '/Music/Album/02.wav'
    await setup({ [a]: wavBytes(), [b]: wavBytes(), '/Music/Album/folder.jpg': JPEG }, true)
    mediaLookup.markCoverRemoved(a)
    const missesBefore = enrichment.enrichment.coverMisses
    const album = { title: 'Album', trackArtists: ['Artist'], paths: { '': a } }
    expect(enrichment.albumCover(album, 'Artist')).toBeNull()
    await flush(10)
    expect(enrichment.enrichment.coverMisses).toBe(missesBefore)
    const noCover = idbMock.store.get('enrichment:no-cover:v4') as Record<string, number> | undefined
    expect(noCover?.[JSON.stringify(['Album', 'Artist'])]).toBeUndefined()
    expect(enrichment.enrichment.covers[a]).toBeUndefined()

    expect(enrichment.coverFor({ path: b, album: 'Album', artist: 'Artist' })).toBeNull()
    await waitFor(() => Boolean(enrichment.enrichment.covers[b]))
    const blob = enrichment.coverFor({ path: b, album: 'Album', artist: 'Artist' })
    expect(blob).not.toBeNull()
    expect(enrichment.albumCover(album, 'Artist')).toBe(blob)
    expect(enrichment.enrichment.covers[a]).toBeUndefined()
    expect(client.cardCoverUrl(a)).toBe('')
    expect(client.cardCoverUrl(b)).not.toBe('')
    expect((await client.cardFetch(`/api/media/cover${b}`)).status).toBe(200)
  })

  it('discards a late online cover search and preserves removed on failed forced restore', async () => {
    const track = '/Music/Lookup.wav'
    await setup({ [track]: wavBytes() })
    const gate = makeGate()
    let externalCalls = 0
    externalFetch = (url) => {
      externalCalls++
      if (url.includes('musicbrainz.org')) {
        return Promise.resolve(Response.json({ releases: [{ id: 'rel-1', title: 'Album' }] }))
      }
      if (url.includes('coverartarchive.org')) {
        gate.gate.started()
        return gate.gate.wait.then(
          () => new Response(new Uint8Array(JPEG), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
        )
      }
      return Promise.resolve(new Response('', { status: 404 }))
    }
    const onCover = vi.fn()
    const lookup = mediaSync.lookupTrackMedia(
      { path: track, title: 'Song', artist: 'Artist', album: 'Album', durationMs: 1000 },
      { force: true, onCover },
    )
    await gate.started
    const removed = await coverActions.removeTrackCover({ path: track })
    expect(removed.outcome).toBe('hidden')
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    gate.release()
    expect(await lookup).toEqual({ coverFound: false, lyricsFound: false })
    expect(onCover).not.toHaveBeenCalled()
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    expect(host.puts()).toEqual([])
    expect(externalCalls).toBeGreaterThan(0)

    // Automatic lookup is skipped entirely while removed.
    const callsBefore = externalCalls
    expect(
      await mediaSync.lookupTrackMedia(
        { path: track, title: 'Song', artist: 'Artist', album: 'Album', durationMs: 1000 },
        { onCover },
      ),
    ).toEqual({ coverFound: false, lyricsFound: false })
    expect(externalCalls).toBe(callsBefore)

    // A forced restore that finds nothing keeps removed (no miss overwrite).
    externalFetch = () => Promise.resolve(new Response('', { status: 404 }))
    expect(
      await mediaSync.lookupTrackMedia(
        { path: track, title: 'Song', artist: 'Artist', album: 'Album', durationMs: 1000 },
        { force: true, onCover },
      ),
    ).toEqual({ coverFound: false, lyricsFound: false })
    expect(mediaLookup.isCoverRemoved(track)).toBe(true)
    expect(mediaLookup.lookupRecord('cover', track)?.status).toBe('removed')

    // A successful forced restore saves the sidecar and clears removed.
    externalFetch = (url) => {
      if (url.includes('musicbrainz.org')) {
        return Promise.resolve(Response.json({ releases: [{ id: 'rel-1', title: 'Album' }] }))
      }
      if (url.includes('coverartarchive.org')) {
        return Promise.resolve(
          new Response(new Uint8Array(JPEG), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
        )
      }
      return Promise.resolve(new Response('', { status: 404 }))
    }
    expect(
      await mediaSync.lookupTrackMedia(
        { path: track, title: 'Song', artist: 'Artist', album: 'Album', durationMs: 1000 },
        { force: true, onCover },
      ),
    ).toEqual({ coverFound: true, lyricsFound: false })
    expect(mediaLookup.isCoverRemoved(track)).toBe(false)
    expect(host.puts()).toEqual(['/Music/cover.jpg'])
    expect(onCover).toHaveBeenCalledTimes(1)
  })
})

/** Reads one folder's children from the fake host for an injected reader. */
function readFolderFromHost(folder: string) {
  const prefix = folder === '/' ? '/' : `${folder}/`
  const entries = host.entries().filter((entry) => {
    if (!entry.path.startsWith(prefix)) return false
    const rest = entry.path.slice(prefix.length)
    return rest.length > 0 && !rest.includes('/')
  })
  return Promise.resolve({ entries, legacy: false, etag: null })
}
