/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unnecessary-type-assertion */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const RUSSIAN_TEXT = [
  '[ar:Some Artist]',
  '[00:01.00]Я помню чудное мгновенье: передо мной явилась ты,',
  '[00:05.50]Как мимолётное виденье, как гений чистой красоты.',
  '[00:09.00]В томленьях грусти безнадежной, в тревогах шумной суеты.',
].join('\n')

const ENGLISH_TEXT =
  'We are walking home beneath the quiet morning sky, every street is waking up and every bird is flying high.'

interface FakeAdapter {
  loaded: boolean
  loads: number
  runs: Array<{ window: number; length: number; first: number }>
  labels: (window: number, samples: Float32Array) => [number, number][]
  lastSamples?: Float32Array
  failLoad?: string
  failRun?: string
}

const h = vi.hoisted(() => {
  const idb = new Map<string, unknown>()
  const usbCalls: Array<{ path: string; range: string | null }> = []
  const httpAudioCalls: string[] = []
  const mediaCalls: string[] = []
  const scanListeners = new Set<(state: { phase: string; deviceId: string; cardId: string }) => void>()
  const connectors: {
    idbWrites: number
    usbConnected: boolean
    connection: { media: boolean }
    status: {
      available: boolean
      backend: string
      wasmCompile: boolean
      webgpuAdapter: boolean
      packageBase: string
      models: string[]
      defaultLidAdapter: string | null
      profile: string
      detail?: string
      errorCode?: string
      errorReason?: string
      httpStatus?: number
      manifestUrl?: string
    }
    statusCalls: number
    adapters: Map<string, FakeAdapter>
    decodeCalls: number
    audioBuffer: {
      duration: number
      sampleRate: number
      numberOfChannels: number
      length: number
      getChannelData: (ch: number) => Float32Array
    } | null
    failAudioPaths: Set<string>
    deferredAudio: Map<string, Promise<Response>>
    abortedAudio: string[]
    mediaLyricsImpl: (
      path: string,
    ) => Promise<{ text: string; source: 'sidecar' | 'embedded'; bytes?: number; etag?: string | null } | null>
    usbReadUsb: (path: string, range: string | null, signal?: AbortSignal) => Promise<Response | null>
    fetchImpl: typeof fetch
    playbackActive: boolean
    clapBusy: boolean
    scanState: { phase: string; deviceId: string; cardId: string }
  } = {
    idbWrites: 0,
    usbConnected: false,
    connection: { media: true },
    status: {
      available: true,
      backend: 'wasm',
      wasmCompile: true,
      webgpuAdapter: false,
      packageBase: 'https://example.test/models/wave-classifiers/v1/',
      models: ['ast-audioset', 'mms-lid'],
      defaultLidAdapter: 'mms-lid',
      profile: 'full',
    },
    adapters: new Map(),
    statusCalls: 0,
    decodeCalls: 0,
    audioBuffer: null,
    failAudioPaths: new Set(),
    deferredAudio: new Map(),
    abortedAudio: [],
    mediaLyricsImpl: async () => null,
    usbReadUsb: async (path) => {
      if (path.endsWith('.lrc')) return new Response(null, { status: 404 })
      return new Response(new Uint8Array([1, 2, 3]))
    },
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3])),
    playbackActive: false,
    clapBusy: false,
    scanState: { phase: 'idle', deviceId: '', cardId: '' },
  }
  return {
    idb,
    usbCalls,
    httpAudioCalls,
    mediaCalls,
    scanListeners,
    ...connectors,
  }
})

function resetHoisted(): void {
  h.idb.clear()
  h.usbCalls.length = 0
  h.httpAudioCalls.length = 0
  h.mediaCalls.length = 0
  h.scanListeners.clear()
  h.idbWrites = 0
  h.usbConnected = false
  h.connection.media = true
  h.status = {
    available: true,
    backend: 'wasm',
    wasmCompile: true,
    webgpuAdapter: false,
    packageBase: 'https://example.test/models/wave-classifiers/v1/',
    models: ['ast-audioset', 'mms-lid'],
    defaultLidAdapter: 'mms-lid',
    profile: 'full',
  }
  h.statusCalls = 0
  h.adapters.clear()
  h.adapters.set('ast-audioset', {
    loaded: false,
    loads: 0,
    runs: [],
    labels: () => [
      [0, 0.8],
      [137, 0.7],
    ],
  })
  h.adapters.set('mms-lid', {
    loaded: false,
    loads: 0,
    runs: [],
    labels: () => [
      [26, 0.99],
      [37, 0.01],
    ],
  })
  h.adapters.set('voxlingua-lid', {
    loaded: false,
    loads: 0,
    runs: [],
    labels: () => [
      [77, 0.99],
      [44, 0.01],
    ],
  })
  h.decodeCalls = 0
  h.failAudioPaths = new Set()
  h.deferredAudio = new Map()
  h.abortedAudio = []
  h.mediaLyricsImpl = async () => null
  h.usbReadUsb = async (path) => {
    if (path.endsWith('.lrc')) return new Response(null, { status: 404 })
    return new Response(new Uint8Array([1, 2, 3]))
  }
  h.fetchImpl = async () => new Response(new Uint8Array([1, 2, 3]))
  h.playbackActive = false
  h.clapBusy = false
  h.scanState = { phase: 'idle', deviceId: '', cardId: '' }
}

vi.mock('../../src/lib/idb', () => ({
  cacheGet: vi.fn(async (key: string) => {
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
  readUSB: (path: string, range?: string | null, signal?: AbortSignal) => {
    h.usbCalls.push({ path, range: range ?? null })
    return h.usbReadUsb(path, range ?? null, signal)
  },
}))

vi.mock('../../src/stores/library', async () => {
  const { ref } = await import('vue')
  return { tracks: ref<Array<Record<string, unknown>>>([]) }
})

vi.mock('../../src/stores/connection', () => ({
  http: {},
  connection: new Proxy(h.connection, {}),
}))

vi.mock('../../src/gateway/media', () => ({
  mediaLyrics: async (_http: unknown, path: string) => {
    h.mediaCalls.push(path)
    return h.mediaLyricsImpl(path)
  },
}))

vi.mock('../../src/cardmode/client', () => ({
  cardAudioUrl: (path: string) => `/files${path}`,
  onCardScanState: (listener: (state: { phase: string; deviceId: string; cardId: string }) => void) => {
    h.scanListeners.add(listener)
    listener(h.scanState)
    return () => h.scanListeners.delete(listener)
  },
}))

vi.mock('../../src/lib/waveModels', () => ({
  waveModelsStatus: async () => {
    h.statusCalls++
    return { ...h.status }
  },
  getWaveAdapter: (id: string) => {
    const state = h.adapters.get(id)
    if (!state) throw new Error(`No fake adapter ${id}`)
    const descriptor =
      id === 'ast-audioset'
        ? {
            adapterRevision: 1,
            modelRevision: '249a1fbf0286b40e7f1ed687a8ae396997bf7dc6',
            processorRevision: '249a1fbf0286b40e7f1ed687a8ae396997bf7dc6',
            dtype: 'q8',
            labelCount: 527,
          }
        : id === 'mms-lid'
          ? {
              adapterRevision: 1,
              modelRevision: '0a867d6b271b76c068b2ce43f7ecebb76c58205d',
              processorRevision: '0a867d6b271b76c068b2ce43f7ecebb76c58205d',
              dtype: 'q8',
              labelCount: 126,
            }
          : id === 'voxlingua-lid'
            ? {
                adapterRevision: 1,
                modelRevision: '746b6a8f7ec7687f637470086a401e77414bf02e',
                processorRevision: '746b6a8f7ec7687f637470086a401e77414bf02e',
                dtype: 'fp32',
                labelCount: 107,
              }
            : { adapterRevision: 1, modelRevision: 'rev-1', processorRevision: 'rev-1', dtype: 'fp32', labelCount: 4 }
    return {
      id,
      descriptor,
      async load() {
        state.loads++
        if (state.failLoad) throw new Error(state.failLoad)
        state.loaded = true
      },
      async run(samples: Float32Array, window = 0) {
        state.runs.push({ window, length: samples.length, first: samples[0] ?? 0 })
        state.lastSamples = samples
        if (state.failRun) throw new Error(state.failRun)
        return {
          adapter: id,
          ...descriptor,
          window,
          labels: state.labels(window, samples),
        }
      },
      async dispose() {
        state.loaded = false
      },
      isLoaded() {
        return state.loaded
      },
    }
  },
  disposeWaveModels: async () => {
    for (const adapter of h.adapters.values()) adapter.loaded = false
  },
}))

function makeDecodedBuffer(): void {
  const sampleRate = 8000
  const length = sampleRate * 30
  const left = new Float32Array(length).fill(0.5)
  const right = new Float32Array(length).fill(0.25)
  h.audioBuffer = {
    duration: 30,
    sampleRate,
    numberOfChannels: 2,
    length,
    getChannelData: (ch: number) => (ch === 0 ? left : right),
  }
}

class FakeAudioContext {
  async decodeAudioData(buffer: ArrayBuffer) {
    h.decodeCalls++
    if (new Uint8Array(buffer)[0] === 0) throw new Error('Unsupported audio codec')
    if (!h.audioBuffer) throw new Error('No decoded buffer fixture')
    return h.audioBuffer
  }
  async close() {}
}

function makeTracks(count: number, prefix = 't'): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    path: `/Music/${prefix}${i + 1}.mp3`,
    title: `${prefix}${i + 1}`,
    artist: 'Artist',
    durationMs: 30_000,
    addedAt: 1,
  }))
}

function installFetch(): void {
  h.fetchImpl = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const path = url.startsWith('/files') ? decodeURIComponent(url.slice('/files'.length)) : url
    const signal = init?.signal
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    h.httpAudioCalls.push(path)
    const deferred = h.deferredAudio.get(path)
    if (deferred) {
      return new Promise<Response>((resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            h.abortedAudio.push(path)
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
        void deferred.then(resolve, reject)
      })
    }
    if (h.failAudioPaths.has(path)) return new Response(new Uint8Array([0]))
    return new Response(new Uint8Array([1, 2, 3]))
  }
  vi.stubGlobal('fetch', h.fetchImpl)
}

function fakeDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let lastWaveIndexing: Awaited<ReturnType<typeof loadStore>>['waveIndexing'] | null = null

async function loadStore(before?: () => Promise<void> | void) {
  vi.resetModules()
  if (before) await before()
  const waveIndexing = await import('../../src/stores/waveIndexing')
  lastWaveIndexing = waveIndexing
  const library = await import('../../src/stores/library')
  const waveIndex = await import('../../src/stores/waveIndex')
  waveIndexing.configureWaveIndexingYield({
    playbackActive: () => h.playbackActive,
    clapBusy: () => h.clapBusy,
    pollMs: 10,
  })
  return { waveIndexing, library, waveIndex }
}

function setTracks(library: { tracks: { value: unknown } }, list: Array<Record<string, unknown>>): void {
  library.tracks.value = list
}

async function enableAndRun(waveIndexing: Awaited<ReturnType<typeof loadStore>>['waveIndexing']): Promise<void> {
  waveIndexing.setWaveIndexingEnabled(true)
  await waveIndexing.hydrateWaveIndexing()
  await waveIndexing.startWaveIndexing()
}

function readLocalRecord(waveIndex: Awaited<ReturnType<typeof loadStore>>['waveIndex']) {
  const raw = h.idb.get('wave-index-v1')
  if (!raw) return null
  const decoded = waveIndex.decodeWaveLocalRecord(raw)
  if (!decoded.ok) throw new Error(decoded.error)
  return decoded.value
}

beforeEach(() => {
  resetHoisted()
  makeDecodedBuffer()
  installFetch()
  vi.stubGlobal('AudioContext', FakeAudioContext)
  localStorage.removeItem('fiio-disc-host.wave-indexing.v1')
  localStorage.removeItem('fiio-disc-host.clap-auto-index-new.v1')
})

afterEach(() => {
  lastWaveIndexing?.setWaveIndexingEnabled(false)
  lastWaveIndexing = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Wave background indexing activation and pass planning', () => {
  it('does not treat an old CLAP consent as Wave consent and persists its own switch', async () => {
    localStorage.setItem('fiio-disc-host.clap-auto-index-new.v1', '1')
    const { waveIndexing, library } = await loadStore()
    setTracks(library, makeTracks(2))
    await waveIndexing.restoreWaveIndexing()
    expect(waveIndexing.waveIndexingState.enabled).toBe(false)
    expect(waveIndexing.waveIndexingState.downloadBytes).toBeGreaterThan(0)
    expect(h.httpAudioCalls).toEqual([])
    expect(h.mediaCalls).toEqual([])
    expect(h.decodeCalls).toBe(0)

    waveIndexing.setWaveIndexingEnabled(true)
    expect(localStorage.getItem('fiio-disc-host.wave-indexing.v1')).toBe('1')
    expect(waveIndexing.waveIndexingState.enabled).toBe(true)
    await waveIndexing.hydrateWaveIndexing()
    await waveIndexing.startWaveIndexing()
    expect(waveIndexing.waveIndexingState.complete).toBe(2)
  })

  it('runs AST on every window, loads MMS lazily only for vocal windows without text and decodes once per track', async () => {
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(2))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.status).toBe('done')
    expect(waveIndexing.waveIndexingState.complete).toBe(2)
    expect(waveIndexing.waveIndexingState.failed).toBe(0)
    expect(h.decodeCalls).toBe(2)
    const ast = h.adapters.get('ast-audioset')
    const mms = h.adapters.get('mms-lid')
    expect(ast?.loads).toBe(1)
    expect(ast?.runs).toHaveLength(6)
    expect(mms?.loads).toBe(1)
    expect(mms?.runs).toHaveLength(6)
    // 3 windows each; decoded mono, resampled from 8 kHz to the adapters' 16 kHz.
    expect(ast?.runs.map((run) => run.window)).toEqual([0, 1, 2, 0, 1, 2])
    expect(ast?.runs.every((run) => run.length === 160_000)).toBe(true)
    expect(ast?.runs[0]?.first).toBeCloseTo(0.375, 5)
    // Decoded/resampled windows are zeroed and released after the track.
    expect(ast?.lastSamples?.[0]).toBe(0)
    const record = readLocalRecord(waveIndex)
    expect(record?.pending.size).toBe(2)
    for (const track of record?.pending.values() ?? []) {
      expect(track.results.has('ast-audioset')).toBe(true)
      expect(track.results.has('mms-lid')).toBe(true)
      expect(track.lyrics?.state).toBe('absent')
    }
  })

  it('does not decode audio on a second unchanged pass and persists progress in batches', async () => {
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(7))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.complete).toBe(7)
    expect(h.decodeCalls).toBe(7)
    const reads = h.httpAudioCalls.length
    const writes = h.idbWrites
    // 7 tracks with batch size 5 -> at most two local commits.
    expect(writes).toBeLessThanOrEqual(2)
    expect(writes).toBeGreaterThan(0)

    await waveIndexing.startWaveIndexing()
    expect(h.decodeCalls).toBe(7)
    expect(h.httpAudioCalls.length).toBe(reads)
    expect(waveIndexing.waveIndexingState.complete).toBe(7)

    const rescanAudioReads = h.httpAudioCalls.length
    const rescanMedia = h.mediaCalls.length
    await waveIndexing.rescanWaveIndexing()
    // Rescan rechecks lyrics (hash) but still never decodes audio when nothing changed.
    expect(h.decodeCalls).toBe(7)
    expect(h.httpAudioCalls.length).toBe(rescanAudioReads)
    expect(h.mediaCalls.length).toBe(rescanMedia + 7)
    expect(waveIndexing.waveIndexingState.complete).toBe(7)
    const record = readLocalRecord(waveIndex)
    expect(record?.pending.size).toBe(7)
  })

  it('skips audio LID when AST shows no vocal windows (MMS is never loaded)', async () => {
    const ast = h.adapters.get('ast-audioset')
    if (ast) ast.labels = () => [[137, 0.8]]
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.complete).toBe(1)
    expect(h.decodeCalls).toBe(1)
    const mms = h.adapters.get('mms-lid')
    expect(mms?.loads).toBe(0)
    expect(mms?.runs).toHaveLength(0)
    const record = readLocalRecord(waveIndex)
    const result = record?.pending.get('/Music/t1.mp3')?.results.get('mms-lid')
    expect(result?.state).toBe('unknown')
    expect(result?.source).toBe('audio')
  })

  it.each(['adapterRevision', 'modelRevision'] as const)(
    're-indexes card snapshot results after a registry %s change with empty pending',
    async (field) => {
      const first = await loadStore()
      setTracks(first.library, makeTracks(1))
      await enableAndRun(first.waveIndexing)
      expect(first.waveIndexing.waveIndexingState.complete).toBe(1)
      expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(3)
      expect(h.adapters.get('mms-lid')?.runs).toHaveLength(3)

      // Simulate a successful Host sync: results live in the card snapshot and pending is empty.
      const local = readLocalRecord(first.waveIndex)
      if (!local) throw new Error('missing local record')
      const synced = {
        ...local,
        card: { ...local.card, snapshot: first.waveIndex.composeWaveWorkingSnapshot(local) },
        pending: new Map(),
      }
      h.idb.set('wave-index-v1', first.waveIndex.encodeWaveLocalRecord(synced))
      first.waveIndexing.setWaveIndexingEnabled(false)
      localStorage.setItem('fiio-disc-host.wave-indexing.v1', '1')

      const { waveIndexing, library } = await loadStore()
      setTracks(library, makeTracks(1))
      const domain = await import('../../src/domain/waveClassifiers')
      const astDescriptor = domain.WAVE_ADAPTERS.find((item) => item.id === 'ast-audioset')
      if (!astDescriptor) throw new Error('missing AST descriptor')
      const originalRevision = astDescriptor.adapterRevision
      const originalModel = astDescriptor.modelRevision
      if (field === 'adapterRevision') {
        ;(astDescriptor as { adapterRevision: number }).adapterRevision = originalRevision + 1
      } else {
        ;(astDescriptor as { modelRevision: string }).modelRevision = `${originalModel}-next`
      }
      try {
        await waveIndexing.hydrateWaveIndexing()
        await waveIndexing.startWaveIndexing()
        // Only AST is obsolete after the revision; its old card result stays in
        // the snapshot and MMS is not recomputed.
        expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(6)
        expect(h.adapters.get('mms-lid')?.runs).toHaveLength(3)
        expect(h.decodeCalls).toBe(2)
        expect(waveIndexing.waveIndexingState.complete).toBe(1)
        expect(waveIndexing.waveIndexingState.failed).toBe(0)
      } finally {
        ;(astDescriptor as { adapterRevision: number }).adapterRevision = originalRevision
        ;(astDescriptor as { modelRevision: string }).modelRevision = originalModel
      }
    },
  )

  it('re-runs missing work after a registry revision and picks up an updated library automatically', async () => {
    const { waveIndexing, library } = await loadStore()
    const domain = await import('../../src/domain/waveClassifiers')
    const astDescriptor = domain.WAVE_ADAPTERS.find((item) => item.id === 'ast-audioset')
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.complete).toBe(1)
    expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(3)

    if (!astDescriptor) throw new Error('missing AST descriptor')
    const originalRevision = astDescriptor.adapterRevision
    ;(astDescriptor as { adapterRevision: number }).adapterRevision = originalRevision + 1
    try {
      await waveIndexing.startWaveIndexing()
      // The AST version changed, so only AST is missing again; MMS stays valid.
      expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(6)
      expect(h.adapters.get('mms-lid')?.runs).toHaveLength(3)
      expect(waveIndexing.waveIndexingState.complete).toBe(1)

      setTracks(library, [
        ...makeTracks(1),
        { path: '/Music/new.mp3', title: 'new', artist: 'Artist', durationMs: 30_000, addedAt: 1 },
      ])
      await vi.waitFor(() => expect(waveIndexing.waveIndexingState.complete).toBe(2), { timeout: 2500 })
      expect(h.decodeCalls).toBe(3) // t1 first pass, t1 AST-version pass, one decode for the new track
    } finally {
      ;(astDescriptor as { adapterRevision: number }).adapterRevision = originalRevision
    }
  })
})

describe('lyrics resolution and sidecar updates', () => {
  it('uses Host media lyrics for confident text, skips MMS and writes a lyric-derived LID result', async () => {
    h.mediaLyricsImpl = async (path) =>
      path === '/Music/t1.mp3' ? { text: RUSSIAN_TEXT, source: 'sidecar', bytes: 64, etag: '"lrc1"' } : null
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(2))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.complete).toBe(2)
    expect(h.decodeCalls).toBe(2)
    expect(h.mediaCalls).toEqual(['/Music/t1.mp3', '/Music/t2.mp3'])
    expect(h.adapters.get('mms-lid')?.loads).toBe(1) // only t2 had no lyrics
    const record = readLocalRecord(waveIndex)
    const first = record?.pending.get('/Music/t1.mp3')
    expect(first?.lyrics?.state).toBe('confident')
    expect(first?.lyrics?.extra?.via).toBe('host')
    const lid = first?.results.get('mms-lid')
    expect(lid?.source).toBe('lyrics')
    expect(lid?.labels).toEqual([[26, 10_000]])
    expect(h.adapters.get('mms-lid')?.runs.filter((run) => run.window === 0)).toHaveLength(1)
  })

  it('uses already available text without issuing lyric IO', async () => {
    const { waveIndexing, library, waveIndex } = await loadStore()
    const availability = await import('../../src/stores/lyricsAvailability')
    availability.rememberAvailableLyrics('/Music/t1.mp3', ENGLISH_TEXT, 'sidecar')
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(h.mediaCalls).toEqual([])
    expect(h.decodeCalls).toBe(1)
    expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(3)
    expect(h.adapters.get('mms-lid')?.runs).toHaveLength(0)
    const record = readLocalRecord(waveIndex)
    const track = record?.pending.get('/Music/t1.mp3')
    expect(track?.lyrics?.state).toBe('confident')
    expect(track?.results.get('mms-lid')?.source).toBe('lyrics')
    expect(track?.results.get('mms-lid')?.labels).toEqual([[2, 10_000]])
  })

  it('distinguishes a lyric read error from absence and retries it later', async () => {
    let fail = true
    h.mediaLyricsImpl = async () => {
      if (fail) throw new Error('HTTP 500 reading lyrics')
      return null
    }
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.complete).toBe(0)
    expect(waveIndexing.waveIndexingState.failed).toBe(1)
    let record = readLocalRecord(waveIndex)
    expect(record?.errors.get('/Music/t1.mp3')?.get('lyrics')?.code).toBe('lyrics-read')
    expect(record?.pending.get('/Music/t1.mp3')?.lyrics).toBeUndefined()
    // AST still ran because it does not depend on the lyric text.
    expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(3)
    expect(h.adapters.get('mms-lid')?.runs).toHaveLength(0)

    fail = false
    await waveIndexing.retryFailedWaveIndexing()
    expect(waveIndexing.waveIndexingState.complete).toBe(1)
    expect(waveIndexing.waveIndexingState.failed).toBe(0)
    record = readLocalRecord(waveIndex)
    expect(record?.pending.get('/Music/t1.mp3')?.lyrics?.state).toBe('absent')
    expect(record?.pending.get('/Music/t1.mp3')?.results.has('mms-lid')).toBe(true)
    expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(3) // AST was not repeated
    expect(h.adapters.get('mms-lid')?.runs).toHaveLength(3)
  })

  it('reports a lyrics read error on forced rescan while keeping the old lyrics check', async () => {
    let fail = false
    h.mediaLyricsImpl = async () => {
      if (fail) throw new Error('HTTP 500 reading lyrics')
      return { text: RUSSIAN_TEXT, source: 'sidecar', bytes: 64, etag: '"lrc1"' }
    }
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.complete).toBe(1)
    expect(waveIndexing.waveIndexingState.failed).toBe(0)
    expect(readLocalRecord(waveIndex)?.pending.get('/Music/t1.mp3')?.lyrics?.state).toBe('confident')

    fail = true
    await waveIndexing.rescanWaveIndexing()
    expect(waveIndexing.waveIndexingState.complete).toBe(0)
    expect(waveIndexing.waveIndexingState.failed).toBe(1)
    const record = readLocalRecord(waveIndex)
    expect(record?.errors.get('/Music/t1.mp3')?.get('lyrics')?.code).toBe('lyrics-read')
    // The previous valid check is kept in the background and is not reported as success.
    expect(record?.pending.get('/Music/t1.mp3')?.lyrics?.state).toBe('confident')
    expect(waveIndexing.waveIndexingState.status).toBe('done')
  })

  it('detects a changed sidecar on rescan and replaces the audio result without decoding audio again', async () => {
    let lyrics: { text: string; source: 'sidecar'; etag: string } | null = null
    h.mediaLyricsImpl = async () => lyrics
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(h.decodeCalls).toBe(1)
    let record = readLocalRecord(waveIndex)
    expect(record?.pending.get('/Music/t1.mp3')?.results.get('mms-lid')?.source).toBe('audio')

    lyrics = {
      text: RUSSIAN_TEXT,
      source: 'sidecar',
      etag: '"lrc-v2"',
    }
    await waveIndexing.rescanWaveIndexing()
    expect(h.decodeCalls).toBe(1) // no audio decode for a lyrics-only change
    expect(h.adapters.get('mms-lid')?.runs).toHaveLength(3)
    record = readLocalRecord(waveIndex)
    const result = record?.pending.get('/Music/t1.mp3')?.results.get('mms-lid')
    expect(result?.source).toBe('lyrics')
    expect(result?.labels).toEqual([[26, 10_000]])
    expect(record?.pending.get('/Music/t1.mp3')?.lyrics?.extra?.etag).toBe('"lrc-v2"')

    lyrics = {
      text: ENGLISH_TEXT,
      source: 'sidecar',
      etag: '"lrc-v3"',
    }
    await waveIndexing.rescanWaveIndexing()
    expect(h.decodeCalls).toBe(1)
    record = readLocalRecord(waveIndex)
    const updated = record?.pending.get('/Music/t1.mp3')?.results.get('mms-lid')
    expect(updated?.source).toBe('lyrics')
    expect(updated?.labels).toEqual([[2, 10_000]])
    expect(waveIndexing.waveIndexingState.complete).toBe(1)
  })
})

describe('USB lyrics IO, sidecar/embedded and counters', () => {
  function flacWithLyrics(lyrics: string): Uint8Array {
    const str = (text: string) => Array.from(new TextEncoder().encode(text))
    const le32 = (value: number) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]
    const streaminfo = [
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      44100 >> 12,
      (44100 >> 4) & 0xff,
      ((44100 & 0xf) << 4) | ((2 - 1) << 1) | (((16 - 1) >> 4) & 1),
      (((16 - 1) & 0xf) << 4) | (Math.floor(480_000 / 2 ** 32) & 0xf),
      (480_000 >> 24) & 0xff,
      (480_000 >> 16) & 0xff,
      (480_000 >> 8) & 0xff,
      480_000 & 0xff,
      0,
      0,
    ]
    const comment: number[] = [...le32(4), ...str('test'), ...le32(1)]
    const entry = `LYRICS=${lyrics}`
    comment.push(...le32(entry.length), ...str(entry))
    const blocks: number[][] = [
      [0, ...streaminfo],
      [4, ...comment],
    ]
    const bytes = [...str('fLaC')]
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]
      if (!block) continue
      const [type = 0, ...body] = block
      const size = body.length
      bytes.push(
        (i === blocks.length - 1 ? 0x80 : 0) | type,
        (size >>> 16) & 0xff,
        (size >>> 8) & 0xff,
        size & 0xff,
        ...body,
      )
    }
    return Uint8Array.from(bytes)
  }

  function installUsbFiles(files: Record<string, Uint8Array | { status: number }>): void {
    h.usbConnected = true
    h.usbReadUsb = async (path, range, signal) => {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const item = files[path]
      if (!item) return new Response(null, { status: 404 })
      if (!(item instanceof Uint8Array)) return new Response(null, { status: item.status })
      if (range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range)
        const start = match ? Number(match[1]) : 0
        const endRaw = match ? Number(match[2]) : item.length - 1
        const end = Math.min(item.length - 1, endRaw)
        if (start > end || start >= item.length) return new Response(null, { status: 416 })
        const body = item.slice(start, end + 1)
        return new Response(body as unknown as BodyInit, {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end}/${item.length}` },
        })
      }
      return new Response(item as unknown as BodyInit, {
        status: 200,
        headers: { 'Content-Length': String(item.length) },
      })
    }
  }

  it('reads a USB .lrc sidecar without reading embedded tags or using Host media', async () => {
    const lyrics = RUSSIAN_TEXT
    installUsbFiles({
      '/Music/t1.mp3': new Uint8Array([1, 2, 3]),
      '/Music/t1.lrc': new TextEncoder().encode(lyrics),
    })
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(h.mediaCalls).toEqual([])
    expect(h.httpAudioCalls).toEqual([])
    // Audio read once plus one sidecar read; no embedded head scan.
    expect(h.usbCalls.filter((call) => call.path === '/Music/t1.mp3')).toEqual([{ path: '/Music/t1.mp3', range: null }])
    expect(h.usbCalls.filter((call) => call.path === '/Music/t1.lrc')).toHaveLength(1)
    expect(h.decodeCalls).toBe(1)
    const record = readLocalRecord(waveIndex)
    const track = record?.pending.get('/Music/t1.mp3')
    expect(track?.lyrics?.extra?.via).toBe('usb-sidecar')
    expect(track?.results.get('mms-lid')?.source).toBe('lyrics')
  })

  it('falls back to USB embedded tags through the scanner parser when no .lrc exists', async () => {
    const lyrics = '[00:01.00]We are walking home beneath the quiet morning sky, every street is waking up.'
    const flac = flacWithLyrics(lyrics)
    installUsbFiles({
      '/Music/t1.flac': flac,
    })
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, [
      { path: '/Music/t1.flac', title: 't1', durationMs: 30_000, addedAt: 1, hasEmbeddedLyrics: false },
    ])
    await enableAndRun(waveIndexing)
    expect(h.mediaCalls).toEqual([])
    expect(h.decodeCalls).toBe(1)
    expect(h.usbCalls.some((call) => call.path === '/Music/t1.lrc')).toBe(true)
    expect(h.usbCalls.some((call) => call.path === '/Music/t1.flac' && call.range === 'bytes=0-16383')).toBe(true)
    const record = readLocalRecord(waveIndex)
    const track = record?.pending.get('/Music/t1.flac')
    expect(track?.lyrics?.state).toBe('confident')
    expect(track?.lyrics?.extra?.via).toBe('usb-embedded')
    expect(track?.results.get('mms-lid')?.source).toBe('lyrics')
    expect(track?.results.get('mms-lid')?.labels).toEqual([[2, 10_000]])
  })
})

describe('failures, cancellation, yielding and adapters', () => {
  it('records a missing codec per track and continues, then retries only the failed track', async () => {
    h.failAudioPaths.add('/Music/t2.mp3')
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(3))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.complete).toBe(2)
    expect(waveIndexing.waveIndexingState.failed).toBe(1)
    expect(waveIndexing.waveIndexingState.status).toBe('done')
    expect(h.decodeCalls).toBe(3)
    let record = readLocalRecord(waveIndex)
    expect(record?.errors.get('/Music/t2.mp3')?.get('ast-audioset')?.code).toBe('no-codec')
    expect(record?.errors.get('/Music/t2.mp3')?.get('mms-lid')?.code).toBe('no-codec')
    expect(record?.pending.get('/Music/t2.mp3')?.results.size ?? 0).toBe(0)

    h.failAudioPaths.delete('/Music/t2.mp3')
    await waveIndexing.retryFailedWaveIndexing()
    expect(waveIndexing.waveIndexingState.complete).toBe(3)
    expect(waveIndexing.waveIndexingState.failed).toBe(0)
    expect(h.decodeCalls).toBe(4) // only the failed track was decoded again
    record = readLocalRecord(waveIndex)
    expect(record?.pending.get('/Music/t2.mp3')?.results.has('mms-lid')).toBe(true)
  })

  it('keeps the other adapter when one adapter fails and records only its error', async () => {
    const mms = h.adapters.get('mms-lid')
    if (mms) mms.failRun = 'MMS runtime failed'
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(1))
    await enableAndRun(waveIndexing)
    expect(waveIndexing.waveIndexingState.failed).toBe(1)
    const record = readLocalRecord(waveIndex)
    const pending = record?.pending.get('/Music/t1.mp3')
    expect(pending?.results.has('ast-audioset')).toBe(true)
    expect(pending?.results.has('mms-lid')).toBe(false)
    expect(record?.errors.get('/Music/t1.mp3')?.get('mms-lid')?.code).toBe('adapter-failed')

    if (mms) mms.failRun = undefined
    await waveIndexing.retryFailedWaveIndexing()
    expect(waveIndexing.waveIndexingState.complete).toBe(1)
    expect(h.decodeCalls).toBe(2) // AST was already stored, only missing LID needed audio windows
    expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(3)
  })

  it('pauses mid-track, persists prior progress and resumes the interrupted track without redoing finished work', async () => {
    const gate = fakeDeferred<Response>()
    h.deferredAudio.set('/Music/t2.mp3', gate.promise)
    const { waveIndexing, library, waveIndex } = await loadStore()
    setTracks(library, makeTracks(3))
    waveIndexing.setWaveIndexingEnabled(true)
    await vi.waitFor(() => expect(h.httpAudioCalls).toContain('/Music/t2.mp3'))
    waveIndexing.pauseWaveIndexing()
    await vi.waitFor(() => expect(waveIndexing.waveIndexingState.status).toBe('paused'))
    expect(h.abortedAudio).toContain('/Music/t2.mp3')
    await vi.waitFor(() => {
      const record = readLocalRecord(waveIndex)
      expect(record?.pending.has('/Music/t1.mp3')).toBe(true)
    })
    const paused = readLocalRecord(waveIndex)
    expect(paused?.pending.has('/Music/t1.mp3')).toBe(true)
    expect(paused?.pending.get('/Music/t2.mp3')?.results.size ?? 0).toBe(0)

    h.deferredAudio.delete('/Music/t2.mp3')
    await waveIndexing.startWaveIndexing()
    expect(waveIndexing.waveIndexingState.status).toBe('done')
    expect(waveIndexing.waveIndexingState.complete).toBe(3)
    expect(h.decodeCalls).toBe(3) // interrupted track not decoded; finished t1 not decoded again
    expect(h.adapters.get('ast-audioset')?.runs).toHaveLength(9)
  })

  it('yields to playback and CLAP before reading audio', async () => {
    h.playbackActive = true
    const { waveIndexing, library } = await loadStore()
    setTracks(library, makeTracks(1))
    waveIndexing.setWaveIndexingEnabled(true)
    await vi.waitFor(() => expect(waveIndexing.waveIndexingState.waitingFor).toBe('playback'))
    expect(h.httpAudioCalls).toEqual([])
    expect(h.decodeCalls).toBe(0)

    h.playbackActive = false
    h.clapBusy = true
    await vi.waitFor(() => expect(waveIndexing.waveIndexingState.waitingFor).toBe('clap'))
    expect(h.httpAudioCalls).toEqual([])

    h.clapBusy = false
    await vi.waitFor(() => expect(waveIndexing.waveIndexingState.status).toBe('done'))
    expect(h.decodeCalls).toBe(1)
  })

  it('cancels the active read when the card changes without saving an error', async () => {
    const gate = fakeDeferred<Response>()
    h.deferredAudio.set('/Music/t1.mp3', gate.promise)
    h.scanState = { phase: 'ready', deviceId: 'dev1', cardId: 'card1' }
    const { waveIndexing, library } = await loadStore()
    setTracks(library, makeTracks(1))
    waveIndexing.setWaveIndexingEnabled(true)
    await vi.waitFor(() => expect(h.httpAudioCalls).toContain('/Music/t1.mp3'))
    await vi.waitFor(() => expect(h.scanListeners.size).toBe(1))
    const next = { phase: 'ready', deviceId: 'dev2', cardId: 'card2' }
    h.scanState = next
    for (const listener of h.scanListeners) listener(next)
    await vi.waitFor(() => expect(h.abortedAudio).toContain('/Music/t1.mp3'))
    await vi.waitFor(() => expect(waveIndexing.waveIndexingState.currentPath).toBe(''))
    expect(waveIndexing.waveIndexingState.failed).toBe(0)
    expect(h.decodeCalls).toBe(0)
  })

  it('automatically runs a test adapter added to the registry without editing the queue', async () => {
    const descriptor = {
      id: 'test-emotion-v1',
      runtime: 'onnx' as const,
      adapterRevision: 1,
      modelRepository: 'test/emotion',
      modelRevision: 'rev-1',
      processorRepository: 'test/emotion',
      processorRevision: 'rev-1',
      dtype: 'fp32' as const,
      weightsFile: 'model.onnx',
      weightsBytes: 2048,
      weightsSha256: '0'.repeat(64),
      processor: {
        samplingRate: 16000,
        featureSize: 60,
        maxSeconds: 10,
        doNormalize: true,
        paddingValue: 0,
        returnAttentionMask: false,
      },
      labelCount: 4,
      input: 'audio-window' as const,
      runCondition: 'every-audio-window' as const,
      license: { id: 'MIT', baseModel: 'test', baseRevision: 'rev-1', sourceUrl: 'https://example.test' },
    }
    h.status.models = ['ast-audioset', 'mms-lid', 'test-emotion-v1']
    h.adapters.set('test-emotion-v1', {
      loaded: false,
      loads: 0,
      runs: [],
      labels: () => [[2, 0.8]],
    })
    const { waveIndexing, library, waveIndex } = await loadStore(async () => {
      const domain = await import('../../src/domain/waveClassifiers')
      const registry = domain.WAVE_ADAPTERS as unknown as Array<Record<string, unknown>>
      registry.push(descriptor)
    })
    try {
      setTracks(library, makeTracks(1))
      await enableAndRun(waveIndexing)
      expect(waveIndexing.waveIndexingState.complete).toBe(1)
      const adapter = h.adapters.get('test-emotion-v1')
      expect(adapter?.loads).toBe(1)
      expect(adapter?.runs).toHaveLength(3)
      const record = readLocalRecord(waveIndex)
      expect(record?.pending.get('/Music/t1.mp3')?.results.has('test-emotion-v1')).toBe(true)
    } finally {
      const domain = await import('../../src/domain/waveClassifiers')
      const registry = domain.WAVE_ADAPTERS as unknown as Array<Record<string, unknown>>
      const index = registry.findIndex((item) => item.id === 'test-emotion-v1')
      if (index >= 0) registry.splice(index, 1)
    }
  })

  it('reports a missing manifest path without loading models and recovers on explicit retry', async () => {
    h.status = {
      available: false,
      backend: 'wasm',
      wasmCompile: true,
      webgpuAdapter: false,
      packageBase: 'https://example.test/models/wave-classifiers/v1/',
      manifestUrl: 'https://example.test/models/wave-classifiers/v1/manifest.json',
      models: [],
      defaultLidAdapter: null,
      profile: '',
      errorCode: 'package-missing',
      errorReason: 'manifest-not-found',
      httpStatus: 404,
      detail:
        'Wave model package manifest is missing (404): https://example.test/models/wave-classifiers/v1/manifest.json',
    }
    const { waveIndexing, library } = await loadStore()
    setTracks(library, makeTracks(2))
    waveIndexing.setWaveIndexingEnabled(true)
    await waveIndexing.hydrateWaveIndexing()
    await waveIndexing.startWaveIndexing()
    expect(waveIndexing.waveIndexingState.status).toBe('error')
    expect(waveIndexing.waveIndexingState.lastError).toContain('missing (404)')
    expect(waveIndexing.waveIndexingState.lastErrorCode).toBe('package-missing')
    expect(waveIndexing.waveIndexingState.lastErrorReason).toBe('manifest-not-found')
    expect(waveIndexing.waveIndexingState.lastErrorStatus).toBe(404)
    expect(waveIndexing.waveIndexingState.lastErrorUrl).toBe(
      'https://example.test/models/wave-classifiers/v1/manifest.json',
    )
    // No weights or audio are requested while the manifest is missing.
    expect(h.statusCalls).toBe(1)
    expect(h.httpAudioCalls).toEqual([])
    expect(h.decodeCalls).toBe(0)
    expect(h.adapters.get('ast-audioset')?.loads).toBe(0)
    expect(h.adapters.get('mms-lid')?.loads).toBe(0)

    // New library changes do not auto-retry the missing package in a loop.
    setTracks(library, makeTracks(3))
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(h.statusCalls).toBe(1)
    expect(h.decodeCalls).toBe(0)

    h.status = {
      available: true,
      backend: 'wasm',
      wasmCompile: true,
      webgpuAdapter: false,
      packageBase: 'https://example.test/models/wave-classifiers/v1/',
      manifestUrl: 'https://example.test/models/wave-classifiers/v1/manifest.json',
      models: ['ast-audioset', 'mms-lid'],
      defaultLidAdapter: 'mms-lid',
      profile: 'full',
    }
    await waveIndexing.retryFailedWaveIndexing()
    expect(waveIndexing.waveIndexingState.status).toBe('done')
    expect(waveIndexing.waveIndexingState.complete).toBe(3)
    expect(waveIndexing.waveIndexingState.lastError).toBe('')
    expect(waveIndexing.waveIndexingState.lastErrorCode).toBe('')
    expect(waveIndexing.waveIndexingState.lastErrorReason).toBe('')
    expect(waveIndexing.waveIndexingState.lastErrorStatus).toBe(0)
    expect(waveIndexing.waveIndexingState.lastErrorUrl).toBe('')
    expect(h.statusCalls).toBe(2)
    expect(h.decodeCalls).toBe(3)
  })

  it('keeps HTTP 500 and invalid JSON details from the model status', async () => {
    h.status = {
      available: false,
      backend: 'wasm',
      wasmCompile: true,
      webgpuAdapter: false,
      packageBase: 'https://example.test/models/wave-classifiers/v1/',
      manifestUrl: 'https://example.test/models/wave-classifiers/v1/manifest.json',
      models: [],
      defaultLidAdapter: null,
      profile: '',
      errorCode: 'package-missing',
      errorReason: 'manifest-http-error',
      httpStatus: 500,
      detail: 'Wave model package manifest request failed (500)',
    }
    const first = await loadStore()
    setTracks(first.library, makeTracks(1))
    await enableAndRun(first.waveIndexing)
    expect(first.waveIndexing.waveIndexingState.lastErrorCode).toBe('package-missing')
    expect(first.waveIndexing.waveIndexingState.lastErrorReason).toBe('manifest-http-error')
    expect(first.waveIndexing.waveIndexingState.lastErrorStatus).toBe(500)

    h.status = {
      ...h.status,
      errorCode: 'package-invalid',
      errorReason: 'manifest-invalid-json',
      httpStatus: 200,
      detail: 'Wave model package manifest is not JSON',
    }
    first.waveIndexing.setWaveIndexingEnabled(false)
    localStorage.setItem('fiio-disc-host.wave-indexing.v1', '1')
    const second = await loadStore()
    setTracks(second.library, makeTracks(1))
    await enableAndRun(second.waveIndexing)
    expect(second.waveIndexing.waveIndexingState.lastErrorCode).toBe('package-invalid')
    expect(second.waveIndexing.waveIndexingState.lastErrorReason).toBe('manifest-invalid-json')
    expect(second.waveIndexing.waveIndexingState.lastErrorStatus).toBe(200)
    expect(second.waveIndexing.waveIndexingState.lastErrorUrl).toBe(
      'https://example.test/models/wave-classifiers/v1/manifest.json',
    )
  })
})
