import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  idb: new Map<string, unknown>(),
  idbWrites: 0,
  getHook: null as null | (() => Promise<void>),
  usbConnected: true,
  readUSB: (path: string): Promise<Response | null> =>
    Promise.resolve(new Response(path.length > 0 ? 'audio' : 'audio')),
  readUSBCalls: [] as string[],
}))

vi.mock('../../src/lib/idb', () => ({
  cacheGet: vi.fn(async (key: string) => {
    if (h.getHook) await h.getHook()
    const value = h.idb.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }),
  cacheSet: vi.fn((key: string, value: unknown) => {
    h.idb.set(key, structuredClone(value))
    return Promise.resolve()
  }),
  cacheSetChecked: vi.fn((key: string, value: unknown) => {
    h.idb.set(key, structuredClone(value))
    h.idbWrites++
    return Promise.resolve(true)
  }),
  cacheDeleteChecked: vi.fn((key: string) => {
    h.idb.delete(key)
    return Promise.resolve(true)
  }),
  cacheDelete: vi.fn((key: string) => {
    h.idb.delete(key)
    return Promise.resolve()
  }),
}))

vi.mock('../../src/stores/usb', () => ({
  isUsbConnected: () => h.usbConnected,
  readUSB: (path: string) => {
    h.readUSBCalls.push(path)
    return h.readUSB(path)
  },
}))

vi.mock('../../src/stores/hostState', () => ({ dislikedSet: { value: new Set<string>() } }))
vi.mock('../../src/stores/library', async () => {
  const { ref } = await import('vue')
  return { tracks: ref<Array<Record<string, unknown>>>([]) }
})
vi.mock('../../src/cardmode/client', () => ({ cardAudioUrl: (path: string) => '/files' + path }))
vi.mock('../../src/i18n', () => ({ t: (key: string) => key }))
vi.mock('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2', () => ({
  env: {},
  AutoProcessor: { from_pretrained: () => Promise.resolve(() => ({})) },
  ClapAudioModelWithProjection: {
    from_pretrained: () => Promise.resolve(() => ({ audio_embeds: { data: new Float32Array(512).fill(1) } })),
  },
}))

class FakeAudioContext {
  decodeAudioData() {
    return Promise.resolve({
      duration: 1,
      sampleRate: 48000,
      numberOfChannels: 1,
      length: 48000,
      getChannelData: () => new Float32Array(48000),
    })
  }
  close() {
    return Promise.resolve()
  }
}

function makeTracks(count: number, start = 0): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    path: `/Music/t${start + i}.mp3`,
    title: `Track ${start + i}`,
    artist: 'Artist',
    durationMs: 1000,
    addedAt: 1,
  }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface ServerCall {
  method: string
  headers: Record<string, string>
  body?: string
}

function createCardServer() {
  let body: string | null = null
  let etag: string | null = null
  let version = 0
  const calls: ServerCall[] = []
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    await Promise.resolve()
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url !== '/api/clap/index') throw new Error(`unexpected fetch ${url}`)
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = (init.headers ?? {}) as Record<string, string>
    calls.push({ method, headers, body: typeof init.body === 'string' ? init.body : undefined })
    if (method === 'GET') {
      if (etag && headers['If-None-Match'] === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } })
      }
      if (!body) return new Response(null, { status: 204 })
      return new Response(body, {
        status: 200,
        headers: { ETag: etag ?? '"none"', 'Content-Type': 'application/json' },
      })
    }
    if (method === 'PUT') {
      const ifMatch = headers['If-Match']
      const ifNone = headers['If-None-Match']
      if (etag) {
        if (ifMatch !== etag) return new Response(null, { status: 412 })
      } else if (ifNone !== '*') {
        return new Response(null, { status: 412 })
      }
      body = typeof init.body === 'string' ? init.body : ''
      version++
      etag = `"etag-${version}"`
      return new Response(null, { status: 200, headers: { ETag: etag } })
    }
    return new Response(null, { status: 405 })
  }
  return {
    fetchFn,
    calls,
    putCalls: () => calls.filter((call) => call.method === 'PUT'),
    getBody: () => body,
    setRemote: (nextBody: string | null, nextEtag: string | null) => {
      body = nextBody
      etag = nextEtag
    },
  }
}

async function loadStore() {
  vi.resetModules()
  const address = await import('../../src/gateway/address')
  const clap = await import('../../src/stores/clap')
  const library = await import('../../src/stores/library')
  return { address, clap, library }
}

function setTracks(
  library: { tracks: { readonly value: readonly unknown[] } },
  list: Array<Record<string, unknown>>,
): void {
  const current = library.tracks.value as Array<Record<string, unknown>>
  current.splice(0, current.length, ...list)
}

function installHost(
  address: Awaited<ReturnType<typeof loadStore>>['address'],
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): void {
  address.installCardTransport({
    fetch: fetchFn,
    audioUrl: (path) => path,
    coverUrl: (path) => path,
  })
}

beforeEach(() => {
  h.idb.clear()
  h.idbWrites = 0
  h.getHook = null
  h.usbConnected = true
  h.readUSBCalls = []
  h.readUSB = () => Promise.resolve(new Response('audio'))
  vi.stubGlobal('window', { AudioContext: FakeAudioContext })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  h.getHook = null
})

describe('CLAP store on the v3 local store', () => {
  it('retries local hydration after a failed restore instead of pinning it', async () => {
    h.idb.set('clap-index-v3', { format: 'clap-store', version: 3, broken: true })
    let reads = 0
    h.getHook = () => {
      reads++
      return Promise.resolve()
    }
    const { clap } = await loadStore()
    await clap.hydrateClapIndex()
    const readsAfterFailure = reads
    expect(readsAfterFailure).toBeGreaterThan(0)
    expect(clap.clapSyncStatus.value.reason).toBe('cache-unreadable')
    await clap.hydrateClapIndex()
    expect(reads).toBeGreaterThan(readsAfterFailure)
    expect(h.idb.get('clap-index-v3')).toEqual({ format: 'clap-store', version: 3, broken: true })
  })

  it('reaches waveReady for 10 matching tracks and keeps export/import compatible across recreation', async () => {
    const { clap, library } = await loadStore()
    setTracks(library, makeTracks(10))
    await clap.hydrateClapIndex()
    clap.clapState.concurrencyMode = 1
    clap.clapState.pacingMs = 0
    await clap.startClapIndexing()
    await clap.syncClapIndex()

    expect(clap.clapStats.value.indexed).toBe(10)
    expect(clap.clapStats.value.waveReady).toBe(true)
    expect(clap.storedProfiles.value).toHaveLength(1)
    expect(h.idb.has('clap-index-v3')).toBe(true)

    const recreated = await loadStore()
    await recreated.clap.hydrateClapIndex()
    expect(recreated.clap.clapStats.value.indexed).toBe(10)
    expect(recreated.clap.clapStats.value.waveReady).toBe(true)
    expect(recreated.clap.activeProfile.value).toEqual({
      model: 'Xenova/clap-htsat-unfused',
      dtype: 'q8',
      windows: 3,
    })

    const writesBeforeExport = h.idbWrites
    const text = recreated.clap.exportClapIndexJson()
    expect(h.idbWrites).toBe(writesBeforeExport)
    const parsed = JSON.parse(text) as { version: number; profileKey: string; entries: Record<string, unknown> }
    expect(parsed.version).toBe(2)
    expect(parsed.profileKey).toBe('Xenova/clap-htsat-unfused::q8::3x10s')
    expect(Object.keys(parsed.entries)).toHaveLength(10)

    await recreated.clap.clearClapIndex()
    expect(recreated.clap.clapStats.value.indexed).toBe(0)
    expect(recreated.clap.clapStats.value.waveReady).toBe(false)
    expect(recreated.clap.storedProfiles.value).toHaveLength(0)

    const imported = await recreated.clap.importClapIndexJson(text)
    expect(imported).toBe(10)
    expect(recreated.clap.clapStats.value.indexed).toBe(10)
    expect(recreated.clap.clapStats.value.waveReady).toBe(true)
    expect(recreated.clap.getClapVector('/Music/t0.mp3')).not.toBeNull()
  })

  it('persists failures, retry and profile switches across store recreation', async () => {
    h.readUSB = (path) =>
      Promise.resolve(path === '/Music/bad.mp3' ? new Response('', { status: 404 }) : new Response('audio'))
    const { clap, library } = await loadStore()
    setTracks(library, [
      { path: '/Music/good.mp3', title: 'Good', durationMs: 1000, addedAt: 1 },
      { path: '/Music/bad.mp3', title: 'Bad', durationMs: 1000, addedAt: 1 },
    ])
    await clap.hydrateClapIndex()
    clap.clapState.concurrencyMode = 1
    clap.clapState.pacingMs = 0
    await clap.startClapIndexing()
    await clap.syncClapIndex()
    expect(clap.clapStats.value.indexed).toBe(1)
    expect(clap.clapStats.value.failed).toBe(1)
    expect(clap.clapState.status).toBe('done')

    const second = await loadStore()
    await second.clap.hydrateClapIndex()
    expect(second.clap.clapStats.value.indexed).toBe(1)
    expect(second.clap.clapStats.value.failed).toBe(1)

    await second.clap.retryFailedClapTracks()
    expect(second.clap.clapStats.value.indexed).toBe(1)
    expect(second.clap.clapStats.value.failed).toBe(1)
    expect(h.readUSBCalls.filter((path) => path === '/Music/bad.mp3')).toHaveLength(2)
    const refreshed = await loadStore()
    await refreshed.clap.hydrateClapIndex()
    expect(refreshed.clap.clapStats.value.failed).toBe(1)
    expect(refreshed.clap.clapStats.value.indexed).toBe(1)

    await refreshed.clap.selectClapProfile({ windows: 1 })
    expect(refreshed.clap.activeProfile.value.windows).toBe(1)
    const switched = await loadStore()
    await switched.clap.hydrateClapIndex()
    expect(switched.clap.activeProfile.value).toEqual({
      model: 'Xenova/clap-htsat-unfused',
      dtype: 'q8',
      windows: 1,
    })
    expect(switched.clap.storedProfiles.value.some((item) => item.key.endsWith('::3x10s'))).toBe(true)
  })

  it('persists Clear as a new generation and hides the empty profile', async () => {
    const { clap, library } = await loadStore()
    setTracks(library, makeTracks(2))
    await clap.hydrateClapIndex()
    clap.clapState.concurrencyMode = 1
    clap.clapState.pacingMs = 0
    await clap.startClapIndexing()
    await clap.syncClapIndex()
    const key = clap.activeProfileKey.value
    await clap.clearClapIndex()
    expect(clap.clapStats.value.totalStored).toBe(0)
    expect(clap.storedProfiles.value).toHaveLength(0)

    const merge = await import('../../src/stores/clapMerge')
    const decoded = merge.decodeClapLocalRecord(h.idb.get('clap-index-v3'))
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      const generation = decoded.value.profiles.get(key)?.generation
      expect(generation).toBeTruthy()
      expect(generation).not.toBe('0')
      expect(decoded.value.profiles.get(key)?.pending.size).toBe(0)
    }

    const recreated = await loadStore()
    await recreated.clap.hydrateClapIndex()
    expect(recreated.clap.clapStats.value.totalStored).toBe(0)
    expect(recreated.clap.storedProfiles.value).toHaveLength(0)
    expect(recreated.clap.clapSyncStatus.value.pending).toBe(true)
  })

  it('coalesces several fast indexing results into one PUT', async () => {
    const { address, clap, library } = await loadStore()
    setTracks(library, makeTracks(3))
    const server = createCardServer()
    installHost(address, server.fetchFn)
    vi.stubGlobal('fetch', server.fetchFn)
    await clap.hydrateClapIndex()
    clap.clapState.concurrencyMode = 1
    clap.clapState.pacingMs = 0
    await clap.startClapIndexing()

    await vi.waitFor(() => expect(server.putCalls()).toHaveLength(1))
    await vi.waitFor(() => expect(clap.clapSyncStatus.value.phase).toBe('synced'))
    expect(server.putCalls()).toHaveLength(1)
    expect(clap.clapSyncStatus.value.pending).toBe(false)
    const body = JSON.parse(server.putCalls()[0]?.body ?? '{}') as {
      profiles: Record<string, { entries: Record<string, unknown> }>
    }
    expect(Object.keys(body.profiles['Xenova/clap-htsat-unfused::q8::3x10s']?.entries ?? {})).toHaveLength(3)
  })

  it('keeps pending local vectors when USB indexing has no network and never fails the model run', async () => {
    vi.useFakeTimers()
    const { address, clap, library } = await loadStore()
    setTracks(library, makeTracks(2))
    installHost(address, () => Promise.reject(new Error('Wi-Fi disabled')))
    const fetchMock = vi.fn(() => Promise.reject(new Error('Wi-Fi disabled')))
    vi.stubGlobal('fetch', fetchMock)
    await clap.hydrateClapIndex()
    clap.clapState.concurrencyMode = 1
    clap.clapState.pacingMs = 0
    await clap.startClapIndexing()
    expect(clap.clapState.status).toBe('done')
    expect(clap.clapState.lastError).toBe('')
    expect(clap.clapStats.value.indexed).toBe(2)
    expect(clap.clapSyncStatus.value.pending).toBe(true)

    await vi.advanceTimersByTimeAsync(5000)
    expect(clap.clapSyncStatus.value.phase).toBe('error')
    expect(clap.clapSyncStatus.value.pending).toBe(true)
    expect(clap.clapState.status).toBe('done')
    expect(clap.clapState.lastError).toBe('')

    vi.useRealTimers()
    const recreated = await loadStore()
    await recreated.clap.hydrateClapIndex()
    expect(recreated.clap.clapStats.value.indexed).toBe(2)
    expect(recreated.clap.clapSyncStatus.value.pending).toBe(true)
  })

  it('waits for local hydration before import and clear', async () => {
    const first = await loadStore()
    setTracks(first.library, makeTracks(1))
    await first.clap.hydrateClapIndex()
    first.clap.clapState.concurrencyMode = 1
    first.clap.clapState.pacingMs = 0
    await first.clap.startClapIndexing()
    await first.clap.syncClapIndex()
    expect(first.clap.getClapVector('/Music/t0.mp3')).not.toBeNull()

    const vector = new Array<number>(512).fill(0)
    vector[0] = 1
    const importText = JSON.stringify({
      version: 2,
      profile: { model: 'Xenova/clap-htsat-unfused', dtype: 'q8', windows: 3 },
      profileKey: 'Xenova/clap-htsat-unfused::q8::3x10s',
      model: 'Xenova/clap-htsat-unfused',
      dim: 512,
      entries: { '/Music/new.mp3': { sig: '1000:1', v: vector, at: 5 } },
    })

    const gate = deferred<undefined>()
    let readStarted = false
    h.getHook = async () => {
      if (!readStarted) {
        readStarted = true
        await gate.promise
      }
    }
    const pending = await loadStore()
    const importPromise = pending.clap.importClapIndexJson(importText)
    await vi.waitFor(() => expect(readStarted).toBe(true))
    gate.resolve(undefined)
    expect(await importPromise).toBe(1)
    expect(pending.clap.getClapVector('/Music/t0.mp3')).not.toBeNull()
    expect(pending.clap.getClapVector('/Music/new.mp3')).not.toBeNull()
    expect(pending.clap.clapStats.value.totalStored).toBe(2)

    const clearGate = deferred<undefined>()
    let clearReadStarted = false
    h.getHook = async () => {
      if (!clearReadStarted) {
        clearReadStarted = true
        await clearGate.promise
      }
    }
    const clearing = await loadStore()
    const clearPromise = clearing.clap.clearClapIndex()
    await vi.waitFor(() => expect(clearReadStarted).toBe(true))
    clearGate.resolve(undefined)
    await clearPromise
    expect(clearing.clap.getClapVector('/Music/t0.mp3')).toBeNull()
    expect(clearing.clap.getClapVector('/Music/new.mp3')).toBeNull()
    expect(clearing.clap.clapStats.value.totalStored).toBe(0)
  })

  it('stops a stale indexing run after a remote clear', async () => {
    const { address, clap, library } = await loadStore()
    setTracks(library, [{ path: '/Music/a.mp3', title: 'A', durationMs: 1000, addedAt: 1 }])
    const server = createCardServer()
    installHost(address, server.fetchFn)
    vi.stubGlobal('fetch', server.fetchFn)
    await clap.hydrateClapIndex()
    clap.clapState.concurrencyMode = 1
    clap.clapState.pacingMs = 0
    await clap.startClapIndexing()
    await vi.waitFor(() => expect(server.putCalls()).toHaveLength(1))
    await vi.waitFor(() => expect(clap.clapSyncStatus.value.phase).toBe('synced'))
    await clap.syncClapIndex()
    expect(clap.clapStats.value.indexed).toBe(1)

    setTracks(library, [
      { path: '/Music/a.mp3', title: 'A', durationMs: 1000, addedAt: 1 },
      { path: '/Music/b.mp3', title: 'B', durationMs: 1000, addedAt: 1 },
    ])
    const gate = deferred<Response>()
    h.readUSB = (path) => (path === '/Music/b.mp3' ? gate.promise : Promise.resolve(new Response('audio')))
    const run = clap.startClapIndexing()
    await vi.waitFor(() => expect(h.readUSBCalls).toContain('/Music/b.mp3'))
    expect(clap.clapState.status).toBe('indexing')

    const storage = await import('../../src/stores/clapStorage')
    const parsedMap = storage.decodeClapIndexMap(JSON.parse(server.getBody() ?? 'null'))
    expect(parsedMap.ok).toBe(true)
    if (!parsedMap.ok) throw new Error(parsedMap.error)
    const key = clap.activeProfileKey.value
    const bucket = parsedMap.value.profiles.get(key)
    if (!bucket) throw new Error('Expected saved profile')
    bucket.generation = 'clear-remote'
    bucket.entries.clear()
    bucket.updatedAt += 1000
    server.setRemote(storage.serializeClapIndexMap(parsedMap.value), '"etag-clear"')

    await clap.syncClapIndex()
    gate.resolve(new Response('audio'))
    await run
    expect(clap.clapState.status).toBe('paused')
    expect(clap.clapStats.value.totalStored).toBe(0)
    expect(clap.clapStats.value.indexed).toBe(0)
    expect(clap.clapStats.value.waveReady).toBe(false)
    expect(clap.clapStats.value.failed).toBe(0)
    expect(server.putCalls()).toHaveLength(1)
  })

  it('restores the card index on Host with auto-indexing off and skips ready tracks when on', async () => {
    const { address, clap, library } = await loadStore()
    const storage = await import('../../src/stores/clapStorage')
    const key = 'Xenova/clap-htsat-unfused::q8::3x10s'
    const vector = new Float32Array(512)
    vector[0] = 1
    const profile = { model: 'Xenova/clap-htsat-unfused', dtype: 'q8' as const, windows: 3 as const }
    const bodyFor = (paths: string[]) =>
      storage.serializeClapIndexMap({
        activeProfileKey: key,
        profiles: new Map([
          [
            key,
            {
              profile,
              generation: '0',
              updatedAt: 1,
              entries: new Map(paths.map((path) => [path, { sig: '1000:1', vector, at: 1 }])),
            },
          ],
        ]),
      })

    setTracks(library, makeTracks(2))
    const server = createCardServer()
    server.setRemote(bodyFor(['/Music/t0.mp3', '/Music/t1.mp3']), '"etag-ready"')
    installHost(address, server.fetchFn)
    vi.stubGlobal('fetch', server.fetchFn)
    await clap.restoreClapIndex()
    expect(clap.clapStats.value.indexed).toBe(2)
    expect(clap.getClapVector('/Music/t1.mp3')).not.toBeNull()
    expect(h.readUSBCalls).toEqual([])
    h.idb.clear()

    localStorage.setItem('fiio-disc-host.clap-auto-index-new.v1', '1')
    try {
      const auto = await loadStore()
      setTracks(auto.library, makeTracks(2))
      const autoServer = createCardServer()
      autoServer.setRemote(bodyFor(['/Music/t0.mp3']), '"etag-one"')
      installHost(auto.address, autoServer.fetchFn)
      vi.stubGlobal('fetch', autoServer.fetchFn)
      auto.clap.clapState.pacingMs = 0
      auto.clap.clapState.concurrencyMode = 1
      await auto.clap.hydrateClapIndex()
      await vi.waitFor(() => expect(auto.clap.clapStats.value.indexed).toBe(2), { timeout: 4000 })
      expect(h.readUSBCalls).toEqual(['/Music/t1.mp3'])
      expect(auto.clap.clapState.status).toBe('done')

      // A track appearing in the library later is picked up by the same watcher.
      setTracks(auto.library, makeTracks(3))
      await vi.waitFor(() => expect(auto.clap.clapStats.value.indexed).toBe(3), { timeout: 4000 })
      expect(h.readUSBCalls).toEqual(['/Music/t1.mp3', '/Music/t2.mp3'])
    } finally {
      localStorage.removeItem('fiio-disc-host.clap-auto-index-new.v1')
    }
  })

  it('coalesces simultaneous sync requests into one read', async () => {
    const { address, clap } = await loadStore()
    const server = createCardServer()
    installHost(address, server.fetchFn)
    vi.stubGlobal('fetch', server.fetchFn)
    await Promise.all([clap.syncClapIndex(), clap.syncClapIndex(), clap.syncClapIndex()])
    expect(server.calls.filter((call) => call.method === 'GET')).toHaveLength(1)
  })

  it('retries pending changes after a transient network failure without a restart', async () => {
    vi.useFakeTimers()
    const { address, clap, library } = await loadStore()
    setTracks(library, makeTracks(1))
    const server = createCardServer()
    let offline = true
    const fetchFn = (input: RequestInfo | URL, init?: RequestInit) =>
      offline ? Promise.reject(new Error('Wi-Fi disabled')) : server.fetchFn(input, init)
    installHost(address, fetchFn)
    vi.stubGlobal('fetch', fetchFn)
    clap.clapState.concurrencyMode = 1
    clap.clapState.pacingMs = 0
    await clap.hydrateClapIndex()
    await clap.startClapIndexing()
    expect(clap.clapSyncStatus.value.pending).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(clap.clapSyncStatus.value.phase).toBe('error')
    offline = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(clap.clapSyncStatus.value.phase).toBe('synced')
    expect(clap.clapSyncStatus.value.pending).toBe(false)
    expect(server.putCalls()).toHaveLength(1)
  })
})
