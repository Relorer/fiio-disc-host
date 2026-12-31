/**
 * Browser-side incremental indexing after Host file changes: only affected
 * parent listings are read, moves reuse metadata, sidecars/deletes update the
 * media routes, overlapping batches coalesce, edits during a scan are not
 * lost, USB writes force one manifest refresh, and HTTP writes never force a
 * card walk.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'

const usbMock = vi.hoisted(() => ({
  uploadUSB: vi.fn(),
  usbFallbackReason: vi.fn(() => null as string | null),
  readUSB: vi.fn(() => null),
}))
vi.mock('../../src/stores/usb', () => usbMock)

interface FakeFile {
  data: Uint8Array
  mtime: number
}

function wavBytes(samples = 1000): Uint8Array<ArrayBuffer> {
  const dataBytes = samples * 2
  const bytes = new Uint8Array(new ArrayBuffer(44 + dataBytes))
  const view = new DataView(bytes.buffer)
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i)
  }
  text(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 8000, true)
  view.setUint32(28, 16000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, dataBytes, true)
  return bytes
}

class FakeHost {
  files = new Map<string, FakeFile>()
  dirs = new Map<string, number>([['/', 1]])
  requests: Array<{ path: string; query: string; method: string; headers: Record<string, string> }> = []
  legacy = false
  revision = 1
  deviceId = 'dev-test'
  cardId = 'card-test'
  statePayload: unknown = {
    version: 1,
    settings: {},
    likes: [],
    playlists: [],
    updatedAt: 1,
  }

  private record(input: RequestInfo | URL, init: RequestInit = {}) {
    const raw = input instanceof Request ? input.url : String(input)
    const url = new URL(raw, 'http://card.local')
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value
    })
    this.requests.push({ path: url.pathname, query: url.search, method: init.method ?? 'GET', headers })
    return url
  }

  private ensureParent(path: string) {
    const idx = path.lastIndexOf('/')
    let parent = idx <= 0 ? '/' : path.slice(0, idx)
    const parts = parent.split('/').filter(Boolean)
    let acc = ''
    this.dirs.set('/', 1)
    for (const part of parts) {
      acc += `/${part}`
      if (!this.dirs.has(acc)) this.dirs.set(acc, 1)
    }
    parent = parent || '/'
    return parent
  }

  addDir(path: string, mtime = 100) {
    this.ensureParent(path)
    this.dirs.set(path, mtime)
  }

  addFile(path: string, data: Uint8Array, mtime = 100, bump = true) {
    this.ensureParent(path)
    this.files.set(path, { data, mtime })
    if (bump) this.revision++
  }

  delete(path: string, bump = true) {
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.files.delete(key)
    }
    for (const key of [...this.dirs.keys()]) {
      if (key !== '/' && (key === path || key.startsWith(`${path}/`))) this.dirs.delete(key)
    }
    if (bump) this.revision++
  }

  move(oldPath: string, newPath: string, bump = true) {
    for (const key of [...this.files.keys()]) {
      if (key === oldPath || key.startsWith(`${oldPath}/`)) {
        const file = this.files.get(key)
        if (file) this.files.set(newPath + key.slice(oldPath.length), file)
        this.files.delete(key)
      }
    }
    for (const key of [...this.dirs.keys()]) {
      if (key !== '/' && (key === oldPath || key.startsWith(`${oldPath}/`))) {
        const mtime = this.dirs.get(key) ?? 1
        this.dirs.set(newPath + key.slice(oldPath.length), mtime)
        this.dirs.delete(key)
      }
    }
    this.ensureParent(newPath)
    if (bump) this.revision++
  }

  entries() {
    const out = []
    for (const [path, mtime] of this.dirs) {
      if (path === '/') continue
      out.push({ name: path.slice(path.lastIndexOf('/') + 1), path, is_dir: 1, size: 0, mtime })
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
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  manifest() {
    return {
      root: '/',
      deviceId: this.deviceId,
      cardId: this.cardId,
      revision: String(this.revision),
      tracks: [...this.files.keys()].filter((path) => /\.(wav|mp3|flac|m4a|ogg|opus)$/i.test(path)).length,
      truncated: false,
      entries: this.entries(),
    }
  }

  private listing(folder: string) {
    const prefix = folder === '/' ? '/' : `${folder}/`
    const direct = this.entries().filter((entry) => {
      if (!entry.path.startsWith(prefix)) return false
      const rest = entry.path.slice(prefix.length)
      return rest.length > 0 && !rest.includes('/')
    })
    return direct
  }

  async fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    await Promise.resolve()
    const url = this.record(input, init)
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    const path = decodeURIComponent(url.pathname)
    if (path === '/api/library/status') {
      return Response.json({
        deviceId: this.deviceId,
        cardId: this.cardId,
        revision: String(this.revision),
        etag: `"rev-${this.revision}"`,
        tracks: this.manifest().tracks,
        entries: this.entries().length,
        truncated: false,
        cached: true,
        dirty: false,
        scanning: false,
      })
    }
    if (path === '/api/manifest') {
      const etag = `"rev-${this.revision}"`
      if (url.searchParams.get('refresh') === '1') {
        return new Response(JSON.stringify(this.manifest()), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: etag },
        })
      }
      if (headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } })
      return new Response(JSON.stringify(this.manifest()), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: etag },
      })
    }
    if (path === '/api/host/state') {
      if (method === 'PUT') return new Response(null, { status: 204 })
      return new Response(JSON.stringify(this.statePayload), { headers: { 'Content-Type': 'application/json' } })
    }
    if (path.startsWith('/api/stock-db/')) return new Response('no', { status: 404 })
    if (path.startsWith('/api/')) return new Response('not found', { status: 404 })
    if (!path.startsWith('/files')) return new Response('no', { status: 404 })
    const cardPath = path.slice('/files'.length) || '/'
    if (method === 'MKCOL') {
      if (this.dirs.has(cardPath)) return new Response(null, { status: 405 })
      this.addDir(cardPath, Math.floor(Date.now() / 1000))
      this.revision++
      return new Response(null, { status: 201 })
    }
    if (url.searchParams.get('list') === '1') {
      if (this.legacy) return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })
      const folder = cardPath === '/' ? '/' : cardPath.replace(/\/$/, '')
      if (!this.dirs.has(folder)) return new Response('missing', { status: 404 })
      const entries = this.listing(folder)
      const etag = `"list-${folder}-${JSON.stringify(entries)}"`
      if (headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } })
      return new Response(JSON.stringify({ entries }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: etag },
      })
    }
    const file = this.files.get(cardPath)
    if (!file) return new Response('missing', { status: 404 })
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

  listingRequests(folder?: string) {
    return this.requests.filter(
      (r) =>
        r.method === 'GET' &&
        (folder ? r.path === (folder === '/' ? '/files/' : `/files${folder}/`) : true) &&
        r.query.includes('list=1'),
    )
  }

  audioRequests(path?: string) {
    return this.requests.filter(
      (r) => r.method === 'GET' && r.headers.range !== undefined && (path ? r.path === `/files${path}` : true),
    )
  }

  portal(path: string) {
    return decodeURIComponent(path)
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function load() {
  const client = await import('../../src/cardmode/client')
  const hostState = await import('../../src/stores/hostState')
  const manifestStore = await import('../../src/stores/manifestStore')
  const uploads = await import('../../src/stores/uploads')
  const hostFolders = await import('../../src/stores/hostFolders')
  const address = await import('../../src/gateway/address')
  return { client, hostState, manifestStore, uploads, hostFolders, address }
}

let host: FakeHost
let mods: Awaited<ReturnType<typeof load>>
let scope = effectScope()

beforeEach(async () => {
  vi.resetModules()
  localStorage.removeItem('fiio-disc-host.state.v1')
  usbMock.uploadUSB.mockReset()
  usbMock.usbFallbackReason.mockReset().mockReturnValue(null)
  usbMock.readUSB.mockReset().mockReturnValue(null)
  host = new FakeHost()
  vi.stubGlobal('fetch', host.fetch.bind(host))
  mods = await load()
  mods.address.installCardTransport({
    fetch: host.fetch.bind(host),
    audioUrl: (path: string) => `/files${path}`,
    coverUrl: () => '',
  })
})

afterEach(() => {
  scope.stop()
  scope = effectScope()
  mods.address.installCardTransport(null)
  vi.unstubAllGlobals()
})

describe('incremental browser index', () => {
  it('moves a folder, reuses metadata, follows playlists/likes and never forces the manifest on HTTP changes', async () => {
    host.addDir('/Music', 50)
    host.addDir('/Music/Album', 60)
    host.addDir('/Out', 70)
    host.addFile('/Music/Album/a.wav', wavBytes(1000), 100)
    host.addFile('/Music/Album/folder.jpg', new Uint8Array([1, 2, 3]), 100)
    host.statePayload = {
      version: 1,
      settings: {},
      likes: ['/Music/Album/a.wav'],
      playlists: [{ id: 'pl-1', name: 'Fav', paths: ['/Music/Album/a.wav', '/Other/x.wav'], updatedAt: 1 }],
      updatedAt: 1,
    }
    const { client, hostState, manifestStore } = mods
    await client.ensureScan()
    await manifestStore.getManifest()
    await hostState.loadHostState()
    expect(hostState.hostState.likes).toEqual(['/Music/Album/a.wav'])

    host.move('/Music/Album', '/Out/Album')
    host.requests = []

    const moves = new Map([['/Music/Album', '/Out/Album']])
    const changed = new Set(['/Music/Album', '/Out/Album'])
    await hostState.refreshCardAfterChange(changed, moves)
    await vi.waitFor(async () => {
      const tracks = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(tracks.rows[0]?.[1]).toBe('/Out/Album/a.wav')
    })
    await tick()

    // Only the old and new parents are listed; the moved directory/files are not reread.
    expect(
      host
        .listingRequests()
        .map((r) => host.portal(r.path))
        .sort(),
    ).toEqual(['/files/Music/', '/files/Out/'])
    expect(host.audioRequests()).toHaveLength(0)
    expect(host.requests.filter((r) => r.path === '/api/manifest' && r.query.includes('refresh=1'))).toHaveLength(0)
    expect(host.requests.filter((r) => r.path === '/api/manifest')).toHaveLength(1)

    const tracks = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
      rows: unknown[][]
    }
    expect(tracks.rows).toHaveLength(1)
    expect(tracks.rows[0]?.[1]).toBe('/Out/Album/a.wav')
    expect(tracks.rows[0]?.[3]).toBe('a')
    expect(tracks.rows[0]?.[10]).toBe(125)
    // New sidecar path is known and the open media route follows the move.
    const info = (await (await client.cardFetch('/api/media/info/Out/Album/a.wav')).json()) as {
      path: string
      cover: string
    }
    expect(info.path).toBe('/Out/Album/a.wav')
    expect(info.cover).toBe('folder')
    expect((await client.cardFetch('/api/media/info/Music/Album/a.wav')).status).toBe(404)

    expect(hostState.hostState.likes).toEqual(['/Out/Album/a.wav'])
    expect(hostState.hostState.playlists[0]?.paths).toEqual(['/Out/Album/a.wav', '/Other/x.wav'])
  })

  it('forgets only confirmed removals in likes, playlists and track overrides', async () => {
    const { hostState } = mods
    const paths = ['/A/song.wav', '/AB/other.wav', '/X/song.wav']
    host.statePayload = {
      version: 1,
      settings: {},
      likes: paths,
      playlists: [{ id: '1', name: 'Notes', paths, updatedAt: 1 }],
      updatedAt: 1,
    }
    await hostState.loadHostState()
    await hostState.setTrackMetaOverride('/A/song.wav', { title: 'Song' })
    await hostState.refreshCardAfterChange(new Set(['/A', '/X']), undefined, { removed: new Set(['/A']) })
    expect(hostState.hostState.likes).toEqual(paths.slice(1))
    expect(hostState.hostState.playlists[0]?.paths).toEqual(paths.slice(1))
    expect(hostState.hostState.trackOverrides).toEqual({})
    await tick()
  })

  it('avoids replacing an existing USB file and skips the transfer on a failed probe', async () => {
    host.addFile('/old.txt', new Uint8Array([0]), 100)
    const item = { relPath: 'old.txt', file: new File(['test'], 'old.txt'), createOnly: true }
    const run = () => mods.uploads.startUpload('/', [item])
    expect(await run()).toEqual({ uploaded: 0, failed: 1 })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    expect(await run()).toEqual({ uploaded: 0, failed: 1 })
    expect(usbMock.uploadUSB).not.toHaveBeenCalled()
  })

  it('discovers a copied tree in bounded batches without missing a narrow first level', async () => {
    host.addDir('/Music', 50)
    await mods.client.ensureScan()
    host.requests = []
    host.addDir('/Music/Copy', 60)
    for (let i = 0; i < 7; i++) host.addFile(`/Music/Copy/Disc${i}/a.wav`, wavBytes(), 100)
    await mods.hostState.refreshCardAfterChange(new Set(['/Music/Copy']))
    await mods.client.whenCardIndexIdle()
    expect(host.audioRequests()).toHaveLength(7)
    expect(host.listingRequests()).toHaveLength(9)
  })

  it('handles file deletion, sidecar changes and changed audio without reading unchanged tracks', async () => {
    host.addDir('/Music', 50)
    host.addDir('/Music/Album', 60)
    host.addFile('/Music/Album/a.wav', wavBytes(1000), 100)
    host.addFile('/Music/Album/b.wav', wavBytes(1000), 100)
    host.addFile('/Music/Album/a.lrc', new TextEncoder().encode('[00:01.00]one\n'), 100)
    const { client, hostState } = mods
    await client.ensureScan()

    // Add an lrc sidecar for b; no audio should be reread for b.
    host.addFile('/Music/Album/b.lrc', new TextEncoder().encode('[00:02.00]two\n'), 110)
    host.requests = []
    await hostState.refreshCardAfterChange(new Set(['/Music/Album/b.lrc']))
    await vi.waitFor(async () => {
      expect((await client.cardFetch('/api/media/lyrics/Music/Album/b.wav')).status).toBe(200)
    })
    expect(host.audioRequests()).toHaveLength(0)
    const lyrics = await client.cardFetch('/api/media/lyrics/Music/Album/b.wav')
    expect(lyrics.status).toBe(200)
    expect(await lyrics.text()).toBe('[00:02.00]two\n')

    // Change only a: one audio read, b stays cached.
    host.addFile('/Music/Album/a.wav', wavBytes(1500), 200)
    host.requests = []
    await hostState.refreshCardAfterChange(new Set(['/Music/Album/a.wav']))
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.find((r) => r[1] === '/Music/Album/a.wav')?.[10]).toBe(188)
    })
    expect(host.audioRequests().map((r) => host.portal(r.path))).toEqual(['/files/Music/Album/a.wav'])
    const tracks = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
      rows: unknown[][]
    }
    expect(tracks.rows).toHaveLength(2)
    const row = tracks.rows.find((r) => r[1] === '/Music/Album/a.wav')
    expect(row?.[10]).toBe(188) // 1500 samples / 8000 Hz -> 187.5 rounded

    // FAT timestamps may not change between two same-size edits.
    host.requests = []
    host.addFile('/Music/Album/a.wav', wavBytes(1500), 200)
    await hostState.refreshCardAfterChange(new Set(['/Music/Album/a.wav']))
    await client.whenCardIndexIdle()
    expect(host.audioRequests().map((r) => host.portal(r.path))).toEqual(['/files/Music/Album/a.wav'])

    // Delete the lrc sidecar and b without touching audio a.
    host.delete('/Music/Album/b.lrc')
    host.delete('/Music/Album/b.wav')
    host.requests = []
    await hostState.refreshCardAfterChange(new Set(['/Music/Album/b.lrc', '/Music/Album/b.wav']))
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.map((r) => r[1])).toEqual(['/Music/Album/a.wav'])
    })
    expect(host.audioRequests()).toHaveLength(0)
    const after = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
      rows: unknown[][]
    }
    expect(after.rows.map((r) => r[1])).toEqual(['/Music/Album/a.wav'])
    expect((await client.cardFetch('/api/media/lyrics/Music/Album/b.wav')).status).toBe(404)
  })

  it('coalesces an overlapping burst into one listing per folder and keeps an edit made during a scan', async () => {
    host.addDir('/Music', 50)
    host.addFile('/Music/a.wav', wavBytes(1000), 100)
    const { client, hostState } = mods
    await client.ensureScan()

    host.addFile('/Music/b.wav', wavBytes(1000), 110)
    host.requests = []
    const first = hostState.refreshCardAfterChange(new Set(['/Music/b.wav']))
    const second = hostState.refreshCardAfterChange(new Set(['/Music/b.wav']))
    await Promise.all([first, second])
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows).toHaveLength(2)
    })
    await tick()
    // Both calls landed in the same pending batch, so one parent listing.
    expect(host.listingRequests('/Music')).toHaveLength(1)
    expect(host.audioRequests('/Music/b.wav')).toHaveLength(1)

    // Delay the audio read, edit the file again, and refresh while the scan is
    // still reading the old bytes. The newer batch must still win.
    const oldTrack = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
      rows: unknown[][]
    }
    expect(oldTrack.rows).toHaveLength(2)

    let releaseAudio!: () => void
    const audioGate = new Promise<void>((resolve) => {
      releaseAudio = resolve
    })
    const originalFetch = host.fetch.bind(host)
    let delayedOnce = false
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const raw = input instanceof Request ? input.url : String(input)
      const url = new URL(raw, 'http://card.local')
      const headers = new Headers(init.headers)
      if (!delayedOnce && url.pathname === '/files/Music/b.wav' && headers.get('Range') && init.method !== 'PUT') {
        delayedOnce = true
        await audioGate
      }
      return originalFetch(input, init)
    })

    host.addFile('/Music/b.wav', wavBytes(1600), 120)
    const firstEdit = hostState.refreshCardAfterChange(new Set(['/Music/b.wav']))
    await tick()
    // The first edit is now waiting on the delayed audio read; edit again.
    host.addFile('/Music/b.wav', wavBytes(2000), 130)
    const secondEdit = hostState.refreshCardAfterChange(new Set(['/Music/b.wav']))
    releaseAudio()
    await Promise.all([firstEdit, secondEdit])
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.find((r) => r[1] === '/Music/b.wav')?.[10]).toBe(250)
    })

    const tracks = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
      rows: unknown[][]
    }
    const b = tracks.rows.find((r) => r[1] === '/Music/b.wav')
    expect(b?.[10]).toBe(250) // 2000 samples / 8000 Hz
    expect(b?.[23]).toBe(130) // ADD_TIME follows the final mtime
  })

  it('returns before a stalled folder listing and shares one read between the pane and the index', async () => {
    host.addDir('/Music', 50)
    host.addFile('/Music/a.wav', wavBytes(1000), 100)
    const { client, hostState, hostFolders } = mods
    await client.ensureScan()

    const path = ref('/Music')
    const pane = scope.run(() => hostFolders.useHostFolder(path))
    if (!pane) throw new Error('inactive scope')
    await vi.waitFor(() => expect(pane.entries.value.map((e) => e.name)).toEqual(['a.wav']))

    host.addFile('/Music/b.wav', wavBytes(1000), 110)
    let releaseListing!: () => void
    const listingGate = new Promise<void>((resolve) => {
      releaseListing = resolve
    })
    const originalFetch = host.fetch.bind(host)
    let listingCalls = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const raw = input instanceof Request ? input.url : String(input)
      const url = new URL(raw, 'http://card.local')
      if (url.pathname === '/files/Music/' && url.searchParams.get('list') === '1') {
        listingCalls++
        await listingGate
      }
      return originalFetch(input, init)
    })

    // The mutation promise must not wait for the stalled listing; the pane
    // and the index share the same single read and both settle after release.
    await hostState.refreshCardAfterChange(new Set(['/Music/b.wav']))
    await tick()
    expect(listingCalls).toBe(1)
    expect(pane.entries.value.map((e) => e.name)).toEqual(['a.wav'])
    const stalled = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
      rows: unknown[][]
    }
    expect(stalled.rows.map((r) => r[1])).toEqual(['/Music/a.wav'])

    releaseListing()
    await vi.waitFor(() => expect(pane.entries.value.map((e) => e.name)).toEqual(['a.wav', 'b.wav']))
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.map((r) => r[1])).toEqual(['/Music/a.wav', '/Music/b.wav'])
    })
    expect(listingCalls).toBe(1)
  })

  it('falls back to one normal manifest scan when listings are unsupported on an older Host', async () => {
    host.addDir('/Music', 50)
    host.addFile('/Music/a.wav', wavBytes(1000), 100)
    const { client, hostState, manifestStore } = mods
    await client.ensureScan()
    await manifestStore.getManifest()
    host.legacy = true
    host.addFile('/Music/b.wav', wavBytes(1000), 110)
    host.requests = []

    await hostState.refreshCardAfterChange(new Set(['/Music/b.wav']))
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.map((r) => r[1]).sort()).toEqual(['/Music/a.wav', '/Music/b.wav'])
    })
    await tick()
    expect(host.requests.filter((r) => r.path === '/api/manifest' && r.query.includes('refresh=1'))).toHaveLength(0)
  })

  it('reconciles USB bulk uploads: all changed paths, nonaudio included, one forced manifest refresh, no replay', async () => {
    host.addDir('/Music', 50)
    host.addFile('/Music/old.wav', wavBytes(1000), 100)
    const { client, uploads } = mods
    await client.ensureScan()
    host.requests = []

    usbMock.uploadUSB.mockImplementation(async (path: string, file: File) => {
      const bytes = new Uint8Array(await file.arrayBuffer())
      host.addFile(path, bytes, 300, false) // server cache is not invalidated by USB writes
      return true
    })
    let xhrCreated = false
    class FakeXhr {
      upload = { onprogress: null }
      status = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      open() {
        xhrCreated = true
      }
      setRequestHeader() {}
      abort() {}
      send() {}
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)

    const result = await uploads.startUpload('/Music', [
      { relPath: 'New/One.wav', file: new File([wavBytes(1000)], 'One.wav') },
      { relPath: 'New/notes.txt', file: new File(['hello'], 'notes.txt') },
      { relPath: 'New/cover.jpg', file: new File([new Uint8Array([1, 2])], 'cover.jpg') },
    ])
    expect(result).toEqual({ uploaded: 3, failed: 0 })
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.map((r) => r[1]).sort()).toEqual(['/Music/New/One.wav', '/Music/old.wav'])
    })
    await tick()
    expect(xhrCreated).toBe(false)
    expect(usbMock.uploadUSB).toHaveBeenCalledTimes(3)
    expect(host.requests.filter((r) => r.path === '/api/manifest' && r.query.includes('refresh=1'))).toHaveLength(1)
    // Non-audio files are in the manifest snapshot after the forced refresh.
    const manifest = mods.manifestStore.manifestSnapshot.value
    expect(manifest?.entries.map((e) => e.path)).toEqual(
      expect.arrayContaining(['/Music/New/One.wav', '/Music/New/notes.txt', '/Music/New/cover.jpg']),
    )
  })

  it('indexes only successfully uploaded files when part of an HTTP batch fails', async () => {
    host.addDir('/Music', 50)
    host.addFile('/Music/old.wav', wavBytes(1000), 100)
    const { client, hostState, manifestStore } = mods
    await client.ensureScan()
    await manifestStore.getManifest()
    host.requests = []
    usbMock.uploadUSB.mockResolvedValue(null)
    class FakeXhr {
      upload = { onprogress: null }
      status = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      private url = ''
      open(_method: string, url: string) {
        this.url = url
      }
      setRequestHeader() {}
      abort() {}
      send(body: Blob) {
        const rawPath = decodeURIComponent(this.url.slice('/files'.length))
        void body.arrayBuffer().then((buffer) => {
          if (rawPath.endsWith('Bad.wav')) {
            this.status = 500
            this.onload?.()
            return
          }
          host.addFile(rawPath, new Uint8Array(buffer), 500)
          this.status = 201
          this.onload?.()
        })
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)

    const result = await hostState.uploadFilesToCard('/Music', [
      { relPath: 'New/Good.wav', file: new File([wavBytes(1000)], 'Good.wav') },
      { relPath: 'New/Bad.wav', file: new File([wavBytes(1000)], 'Bad.wav') },
    ])
    expect(result).toEqual({ uploaded: 1, failed: 1, cancelled: false })
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.map((r) => r[1]).sort()).toEqual(['/Music/New/Good.wav', '/Music/old.wav'])
    })
    await tick()
    expect(host.requests.filter((r) => r.path === '/api/manifest' && r.query.includes('refresh=1'))).toHaveLength(0)
    expect(host.requests.filter((r) => r.path === '/api/manifest')).toHaveLength(1)
    expect(host.listingRequests('/Music')).toHaveLength(1)
    expect(host.listingRequests('/Music/New')).toHaveLength(1)
  })

  it('queues one normal manifest revalidation for a burst and ignores a delayed older reply', async () => {
    host.addDir('/Music', 50)
    host.addFile('/Music/a.wav', wavBytes(1000), 100)
    const { client, hostState, manifestStore } = mods
    await client.ensureScan()
    await manifestStore.getManifest()

    host.addFile('/Music/b.wav', wavBytes(1000), 200)
    host.addFile('/Music/c.wav', wavBytes(1000), 210)
    const originalFetch = host.fetch.bind(host)
    const deferred: Array<{ resolve: (response: Response) => void; body: string; etag: string }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const raw = input instanceof Request ? input.url : String(input)
      const url = new URL(raw, 'http://card.local')
      if (url.pathname === '/api/manifest' && url.searchParams.get('refresh') !== '1') {
        const etag = `"rev-${host.revision}"`
        const headers = new Headers(init.headers)
        if (headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } })
        const body = JSON.stringify(host.manifest())
        return new Promise<Response>((resolve) => {
          deferred.push({ resolve, body, etag })
        })
      }
      return originalFetch(input, init)
    })

    await Promise.all([
      hostState.refreshCardAfterChange(new Set(['/Music/b.wav'])),
      hostState.refreshCardAfterChange(new Set(['/Music/c.wav'])),
    ])
    await tick()
    expect(deferred).toHaveLength(1)

    host.addFile('/Music/d.wav', wavBytes(1000), 220)
    await hostState.refreshCardAfterChange(new Set(['/Music/d.wav']))
    await tick()
    expect(deferred).toHaveLength(2)

    const newer = deferred[1]
    const older = deferred[0]
    if (!newer || !older) throw new Error('missing manifest requests')
    newer.resolve(new Response(newer.body, { headers: { ETag: newer.etag } }))
    await vi.waitFor(() => {
      expect(manifestStore.manifestSnapshot.value?.entries.some((e) => e.path === '/Music/d.wav')).toBe(true)
    })
    // The delayed reply from before the second write is stale and must not overwrite.
    older.resolve(new Response(older.body, { headers: { ETag: older.etag } }))
    await tick()
    const paths = manifestStore.manifestSnapshot.value?.entries.map((e) => e.path) ?? []
    expect(paths).toEqual(expect.arrayContaining(['/Music/a.wav', '/Music/b.wav', '/Music/c.wav', '/Music/d.wav']))
  })

  it('does not replay an HTTP upload and forces no manifest walk, passing all changed paths once at batch end', async () => {
    host.addDir('/Music', 50)
    host.addFile('/Music/old.wav', wavBytes(1000), 100)
    const { client, hostState, manifestStore } = mods
    await client.ensureScan()
    await manifestStore.getManifest()
    host.requests = []

    usbMock.uploadUSB.mockResolvedValue(null)
    class FakeXhr {
      upload = { onprogress: null }
      status = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      private method = ''
      private url = ''
      open(method: string, url: string) {
        this.method = method
        this.url = url
      }
      setRequestHeader() {}
      abort() {}
      send(body: Blob) {
        const path = decodeURIComponent(this.url.slice('/files'.length))
        void body.arrayBuffer().then((buffer) => {
          host.addFile(path, new Uint8Array(buffer), 400)
          this.status = 201
          this.onload?.()
        })
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)

    const result = await hostState.uploadFilesToCard('/Music', [
      { relPath: 'New/Two.wav', file: new File([wavBytes(1000)], 'Two.wav') },
      { relPath: 'New/readme.txt', file: new File(['text'], 'readme.txt') },
    ])
    expect(result).toEqual({ uploaded: 2, failed: 0, cancelled: false })
    await vi.waitFor(async () => {
      const data = (await (await client.cardFetch('/api/data/tracks?limit=10&offset=0')).json()) as {
        rows: unknown[][]
      }
      expect(data.rows.map((r) => r[1]).sort()).toEqual(['/Music/New/Two.wav', '/Music/old.wav'])
    })
    await tick()
    expect(host.requests.filter((r) => r.path === '/api/manifest' && r.query.includes('refresh=1'))).toHaveLength(0)
    expect(host.requests.filter((r) => r.path === '/api/manifest')).toHaveLength(1)
    // One listing per affected parent, plus the MKCOL requests.
    expect(host.listingRequests('/Music')).toHaveLength(1)
    expect(host.listingRequests('/Music/New')).toHaveLength(1)
  })
})
