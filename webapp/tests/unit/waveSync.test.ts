import { afterEach, describe, expect, it, vi } from 'vitest'
import { installCardTransport } from '../../src/gateway/address'
import {
  WAVE_INDEX_FORMAT,
  WAVE_INDEX_VERSION,
  WAVE_STORE_KEY,
  applyWaveLocalResult,
  cloneWaveSnapshot,
  currentWaveAdapterVersions,
  decodeWaveLocalRecord,
  emptyWaveIndexSnapshot,
  emptyWaveLocalState,
  encodeWaveIndexMap,
  parseWaveIndexMap,
  saveWaveLocalState,
  setWaveLocalError,
  type WaveAdapterResult,
  type WaveIndexSnapshot,
  type WaveLocalState,
  type WaveLocalStoreIO,
  type WaveTrackRecord,
} from '../../src/stores/waveIndex'
import { WAVE_SYNC_URL, createWaveSync, type WaveSyncOptions, type WaveSyncTimers } from '../../src/stores/waveSync'

const PATH_A = '/Music/Artist/a.flac'
const PATH_B = '/Music/Artist/b.flac'
const SIG_A = '180000:1700000000000'
const SIG_B = '210000:1700000000000'

function snapshotWith(tracks: Record<string, WaveTrackRecord>): WaveIndexSnapshot {
  return { adapters: currentWaveAdapterVersions(), tracks: new Map(Object.entries(tracks)) }
}

function trackWith(sig: string, results: Record<string, WaveAdapterResult>): WaveTrackRecord {
  return { sig, at: 2000, results: new Map(Object.entries(results)) }
}

function ast(labels: [number, number][] = [[276, 8999]], at = 1000): WaveAdapterResult {
  return { state: 'ok', labels, confidence: 'high', source: 'audio', at, windows: 3 }
}

function lid(at = 1200, state: 'ok' | 'unknown' = 'ok'): WaveAdapterResult {
  return state === 'ok'
    ? { state: 'ok', labels: [[26, 9500]], confidence: 'high', source: 'audio', at }
    : { state: 'unknown', labels: [], confidence: 'unknown', source: 'audio', at }
}

function withAst(state: WaveLocalState, path = PATH_A, sig = SIG_A, at = 5000): WaveLocalState {
  return applyWaveLocalResult(state, {
    path,
    sig,
    adapter: 'ast-audioset',
    state: 'ok',
    labels: [[276, 8999]],
    confidence: 'high',
    source: 'audio',
    at,
    windows: 3,
    now: at,
  })
}

function withLid(
  state: WaveLocalState,
  path = PATH_A,
  sig = SIG_A,
  at = 6000,
  stateValue: 'ok' | 'unknown' = 'ok',
): WaveLocalState {
  return applyWaveLocalResult(state, {
    path,
    sig,
    adapter: 'mms-lid',
    state: stateValue,
    labels: stateValue === 'ok' ? [[26, 9500]] : [],
    confidence: stateValue === 'ok' ? 'high' : 'unknown',
    source: 'audio',
    at,
    now: at,
  })
}

class FakeCache implements WaveLocalStoreIO {
  data = new Map<string, unknown>()
  failGet = false
  failSet = false
  setCount = 0
  events: string[] = []

  get(key: string): Promise<unknown> {
    this.events.push(`get:${key}`)
    if (this.failGet) return Promise.reject(new Error('IDB read failed'))
    return Promise.resolve(this.data.get(key))
  }

  set(key: string, value: unknown): Promise<boolean> {
    this.events.push(`set:${key}`)
    if (this.failSet) return Promise.resolve(false)
    this.setCount++
    this.data.set(key, structuredClone(value))
    return Promise.resolve(true)
  }

  delete(key: string): Promise<void> {
    this.events.push(`delete:${key}`)
    this.data.delete(key)
    return Promise.resolve()
  }
}

class TestTimers implements WaveSyncTimers {
  time = 0
  nextId = 1
  tasks = new Map<number, { at: number; ms: number; fn: () => void }>()
  scheduled: number[] = []

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++
    this.tasks.set(id, { at: this.time + ms, ms, fn })
    this.scheduled.push(ms)
    return id
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number)
  }

  async advance(ms: number): Promise<void> {
    const target = this.time + ms
    await flush()
    for (;;) {
      let nextId: number | null = null
      let nextTask: { at: number; ms: number; fn: () => void } | null = null
      for (const [id, task] of this.tasks) {
        if (task.at <= target && (!nextTask || task.at < nextTask.at)) {
          nextId = id
          nextTask = task
        }
      }
      if (nextId === null || !nextTask) break
      this.tasks.delete(nextId)
      this.time = nextTask.at
      nextTask.fn()
      await flush()
    }
    this.time = target
    await flush()
  }
}

async function flush(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

async function waitUntil(predicate: () => boolean, attempts = 1000): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error('waitUntil timed out')
}

interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
  signal: AbortSignal | undefined
}

type FetchHandler = (request: RecordedRequest, index: number) => Response | Promise<Response>

function mockFetch(handler: FetchHandler): {
  fetch: typeof fetch
  requests: RecordedRequest[]
} {
  const requests: RecordedRequest[] = []
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request: RecordedRequest = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init.method ?? 'GET',
      headers: { ...((init.headers as Record<string, string> | undefined) ?? {}) },
      body: typeof init.body === 'string' ? init.body : undefined,
      signal: init.signal ?? undefined,
    }
    requests.push(request)
    return handler(request, requests.length - 1)
  })
  return { fetch: fn, requests }
}

function responseJson(
  status: number,
  body?: unknown,
  etag?: string | null,
  options: { weakEtag?: boolean } = {},
): Response {
  const headers = new Headers()
  if (etag) headers.set('ETag', options.weakEtag ? `W/${etag}` : etag)
  if (body === undefined) return new Response(null, { status, headers })
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
}

function bodySnapshot(body: string | undefined): WaveIndexSnapshot {
  if (!body) throw new Error('missing PUT body')
  const decoded = parseWaveIndexMap(body)
  if (!decoded.ok) throw new Error(decoded.error)
  return decoded.value
}

function makeSync(cache: FakeCache, fetchImpl: typeof fetch, extra: Partial<WaveSyncOptions> = {}) {
  const timers = extra.timers instanceof TestTimers ? extra.timers : new TestTimers()
  return {
    timers,
    sync: createWaveSync({
      cache,
      fetch: fetchImpl,
      hasHost: () => true,
      isUsb: () => false,
      timers,
      timeoutMs: 1000,
      retryDelaysMs: [],
      ...extra,
    }),
  }
}

function abortableHangingFetch(): FetchHandler {
  return (request) =>
    new Promise<Response>((_resolve, reject) => {
      const fail = () => {
        const err = new Error('Aborted')
        err.name = 'AbortError'
        reject(err)
      }
      if (!request.signal) {
        reject(new Error('missing abort signal'))
        return
      }
      if (request.signal.aborted) fail()
      else request.signal.addEventListener('abort', fail, { once: true })
    })
}

/** Small conditional HTTP file server for two-client end-to-end tests. */
class MemoryWaveServer {
  body: string | null = null
  etag: string | null = null
  version = 0
  requests: RecordedRequest[] = []
  beforePut: ((request: RecordedRequest) => void) | null = null

  apply(snapshot: WaveIndexSnapshot): void {
    this.body = JSON.stringify(encodeWaveIndexMap(snapshot))
    this.version++
    this.etag = `"v${this.version}"`
  }

  snapshot(): WaveIndexSnapshot {
    if (!this.body) return emptyWaveIndexSnapshot()
    const decoded = parseWaveIndexMap(this.body)
    if (!decoded.ok) throw new Error(decoded.error)
    return decoded.value
  }

  fetch: typeof fetch = (input, init = {}) => {
    const request: RecordedRequest = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init.method ?? 'GET',
      headers: { ...((init.headers as Record<string, string> | undefined) ?? {}) },
      body: typeof init.body === 'string' ? init.body : undefined,
      signal: init.signal ?? undefined,
    }
    return Promise.resolve(this.handle(request))
  }

  private handle(request: RecordedRequest): Response {
    this.requests.push(request)
    if (request.method === 'GET') {
      if (this.body === null || this.etag === null) return responseJson(204)
      if (request.headers['If-None-Match'] === this.etag) return responseJson(304, undefined, this.etag)
      return responseJson(200, this.body, this.etag)
    }
    if (request.method === 'PUT') {
      if (this.beforePut) {
        const hook = this.beforePut
        this.beforePut = null
        hook(request)
      }
      if (!request.body) return responseJson(400)
      if (request.headers['If-None-Match'] === '*') {
        if (this.body !== null) return responseJson(412)
        this.apply(bodySnapshot(request.body))
        return responseJson(201, undefined, this.etag)
      }
      const ifMatch = request.headers['If-Match']
      if (!ifMatch) return responseJson(428)
      if (this.body === null || this.etag !== ifMatch) return responseJson(412)
      this.apply(bodySnapshot(request.body))
      return responseJson(204, undefined, this.etag)
    }
    return responseJson(405)
  }
}

afterEach(() => {
  installCardTransport(null)
  vi.unstubAllGlobals()
})

describe('Wave sync Host/USB gate and local behavior', () => {
  it('makes no network request without Host and keeps pending results locally', async () => {
    const cache = new FakeCache()
    const pending = withAst(emptyWaveLocalState())
    const globalFetch = vi.fn(() => {
      throw new Error('network must not be called without Host')
    })
    vi.stubGlobal('fetch', globalFetch)
    const sync = createWaveSync({
      cache,
      fetch: globalFetch,
      timers: new TestTimers(),
      timeoutMs: 1000,
      retryDelaysMs: [],
    })

    const result = await sync.sync(pending)
    expect(globalFetch).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('no-host')
    expect(result.status.phase).toBe('local-only')
    expect(result.status.pending).toBe(true)
    expect(result.state?.pending.get(PATH_A)?.results.has('ast-audioset')).toBe(true)

    const saved = decodeWaveLocalRecord(cache.data.get(WAVE_STORE_KEY))
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.value.pending.get(PATH_A)?.results.has('ast-audioset')).toBe(true)
    sync.dispose()
  })

  it('stays local-only with a visible status in USB storage mode', async () => {
    const cache = new FakeCache()
    const pending = withAst(emptyWaveLocalState())
    const network = mockFetch(() => {
      throw new Error('must not fetch in USB mode')
    })
    const sync = createWaveSync({
      cache,
      fetch: network.fetch,
      hasHost: () => true,
      isUsb: () => true,
      timers: new TestTimers(),
      timeoutMs: 1000,
      retryDelaysMs: [],
    })
    const result = await sync.sync(pending)
    expect(network.requests).toHaveLength(0)
    expect(result.reason).toBe('usb')
    expect(result.status.phase).toBe('local-only')
    expect(result.status.pending).toBe(true)
    expect(result.state?.pending.get(PATH_A)?.results.has('ast-audioset')).toBe(true)
    sync.dispose()
  })

  it('uses cardTransport as the default Host gate but sends plain same-origin fetch', async () => {
    const cache = new FakeCache()
    const pending = withAst(emptyWaveLocalState())
    const transportFetch = vi.fn(() => {
      throw new Error('cardFetch emulator route must not be used')
    })
    installCardTransport({
      fetch: transportFetch as unknown as typeof fetch,
      audioUrl: () => '',
      coverUrl: () => '',
    })
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      return responseJson(201, undefined, '"v1"')
    })
    vi.stubGlobal('fetch', network.fetch)
    const sync = createWaveSync({
      cache,
      timers: new TestTimers(),
      timeoutMs: 1000,
      retryDelaysMs: [],
      isUsb: () => false,
    })

    const result = await sync.sync(pending)
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(2)
    expect(network.requests[0]).toMatchObject({ url: WAVE_SYNC_URL, method: 'GET' })
    expect(network.requests[0]?.headers['If-None-Match']).toBeUndefined()
    expect(network.requests[1]).toMatchObject({ url: WAVE_SYNC_URL, method: 'PUT' })
    expect(network.requests[1]?.headers['If-None-Match']).toBe('*')
    expect(network.requests[1]?.headers['If-Match']).toBeUndefined()
    expect(network.requests[1]?.headers['Content-Type']).toBe('application/json')
    const sent = bodySnapshot(network.requests[1]?.body)
    expect(sent.adapters.get('ast-audioset')?.adapterRevision).toBe(1)
    expect(sent.tracks.get(PATH_A)?.results.get('ast-audioset')?.labels).toEqual([[276, 8999]])
    expect(transportFetch).not.toHaveBeenCalled()
    expect(result.state?.card.etag).toBe('"v1"')
    expect(result.status.phase).toBe('synced')
    expect(result.status.pending).toBe(false)
    expect(result.status.persistence).toBe('idb')
    sync.dispose()
  })

  it('loads corrupt local state without overwriting and without network requests', async () => {
    const cache = new FakeCache()
    cache.data.set(WAVE_STORE_KEY, { format: 'wave-store', version: 1, broken: true })
    const network = mockFetch(() => {
      throw new Error('must not fetch')
    })
    const { sync } = makeSync(cache, network.fetch)
    const loaded = await sync.load()
    expect(loaded.ok).toBe(false)
    expect(loaded.preserve).toBe(true)
    expect(network.requests).toHaveLength(0)
    expect(cache.setCount).toBe(0)
    const result = await sync.sync()
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('cache-unreadable')
    expect(network.requests).toHaveLength(0)
    expect(cache.setCount).toBe(0)
    sync.dispose()
  })

  it('keeps working in memory with visible loss risk when IndexedDB is unavailable', async () => {
    const cache = new FakeCache()
    cache.failGet = true
    cache.failSet = true
    const pending = withAst(emptyWaveLocalState())
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      return responseJson(201, undefined, '"v1"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(pending)
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(2)
    expect(result.status.pending).toBe(false)
    expect(result.status.persistence).toBe('memory')
    expect(result.status.lossRiskOnClose).toBe(true)
    expect(result.status.storageMessage).toContain('memory only')
    expect(result.state?.card.etag).toBe('"v1"')
    expect(result.state?.card.snapshot.tracks.get(PATH_A)?.results.has('ast-audioset')).toBe(true)
    sync.dispose()
  })

  it('exposes local temporary errors in status without sending them to the player', async () => {
    const cache = new FakeCache()
    let pending = withLid(emptyWaveLocalState(), PATH_A, SIG_A, 4000, 'unknown')
    pending = setWaveLocalError(pending, {
      path: PATH_B,
      adapter: 'ast-audioset',
      code: 'model-failed',
      message: 'Model failed temporarily',
      at: 4500,
      now: 4500,
    })
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      const sent = bodySnapshot(request.body)
      expect(JSON.stringify(sent)).not.toContain('model-failed')
      const track = sent.tracks.get(PATH_A)
      expect(track?.results.get('mms-lid')).toMatchObject({ state: 'unknown', labels: [], confidence: 'unknown' })
      return responseJson(201, undefined, '"v1"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(pending)
    expect(result.ok).toBe(true)
    expect(result.status.temporaryErrors).toBe(1)
    expect(result.state?.errors.get(PATH_B)?.get('ast-audioset')?.code).toBe('model-failed')
    sync.dispose()
  })
})

describe('Wave sync GET and batched conditional PUT protocol', () => {
  it('uses a 304 confirmed snapshot without a PUT when nothing is pending', async () => {
    const cache = new FakeCache()
    const state: WaveLocalState = {
      card: {
        etag: '"v1"',
        snapshot: snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': ast() }) }),
      },
      pending: new Map(),
      errors: new Map(),
    }
    await saveWaveLocalState(cache, state)
    const network = mockFetch((request) => {
      expect(request.method).toBe('GET')
      expect(request.headers['If-None-Match']).toBe('"v1"')
      return responseJson(304)
    })
    const { sync } = makeSync(cache, network.fetch)
    await sync.load()
    const result = await sync.sync()
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(1)
    expect(network.requests[0]?.method).toBe('GET')
    expect(result.status.phase).toBe('synced')
    expect(result.status.pending).toBe(false)
    expect(result.state?.card.etag).toBe('"v1"')
    expect([...(result.state?.card.snapshot.tracks.keys() ?? [])]).toEqual([PATH_A])
    sync.dispose()
  })

  it('merges a 200 card snapshot with local pending work and sends one batched PUT with If-Match', async () => {
    const cache = new FakeCache()
    const serverSnapshot = snapshotWith({
      [PATH_A]: trackWith(SIG_A, { 'ast-audioset': ast([[216, 7000]], 1500) }),
    })
    let pending = emptyWaveLocalState()
    pending.card.etag = '"v1"'
    pending.card.snapshot = serverSnapshot
    pending = withLid(pending, PATH_A, SIG_A, 3000)
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        expect(request.headers['If-None-Match']).toBe('"v1"')
        return responseJson(200, encodeWaveIndexMap(serverSnapshot), '"v1"')
      }
      expect(request.method).toBe('PUT')
      expect(request.headers['If-Match']).toBe('"v1"')
      const sent = bodySnapshot(request.body)
      expect(sent.tracks.get(PATH_A)?.results.get('ast-audioset')?.labels).toEqual([[216, 7000]])
      expect(sent.tracks.get(PATH_A)?.results.get('mms-lid')?.labels).toEqual([[26, 9500]])
      return responseJson(204, undefined, '"v2"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(pending)
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(result.state?.card.etag).toBe('"v2"')
    expect(result.status.pending).toBe(false)
    sync.dispose()
  })

  it('rejects an unsolicited 304, missing/weak ETags and invalid or unknown snapshots without a PUT', async () => {
    // Unsolicited 304.
    {
      const cache = new FakeCache()
      const network = mockFetch(() => responseJson(304))
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('invalid-response')
      expect(network.requests).toHaveLength(1)
      expect(result.state?.pending.has(PATH_A)).toBe(true)
      sync.dispose()
    }
    // Missing ETag.
    {
      const cache = new FakeCache()
      const snapshot = encodeWaveIndexMap(emptyWaveIndexSnapshot())
      const network = mockFetch((request) => {
        expect(request.method).toBe('GET')
        return responseJson(200, snapshot, null)
      })
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('missing-etag')
      expect(network.requests).toHaveLength(1)
      expect(result.state?.card.etag).toBeNull()
      expect(result.state?.pending.has(PATH_A)).toBe(true)
      sync.dispose()
    }
    // Weak ETag.
    {
      const cache = new FakeCache()
      const snapshot = encodeWaveIndexMap(emptyWaveIndexSnapshot())
      const network = mockFetch(() => responseJson(200, snapshot, '"v1"', { weakEtag: true }))
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('missing-etag')
      sync.dispose()
    }
    // Unknown schema version from a future client is never overwritten.
    {
      const cache = new FakeCache()
      const future = JSON.stringify({
        format: WAVE_INDEX_FORMAT,
        version: WAVE_INDEX_VERSION + 1,
        adapters: {},
        tracks: {},
      })
      const network = mockFetch(() => responseJson(200, future, '"future"'))
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('invalid-snapshot')
      expect(network.requests.map((request) => request.method)).toEqual(['GET'])
      expect(result.state?.pending.has(PATH_A)).toBe(true)
      const saved = decodeWaveLocalRecord(cache.data.get(WAVE_STORE_KEY))
      expect(saved.ok).toBe(true)
      if (saved.ok) expect(saved.value.card.etag).toBeNull()
      sync.dispose()
    }
    // Schema-invalid labels are rejected as a whole.
    {
      const cache = new FakeCache()
      const invalid = encodeWaveIndexMap(snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': ast() }) }))
      const badResult = invalid.tracks[PATH_A]?.results?.['ast-audioset']
      if (badResult) badResult.labels = [[527, 5000]]
      const network = mockFetch(() => responseJson(200, invalid, '"bad"'))
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('invalid-snapshot')
      expect(network.requests).toHaveLength(1)
      sync.dispose()
    }
  })

  it('stops without request loops on an old Host, read-only card, missing ETag on PUT and 413', async () => {
    // Old Host: 404 on GET.
    {
      const cache = new FakeCache()
      const network = mockFetch(() => responseJson(404))
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('unsupported')
      expect(network.requests).toHaveLength(1)
      expect(result.state?.pending.has(PATH_A)).toBe(true)
      sync.dispose()
    }
    // Read-only card on PUT: 403.
    {
      const cache = new FakeCache()
      const network = mockFetch((request) => {
        if (request.method === 'GET') return responseJson(204)
        return responseJson(403)
      })
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('read-only')
      expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
      expect(result.state?.pending.has(PATH_A)).toBe(true)
      sync.dispose()
    }
    // 413 from the player on PUT.
    {
      const cache = new FakeCache()
      const network = mockFetch((request) => {
        if (request.method === 'GET') return responseJson(204)
        return responseJson(413)
      })
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('too-large')
      expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
      sync.dispose()
    }
    // Missing ETag on PUT.
    {
      const cache = new FakeCache()
      const network = mockFetch((request) => {
        if (request.method === 'GET') return responseJson(204)
        return responseJson(204)
      })
      const { sync } = makeSync(cache, network.fetch)
      const result = await sync.sync(withAst(emptyWaveLocalState()))
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('missing-etag')
      expect(result.state?.pending.has(PATH_A)).toBe(true)
      expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
      sync.dispose()
    }
  })

  it('retries transient network failures twice with bounded delays and no loop', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const network = mockFetch(() => {
      throw new Error('network down')
    })
    const { sync } = makeSync(cache, network.fetch, { timers, timeoutMs: 50, retryDelaysMs: [1000, 3000] })
    const running = sync.sync(withAst(emptyWaveLocalState()))
    await flush()
    expect(network.requests).toHaveLength(1)
    await timers.advance(1000)
    expect(network.requests).toHaveLength(2)
    await timers.advance(3000)
    const result = await running
    expect(network.requests).toHaveLength(3)
    expect(timers.scheduled.filter((ms) => ms !== 50)).toEqual([1000, 3000])
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('network')
    expect(result.status.phase).toBe('error')
    expect(result.state?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })

  it('times out a hanging request and keeps local pending data', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const network = { fetch: abortableHangingFetch() }
    const sync = createWaveSync({
      cache,
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(
          network.fetch(
            {
              url: typeof input === 'string' ? input : '',
              method: init?.method ?? 'GET',
              headers: {},
              body: undefined,
              signal: init?.signal ?? undefined,
            },
            0,
          ),
        ),
      hasHost: () => true,
      isUsb: () => false,
      timers,
      timeoutMs: 1000,
      retryDelaysMs: [],
    })
    const running = sync.sync(withAst(emptyWaveLocalState()))
    await flush()
    await timers.advance(1000)
    const result = await running
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('timeout')
    expect(result.state?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })

  it('refuses an oversized PUT locally before sending and reports visible status', async () => {
    const cache = new FakeCache()
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      throw new Error('PUT must not be sent above the local byte limit')
    })
    const { sync } = makeSync(cache, network.fetch, { maxBytes: 100 })
    const result = await sync.sync(withAst(emptyWaveLocalState()))
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('too-large')
    expect(result.status.phase).toBe('error')
    expect(result.status.pending).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET'])
    expect(result.state?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })

  it('keeps confirmed local data when the card GET response exceeds the byte limit', async () => {
    const cache = new FakeCache()
    const snapshot = snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': ast() }) })
    const network = mockFetch(() => responseJson(200, encodeWaveIndexMap(snapshot), '"v1"'))
    const { sync } = makeSync(cache, network.fetch, { maxBytes: 50 })
    const result = await sync.sync(withAst(emptyWaveLocalState()))
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('too-large')
    expect(network.requests).toHaveLength(1)
    expect(result.state?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })
})

describe('Wave sync conflicts, in-flight changes and two clients', () => {
  it('re-reads unconditionally after 412 and retries at most twice', async () => {
    const cache = new FakeCache()
    const first = snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': ast() }) })
    const second = snapshotWith({
      [PATH_A]: trackWith(SIG_A, { 'ast-audioset': ast([[216, 7000]], 2000), 'mms-lid': lid(2100) }),
    })
    let putCount = 0
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        // First GET returns the old snapshot; after the 412 re-read return the current card.
        return putCount === 0
          ? responseJson(200, encodeWaveIndexMap(first), '"v1"')
          : responseJson(200, encodeWaveIndexMap(second), '"v2"')
      }
      putCount++
      if (putCount === 1) {
        expect(request.headers['If-Match']).toBe('"v1"')
        return responseJson(412)
      }
      expect(request.headers['If-Match']).toBe('"v2"')
      const sent = bodySnapshot(request.body)
      expect(sent.tracks.get(PATH_A)?.results.get('ast-audioset')?.labels).toEqual([[216, 7000]])
      expect(sent.tracks.get(PATH_A)?.results.get('mms-lid')).toBeDefined()
      return responseJson(204, undefined, '"v3"')
    })
    const pending = withLid(emptyWaveLocalState(), PATH_A, SIG_A, 3000)
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(pending)
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'GET', 'PUT'])
    expect(network.requests[2]?.headers['If-None-Match']).toBeUndefined()
    expect(result.state?.card.etag).toBe('"v3"')
    expect(result.status.pending).toBe(false)
    sync.dispose()
  })

  it('gives up after max conflict retries with conflict status and pending changes kept', async () => {
    const cache = new FakeCache()
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      return responseJson(412)
    })
    const { sync } = makeSync(cache, network.fetch, { maxConflictRetries: 2 })
    const result = await sync.sync(withAst(emptyWaveLocalState()))
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('conflict')
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'GET', 'PUT', 'GET', 'PUT'])
    expect(result.state?.pending.has(PATH_A)).toBe(true)
    expect(result.status.pending).toBe(true)
    sync.dispose()
  })

  it('keeps local changes made while a PUT is in flight and sends them in the next PUT', async () => {
    const cache = new FakeCache()
    let putCount = 0
    let syncRef: ReturnType<typeof createWaveSync> | null = null
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      putCount++
      if (putCount === 1) {
        const sent = bodySnapshot(request.body)
        expect(sent.tracks.get(PATH_A)?.results.has('ast-audioset')).toBe(true)
        expect(sent.tracks.get(PATH_A)?.results.has('mms-lid')).toBe(false)
        const current = syncRef?.getState()
        if (!current || !syncRef) throw new Error('missing sync')
        syncRef.setState(withLid(current, PATH_A, SIG_A, 7000))
        return responseJson(201, undefined, '"v1"')
      }
      expect(request.headers['If-Match']).toBe('"v1"')
      const sent = bodySnapshot(request.body)
      expect(sent.tracks.get(PATH_A)?.results.has('ast-audioset')).toBe(true)
      expect(sent.tracks.get(PATH_A)?.results.has('mms-lid')).toBe(true)
      return responseJson(204, undefined, '"v2"')
    })
    const { sync } = makeSync(cache, network.fetch)
    syncRef = sync
    const result = await sync.sync(withAst(emptyWaveLocalState()))
    expect(result.ok).toBe(true)
    expect(putCount).toBe(2)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'PUT'])
    expect(result.state?.card.etag).toBe('"v2"')
    expect(result.state?.pending.size).toBe(0)
    expect(result.status.pending).toBe(false)
    sync.dispose()
  })

  it('re-reads after a lost PUT response so an applied write is confirmed instead of resent', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const server = new MemoryWaveServer()
    let putAttempts = 0
    const methods: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      methods.push(method)
      if (method === 'PUT') {
        putAttempts++
        if (putAttempts === 1) {
          // The card applied the write but the response was lost on the wire.
          const body = typeof init?.body === 'string' ? init.body : null
          if (!body) throw new Error('missing body')
          server.apply(bodySnapshot(body))
          throw new Error('connection reset')
        }
      }
      return server.fetch(input, init)
    }) as typeof fetch
    const { sync } = makeSync(cache, fetchImpl, { timers, retryDelaysMs: [0] })
    const running = sync.sync(withAst(emptyWaveLocalState()))
    await waitUntil(() => putAttempts === 1)
    await flush()
    await timers.advance(0)
    const result = await running
    expect(result.ok).toBe(true)
    expect(putAttempts).toBe(1)
    expect(methods).toEqual(['GET', 'PUT', 'GET'])
    expect(server.requests[1]?.headers['If-None-Match']).toBeUndefined()
    expect(result.state?.card.etag).toBe('"v1"')
    expect(result.state?.pending.size).toBe(0)
    expect(result.state?.card.snapshot.tracks.get(PATH_A)?.results.has('ast-audioset')).toBe(true)
    sync.dispose()
  })

  it('syncs two clients through a real 412 race, preserving independent results and replacement', async () => {
    const server = new MemoryWaveServer()
    const cacheA = new FakeCache()
    const cacheB = new FakeCache()
    const syncA = createWaveSync({
      cache: cacheA,
      fetch: server.fetch,
      hasHost: () => true,
      isUsb: () => false,
      timers: new TestTimers(),
      timeoutMs: 1000,
      retryDelaysMs: [],
    })
    const syncB = createWaveSync({
      cache: cacheB,
      fetch: server.fetch,
      hasHost: () => true,
      isUsb: () => false,
      timers: new TestTimers(),
      timeoutMs: 1000,
      retryDelaysMs: [],
    })

    // Both clients confirm the same empty card.
    const a0 = await syncA.sync()
    const b0 = await syncB.sync()
    expect(a0.ok && b0.ok).toBe(true)

    // Client A writes an AST result for file A.
    const a1 = await syncA.sync(withAst(syncA.getState() ?? emptyWaveLocalState(), PATH_A, SIG_A, 1000))
    expect(a1.ok).toBe(true)
    expect(server.body).not.toBeNull()

    // Client B adds a LID result for the same file from its stale empty snapshot.
    const bPending = withLid(syncB.getState() ?? emptyWaveLocalState(), PATH_A, SIG_A, 2000)
    // Race: just before B's PUT, client A changes the card (new ETag),
    // forcing B's conditional PUT to receive 412.
    server.beforePut = () => {
      const current = server.snapshot()
      const track = current.tracks.get(PATH_A) ?? { sig: SIG_A, at: 2000, results: new Map() }
      track.results.set('ast-audioset', ast([[137, 7777]], 2500))
      current.tracks.set(PATH_A, track)
      server.apply(current)
    }
    const b1 = await syncB.sync(bPending)
    expect(b1.ok).toBe(true)
    expect(b1.state?.pending.size).toBe(0)
    // B's final card contains its LID result and A's latest AST result.
    const finalSnapshot = server.snapshot()
    expect(finalSnapshot.tracks.get(PATH_A)?.results.get('mms-lid')?.labels).toEqual([[26, 9500]])
    expect(finalSnapshot.tracks.get(PATH_A)?.results.get('ast-audioset')?.labels).toEqual([[137, 7777]])

    // A file replacement from B drops old-file results for the new signature.
    let replacement = syncB.getState() ?? emptyWaveLocalState()
    replacement = applyWaveLocalResult(replacement, {
      path: PATH_A,
      sig: '999000:1700000099999',
      adapter: 'ast-audioset',
      state: 'ok',
      labels: [[276, 4444]],
      confidence: 'medium',
      source: 'audio',
      at: 5000,
      now: 5000,
    })
    replacement = applyWaveLocalResult(replacement, {
      path: PATH_B,
      sig: SIG_B,
      adapter: 'mms-lid',
      state: 'unknown',
      labels: [],
      confidence: 'unknown',
      source: 'audio',
      at: 5100,
      now: 5100,
    })
    const b2 = await syncB.sync(replacement)
    expect(b2.ok).toBe(true)
    const replaced = server.snapshot()
    expect(replaced.tracks.get(PATH_A)?.sig).toBe('999000:1700000099999')
    expect([...(replaced.tracks.get(PATH_A)?.results.keys() ?? [])]).toEqual(['ast-audioset'])
    expect(replaced.tracks.get(PATH_B)?.results.get('mms-lid')?.state).toBe('unknown')

    // A syncs the final card: both tracks arrive with no pending work.
    const a2 = await syncA.sync()
    expect(a2.ok).toBe(true)
    expect(a2.state?.card.etag).toBe(server.etag)
    expect(a2.state?.pending.size).toBe(0)
    expect(a2.state?.card.snapshot.tracks.get(PATH_A)?.sig).toBe('999000:1700000099999')

    // Lyrics priority over old audio LID survives the shared card merge.
    let lyricsState = syncA.getState() ?? emptyWaveLocalState()
    lyricsState = {
      ...lyricsState,
      pending: new Map(lyricsState.pending),
      errors: new Map(lyricsState.errors),
    }
    lyricsState = applyWaveLocalResult(lyricsState, {
      path: PATH_B,
      sig: SIG_B,
      adapter: 'mms-lid',
      state: 'ok',
      labels: [[26, 10000]],
      confidence: 'high',
      source: 'lyrics',
      at: 6000,
      now: 6000,
    })
    server.beforePut = () => {
      const current = server.snapshot()
      const track = current.tracks.get(PATH_B) ?? { sig: SIG_B, at: 5100, results: new Map() }
      track.results.set('mms-lid', lid(9000))
      current.tracks.set(PATH_B, track)
      // Also preserve a future-compatible unknown block.
      current.extra = { ...(current.extra ?? {}), futureBlock: { keep: true } }
      server.apply(current)
    }
    const a3 = await syncA.sync(lyricsState)
    expect(a3.ok).toBe(true)
    const finalB = server.snapshot()
    expect(finalB.tracks.get(PATH_B)?.results.get('mms-lid')?.source).toBe('lyrics')
    expect(finalB.tracks.get(PATH_B)?.results.get('mms-lid')?.labels).toEqual([[26, 10000]])
    expect(finalB.extra?.futureBlock).toEqual({ keep: true })

    // CLAP index file is untouched: the Wave sync only talks to /api/wave/index.
    expect(server.requests.every((request) => request.url === WAVE_SYNC_URL)).toBe(true)
    expect(new Set(server.requests.map((request) => request.url))).toEqual(new Set([WAVE_SYNC_URL]))
    expect(cloneWaveSnapshot(server.snapshot()).tracks.size).toBe(2)
    syncA.dispose()
    syncB.dispose()
  })
})
