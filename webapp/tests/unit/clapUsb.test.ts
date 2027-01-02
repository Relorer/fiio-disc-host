import { afterEach, expect, it, vi } from 'vitest'
import { CLAP_MODEL_ID, clapProfileKey } from '../../src/domain/clap'
import { ClapAudioReader } from '../../src/stores/clapAudio'
import { clapState, clapStats, createWaveScorer, startClapIndexing } from '../../src/stores/clap'

const usb = vi.hoisted(() => ({ isUsbConnected: vi.fn(() => true), readUSB: vi.fn() }))
const idb = vi.hoisted(() => ({
  cacheGet: vi.fn<(key: string) => Promise<unknown>>(),
  cacheSet: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  cacheSetChecked: vi.fn<(key: string, value: unknown) => Promise<boolean>>(),
  cacheDeleteChecked: vi.fn<(key: string) => Promise<boolean>>(),
  cacheDelete: vi.fn<(key: string) => Promise<void>>(),
}))
const library = vi.hoisted(() => ({
  tracks: {
    value: [
      { path: '/Music/a.mp3', title: 'a' },
      { path: '/Music/b.mp3', title: 'b' },
    ] as { path: string; title: string; durationMs?: number; addedAt?: number }[],
  },
}))
vi.mock('../../src/stores/usb', () => usb)
vi.mock('../../src/cardmode/client', () => ({ cardAudioUrl: (path: string) => '/files' + path }))
vi.mock('../../src/stores/hostState', () => ({ dislikedSet: { value: new Set() } }))
vi.mock('../../src/stores/library', () => library)
vi.mock('../../src/lib/idb', () => idb)
vi.mock('../../src/i18n', () => ({ t: (key: string) => key }))
vi.mock('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2', () => ({
  env: {},
  AutoProcessor: { from_pretrained: () => () => ({}) },
  ClapAudioModelWithProjection: {
    from_pretrained: () => () => ({ audio_embeds: { data: new Float32Array(512).fill(1) } }),
  },
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  usb.isUsbConnected.mockReturnValue(true)
  usb.readUSB.mockReset()
  idb.cacheGet.mockReset()
  idb.cacheGet.mockResolvedValue(undefined)
  idb.cacheSet.mockReset()
  idb.cacheSetChecked.mockReset()
  idb.cacheDeleteChecked.mockReset()
  idb.cacheDelete.mockReset()
  idb.cacheSet.mockResolvedValue(undefined)
  idb.cacheSetChecked.mockResolvedValue(true)
  idb.cacheDeleteChecked.mockResolvedValue(true)
  idb.cacheDelete.mockResolvedValue(undefined)
  library.tracks.value = [
    { path: '/Music/a.mp3', title: 'a' },
    { path: '/Music/b.mp3', title: 'b' },
  ]
})

it('serializes entire cable reads while CLAP workers run concurrently', async () => {
  const reader = new ClapAudioReader()
  let finish!: () => void
  const response = new Response(
    new ReadableStream({
      start(controller) {
        finish = () => controller.close()
      },
    }),
  )
  usb.readUSB.mockResolvedValueOnce(response).mockResolvedValueOnce(new Response('second'))
  const tasks = [reader.read('/a'), reader.read('/b')]
  await vi.waitFor(() => expect(response.bodyUsed).toBe(true))
  expect(usb.readUSB).toHaveBeenCalledTimes(1)
  finish()
  const [, second] = await Promise.all(tasks)
  expect(new TextDecoder().decode(second)).toBe('second')
})

it('restarts only the interrupted read when the cable session recovers', async () => {
  vi.useFakeTimers()
  usb.readUSB
    .mockImplementationOnce(() => {
      usb.isUsbConnected.mockReturnValue(false)
      setTimeout(() => usb.isUsbConnected.mockReturnValue(true), 500)
      return null
    })
    .mockResolvedValueOnce(new Response('recovered'))
  const task = new ClapAudioReader().read('/Music/test.mp3')
  await vi.advanceTimersByTimeAsync(600)
  expect(new TextDecoder().decode(await task)).toBe('recovered')
  expect(usb.readUSB).toHaveBeenCalledTimes(2)
})

it('keeps network reads for runs without a cable', async () => {
  usb.isUsbConnected.mockReturnValue(false)
  const fetch = vi.fn().mockResolvedValue(new Response('audio'))
  vi.stubGlobal('fetch', fetch)
  await new ClapAudioReader().read('/a')
  expect(fetch).toHaveBeenCalledWith('/files/a', expect.anything())
  expect(usb.readUSB).not.toHaveBeenCalled()
})

it('pauses without blacklisting on disconnect, then resumes indexing entirely over USB', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn().mockRejectedValue(Error('Wi-Fi disabled'))
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('window', {
    AudioContext: class {
      decodeAudioData() {
        return {
          duration: 1,
          sampleRate: 48000,
          numberOfChannels: 1,
          length: 48000,
          getChannelData: () => new Float32Array(48000),
        }
      }
      close() {
        return Promise.resolve()
      }
    },
  })
  clapState.concurrencyMode = 2
  clapState.pacingMs = 0
  usb.readUSB.mockImplementationOnce(() => {
    usb.isUsbConnected.mockReturnValue(false)
    return null
  })
  const run = startClapIndexing()
  await vi.advanceTimersByTimeAsync(6500)
  await run
  expect(clapState.lastError).toBe('clap_usb_paused')
  expect(clapState.status).toBe('paused')
  expect(clapStats.value.failed).toBe(0)
  usb.isUsbConnected.mockReturnValue(true)
  usb.readUSB.mockImplementation(() => new Response('audio'))
  await startClapIndexing()
  expect(clapState.status).toBe('done')
  expect(clapStats.value.indexed).toBe(2)
  const liked = new Set(['/Music/a.mp3'])
  const iterations = vi.spyOn(liked, Symbol.iterator)
  const score = createWaveScorer(liked)
  for (let i = 0; i < 1000; i++) expect(score('/Music/b.mp3', '/Music/a.mp3')).toBeCloseTo(1)
  expect(iterations).toHaveBeenCalledTimes(1)
  expect(score('/missing', null)).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

const PROFILE = { model: CLAP_MODEL_ID, dtype: 'q8' as const, windows: 3 as const }
const PROFILE_KEY = clapProfileKey(PROFILE)

function stubAudioWindow(): void {
  vi.stubGlobal('window', {
    AudioContext: class {
      decodeAudioData() {
        return {
          duration: 1,
          sampleRate: 48000,
          numberOfChannels: 1,
          length: 48000,
          getChannelData: () => new Float32Array(48000),
        }
      }
      close() {
        return Promise.resolve()
      }
    },
  })
}

function stubUsbReads(failing: string[] = []): void {
  usb.isUsbConnected.mockReturnValue(true)
  usb.readUSB.mockImplementation((path: string) =>
    Promise.resolve(failing.includes(path) ? new Response('boom', { status: 500 }) : new Response('audio')),
  )
}

function seedIndex(
  entries: Record<string, { sig?: string; fill: number }>,
  failed: string[] = [],
): void {
  const stored: Record<string, { sig: string; vector: Float32Array; at: number }> = {}
  for (const [path, item] of Object.entries(entries)) {
    stored[path] = {
      sig: item.sig ?? '',
      vector: new Float32Array(512).fill(item.fill),
      at: 123,
    }
  }
  const blob = {
    version: 2,
    activeProfileKey: PROFILE_KEY,
    profiles: {
      [PROFILE_KEY]: {
        profile: PROFILE,
        entries: stored,
        failed,
        updatedAt: 1,
      },
    },
  }
  idb.cacheGet.mockImplementation((key: string) => Promise.resolve(key === 'clap-index-v2' ? blob : undefined))
  idb.cacheSet.mockResolvedValue(undefined)
}

async function freshStore() {
  vi.resetModules()
  return import('../../src/stores/clap')
}

function readPaths(): string[] {
  return usb.readUSB.mock.calls.map((call) => call[0] as string)
}

async function lastPersisted() {
  const call = idb.cacheSetChecked.mock.calls.filter((c) => c[0] === 'clap-index-v3').at(-1)
  expect(call?.[0]).toBe('clap-index-v3')
  const record = call?.[1] as {
    profiles: Record<string, { pending: Record<string, { sig: string; f32le: string; at: number }>; failed: string[] }>
  }
  const { decodeClapVectorF32le } = await import('../../src/stores/clapStorage')
  const profiles: Record<string, { entries: Record<string, { sig: string; vector: Float32Array }>; failed: string[] }> =
    {}
  for (const [key, profile] of Object.entries(record.profiles)) {
    const entries: Record<string, { sig: string; vector: Float32Array }> = {}
    for (const [path, entry] of Object.entries(profile.pending)) {
      entries[path] = { sig: entry.sig, vector: decodeClapVectorF32le(entry.f32le) }
    }
    profiles[key] = { entries, failed: profile.failed }
  }
  return { profiles }
}

it('Continue retries failed tracks only when nothing else remains and keeps entries', async () => {
  stubAudioWindow()
  stubUsbReads()
  library.tracks.value = [
    { path: '/Music/a.mp3', title: 'a' },
    { path: '/Music/b.mp3', title: 'b' },
    { path: '/Music/c.mp3', title: 'c' },
  ]
  seedIndex(
    {
      '/Music/a.mp3': { sig: '0:0', fill: 0.25 },
      '/Music/b.mp3': { sig: '0:0', fill: 0.5 },
    },
    ['/Music/c.mp3'],
  )
  const store = await freshStore()
  store.clapState.pacingMs = 0
  store.clapState.concurrencyMode = 1
  await store.hydrateClapIndex()
  expect(store.clapStats.value).toMatchObject({ total: 3, indexed: 2, failed: 1, remaining: 0 })

  await store.startClapIndexing()

  expect(readPaths()).toEqual(['/Music/c.mp3'])
  expect(store.clapState.status).toBe('done')
  expect(store.clapStats.value).toMatchObject({ indexed: 3, failed: 0, remaining: 0 })
  expect(store.getClapVector('/Music/a.mp3')?.[0]).toBeCloseTo(0.25)
  expect(store.getClapVector('/Music/b.mp3')?.[0]).toBeCloseTo(0.5)
  expect(store.getClapVector('/Music/c.mp3')?.[0]).toBeCloseTo(1 / Math.sqrt(512))
  const persisted = await lastPersisted()
  expect(persisted.profiles[PROFILE_KEY]?.failed).toEqual([])
  expect(persisted.profiles[PROFILE_KEY]?.entries['/Music/a.mp3']?.vector[0]).toBeCloseTo(0.25)
  expect(persisted.profiles[PROFILE_KEY]?.entries['/Music/b.mp3']?.vector[0]).toBeCloseTo(0.5)
})

it('Continue indexes only missing and failed tracks during a partial pass', async () => {
  stubAudioWindow()
  stubUsbReads()
  library.tracks.value = [
    { path: '/Music/a.mp3', title: 'a' },
    { path: '/Music/b.mp3', title: 'b' },
    { path: '/Music/c.mp3', title: 'c' },
    { path: '/Music/d.mp3', title: 'd' },
  ]
  seedIndex({ '/Music/a.mp3': { sig: '0:0', fill: 0.25 } }, ['/Music/c.mp3'])
  const store = await freshStore()
  store.clapState.pacingMs = 0
  store.clapState.concurrencyMode = 1
  await store.hydrateClapIndex()
  expect(store.clapStats.value).toMatchObject({ indexed: 1, failed: 1, remaining: 2 })

  await store.startClapIndexing()

  expect(readPaths()).toEqual(['/Music/b.mp3', '/Music/c.mp3', '/Music/d.mp3'])
  expect(store.clapState.status).toBe('done')
  expect(store.clapStats.value).toMatchObject({ indexed: 4, failed: 0, remaining: 0 })
  expect(store.getClapVector('/Music/a.mp3')?.[0]).toBeCloseTo(0.25)
})

it('Continue does not reindex entries with mismatched or empty sigs', async () => {
  stubAudioWindow()
  stubUsbReads()
  library.tracks.value = [
    { path: '/Music/a.mp3', title: 'a' },
    { path: '/Music/b.mp3', title: 'b' },
  ]
  seedIndex({
    '/Music/a.mp3': { sig: '', fill: 0.25 },
    '/Music/b.mp3': { sig: 'stale-sig', fill: 0.5 },
  })
  const store = await freshStore()
  store.clapState.pacingMs = 0
  store.clapState.concurrencyMode = 1

  await store.startClapIndexing()

  expect(usb.readUSB).not.toHaveBeenCalled()
  expect(store.clapState.status).toBe('done')
  expect(store.clapStats.value).toMatchObject({ indexed: 2, failed: 0, remaining: 0 })
  expect(store.getClapVector('/Music/a.mp3')?.[0]).toBeCloseTo(0.25)
  expect(store.getClapVector('/Music/b.mp3')?.[0]).toBeCloseTo(0.5)
})

it('stops picking a track that failed again in the same pass', async () => {
  stubAudioWindow()
  stubUsbReads(['/Music/b.mp3'])
  library.tracks.value = [
    { path: '/Music/a.mp3', title: 'a' },
    { path: '/Music/b.mp3', title: 'b' },
  ]
  seedIndex({}, ['/Music/b.mp3'])
  const store = await freshStore()
  store.clapState.pacingMs = 0
  store.clapState.concurrencyMode = 1

  await store.startClapIndexing()

  expect(readPaths()).toEqual(['/Music/a.mp3', '/Music/b.mp3'])
  expect(store.clapState.status).toBe('done')
  expect(store.clapStats.value).toMatchObject({ indexed: 1, failed: 1, remaining: 0 })
  expect(store.getClapVector('/Music/b.mp3')).toBeNull()
  expect((await lastPersisted()).profiles[PROFILE_KEY]?.failed).toEqual(['/Music/b.mp3'])
})

it('retryFailedClapTracks clears failed and starts indexing failed tracks', async () => {
  stubAudioWindow()
  stubUsbReads()
  library.tracks.value = [
    { path: '/Music/a.mp3', title: 'a' },
    { path: '/Music/b.mp3', title: 'b' },
  ]
  seedIndex({ '/Music/a.mp3': { sig: '0:0', fill: 0.25 } }, ['/Music/b.mp3'])
  const store = await freshStore()
  store.clapState.pacingMs = 0
  store.clapState.concurrencyMode = 1
  await store.hydrateClapIndex()
  expect(store.clapStats.value).toMatchObject({ indexed: 1, failed: 1, remaining: 0 })

  await store.retryFailedClapTracks()

  expect(readPaths()).toEqual(['/Music/b.mp3'])
  expect(store.clapState.status).toBe('done')
  expect(store.clapStats.value).toMatchObject({ indexed: 2, failed: 0, remaining: 0 })
  expect(store.getClapVector('/Music/a.mp3')?.[0]).toBeCloseTo(0.25)
  expect(store.getClapVector('/Music/b.mp3')).not.toBeNull()
  expect((await lastPersisted()).profiles[PROFILE_KEY]?.failed).toEqual([])
})
