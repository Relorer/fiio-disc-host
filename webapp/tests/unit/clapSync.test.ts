import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAP_DIM, DEFAULT_CLAP_PROFILE, clapProfileKey } from '../../src/domain/clap'
import { installCardTransport } from '../../src/gateway/address'
import {
  CLAP_LEGACY_V2_KEY,
  CLAP_STORE_KEY,
  applyClapLocalEntry,
  clapLocalNeedsPut,
  decodeClapLocalRecord,
  emptyClapLocalState,
  planClapPut,
  saveClapLocalState,
  type ClapLocalState,
  type ClapLocalStoreIO,
} from '../../src/stores/clapMerge'
import { CLAP_SYNC_URL, createClapSync, type ClapSyncOptions, type ClapSyncTimers } from '../../src/stores/clapSync'
import {
  CLAP_CACHE_FORMAT,
  CLAP_CACHE_VERSION,
  CLAP_DEFAULT_GENERATION,
  decodeClapIndexMap,
  encodeClapIndexMap,
  type ClapIndexSnapshot,
  type ClapStoredEntry,
} from '../../src/stores/clapStorage'
import { cacheSet, cacheSetChecked } from '../../src/lib/idb'

const PROFILE = { ...DEFAULT_CLAP_PROFILE }
const KEY = clapProfileKey(PROFILE)
const PATH_A = '/Music/a.flac'
const PATH_B = '/Music/b.flac'
const PATH_C = '/Music/c.flac'

function makeVector(seed = 1): Float32Array {
  const out = new Float32Array(CLAP_DIM)
  let x = seed >>> 0
  for (let i = 0; i < CLAP_DIM; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    out[i] = x / 0x80000000 - 1
  }
  return out
}

function entry(sig: string, at: number, seed = 1): ClapStoredEntry {
  return { sig, at, vector: makeVector(seed) }
}

function snapshot(entries: Record<string, ClapStoredEntry>, generation = CLAP_DEFAULT_GENERATION): ClapIndexSnapshot {
  const map = new Map<string, ClapStoredEntry>()
  for (const [path, value] of Object.entries(entries)) map.set(path, value)
  return {
    activeProfileKey: KEY,
    profiles: new Map([
      [
        KEY,
        {
          profile: PROFILE,
          generation,
          updatedAt: 1000,
          entries: map,
        },
      ],
    ]),
  }
}

function emptySnapshot(): ClapIndexSnapshot {
  return { activeProfileKey: KEY, profiles: new Map() }
}

function confirmedState(snapshotValue: ClapIndexSnapshot | null, etag: string | null): ClapLocalState {
  const state = emptyClapLocalState({ activeProfileKey: snapshotValue?.activeProfileKey ?? KEY })
  state.card = {
    etag,
    snapshot: snapshotValue
      ? {
          activeProfileKey: snapshotValue.activeProfileKey,
          profiles: new Map(
            [...snapshotValue.profiles].map(([key, bucket]) => [
              key,
              {
                profile: { ...bucket.profile },
                generation: bucket.generation,
                updatedAt: bucket.updatedAt,
                entries: new Map(
                  [...bucket.entries].map(([path, value]) => [
                    path,
                    { sig: value.sig, at: value.at, vector: value.vector.slice() },
                  ]),
                ),
              },
            ]),
          ),
        }
      : emptySnapshot(),
  }
  return state
}

function withPending(base: ClapLocalState, pending: Array<{ path: string; value: ClapStoredEntry }>): ClapLocalState {
  let state = base
  for (const item of pending) {
    state = applyClapLocalEntry(state, {
      profileKey: KEY,
      path: item.path,
      entry: item.value,
      now: 5000,
    })
  }
  return state
}

class FakeCache implements ClapLocalStoreIO {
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

class TestTimers implements ClapSyncTimers {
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

async function flush(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

async function waitUntil(predicate: () => boolean, attempts = 500): Promise<void> {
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

function mapBody(snapshotValue: ClapIndexSnapshot): unknown {
  return encodeClapIndexMap(snapshotValue)
}

function bodySnapshot(body: string | undefined): ClapIndexSnapshot {
  if (!body) throw new Error('missing PUT body')
  const decoded = decodeClapIndexMap(JSON.parse(body) as unknown)
  if (!decoded.ok) throw new Error(decoded.error)
  return decoded.value
}

function sortedPaths(snapshotValue: ClapIndexSnapshot): string[] {
  return [...(snapshotValue.profiles.get(KEY)?.entries.keys() ?? [])].sort()
}

function makeSync(cache: FakeCache, fetchImpl: typeof fetch, extra: Partial<ClapSyncOptions> = {}) {
  const timers = extra.timers instanceof TestTimers ? extra.timers : new TestTimers()
  return {
    timers,
    sync: createClapSync({
      cache,
      fetch: fetchImpl,
      hasHost: () => true,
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

afterEach(() => {
  installCardTransport(null)
  vi.unstubAllGlobals()
})

describe('CLAP sync Host gate and local behavior', () => {
  it('makes no network request without a Host transport and keeps pending locally', async () => {
    const cache = new FakeCache()
    const pending = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const globalFetch = vi.fn(() => {
      throw new Error('network must not be called without Host')
    })
    vi.stubGlobal('fetch', globalFetch)
    // No cardTransport is installed here: the default Host gate must stop
    // before any fetch call.
    const sync = createClapSync({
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
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)

    const saved = cache.data.get(CLAP_STORE_KEY)
    expect(saved).toBeDefined()
    const decoded = decodeClapLocalRecord(saved)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) expect(decoded.value.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })

  it('uses cardTransport as the default Host gate but sends plain same-origin fetch', async () => {
    const cache = new FakeCache()
    const pending = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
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
    const timers = new TestTimers()
    const sync = createClapSync({ cache, timers, timeoutMs: 1000, retryDelaysMs: [] })

    const result = await sync.sync(pending)
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(2)
    expect(network.requests[0]).toMatchObject({ url: CLAP_SYNC_URL, method: 'GET' })
    expect(network.requests[0]?.headers['If-None-Match']).toBeUndefined()
    expect(network.requests[1]).toMatchObject({ url: CLAP_SYNC_URL, method: 'PUT' })
    expect(network.requests[1]?.headers['If-None-Match']).toBe('*')
    expect(network.requests[1]?.headers['If-Match']).toBeUndefined()
    expect(transportFetch).not.toHaveBeenCalled()
    expect(result.state?.card.etag).toBe('"v1"')
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    const saved = decodeClapLocalRecord(cache.data.get(CLAP_STORE_KEY))
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.value.card.etag).toBe('"v1"')
    sync.dispose()
  })

  it('loads corrupt v3 without overwriting and without network requests', async () => {
    const cache = new FakeCache()
    cache.data.set(CLAP_STORE_KEY, { format: 'clap-store', version: 3, broken: true })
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
    sync.dispose()
  })
})

describe('CLAP sync GET and PUT protocol', () => {
  it('uses a 304 confirmed snapshot without a PUT when the queue is empty', async () => {
    const cache = new FakeCache()
    const state = confirmedState(snapshot({ [PATH_A]: entry('100:1', 10, 1) }), '"v1"')
    await saveClapLocalState(cache, state)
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
    expect(sortedPaths((result.state as ClapLocalState).card.snapshot)).toEqual([PATH_A])
    sync.dispose()
  })

  it('clears a pending entry identical to the confirmed card on 304 and does not PUT', async () => {
    const cache = new FakeCache()
    const same = entry('100:1', 10, 1)
    const base = confirmedState(snapshot({ [PATH_A]: same }), '"v1"')
    const state = withPending(base, [{ path: PATH_A, value: same }])
    await saveClapLocalState(cache, state)
    const network = mockFetch(() => responseJson(304))
    const { sync } = makeSync(cache, network.fetch)
    await sync.load()
    const result = await sync.sync()
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(1)
    expect(network.requests[0]?.method).toBe('GET')
    expect(result.state?.profiles.has(KEY)).toBe(false)
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    sync.dispose()
  })

  it('does not send If-None-Match without a confirmed snapshot and rejects an unsolicited 304', async () => {
    const cache = new FakeCache()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const network = mockFetch((request) => {
      expect(request.headers['If-None-Match']).toBeUndefined()
      return responseJson(304)
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('invalid-response')
    expect(network.requests).toHaveLength(1)
    expect(network.requests[0]?.method).toBe('GET')
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })

  it('reads 204 as an empty map and does not upload an old confirmed cache', async () => {
    const cache = new FakeCache()
    const state = confirmedState(snapshot({ [PATH_A]: entry('100:1', 10, 1) }), '"v1"')
    state.migrationDone = true
    await saveClapLocalState(cache, state)
    cache.data.set(CLAP_LEGACY_V2_KEY, {
      format: CLAP_CACHE_FORMAT,
      version: CLAP_CACHE_VERSION,
      activeProfileKey: KEY,
      profiles: {
        [KEY]: {
          profile: PROFILE,
          generation: CLAP_DEFAULT_GENERATION,
          updatedAt: 1,
          entries: {
            '/Music/legacy.flac': { sig: '1:1', at: 1, vector: Array.from(makeVector(8)) },
          },
          failed: [],
        },
      },
    })
    const network = mockFetch((request) => {
      expect(request.method).toBe('GET')
      return responseJson(204)
    })
    const { sync } = makeSync(cache, network.fetch)
    const loaded = await sync.load()
    expect(loaded.ok).toBe(true)
    expect(loaded.source).toBe('v3')
    const result = await sync.sync()
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(1)
    expect(network.requests[0]?.method).toBe('GET')
    expect(result.state?.card.etag).toBeNull()
    expect(result.state?.card.snapshot.profiles.size).toBe(0)
    expect(result.state?.profiles.size).toBe(0)
    expect(result.status.pending).toBe(false)
    sync.dispose()
  })

  it('merges a fresh card snapshot with local pending and writes with If-Match', async () => {
    const cache = new FakeCache()
    const base = confirmedState(snapshot({ [PATH_B]: entry('200:2', 20, 2) }), '"v1"')
    const state = withPending(base, [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const serverSnapshot = snapshot({
      [PATH_B]: entry('200:2', 20, 2),
      [PATH_C]: entry('300:3', 30, 3),
    })
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        expect(request.headers['If-None-Match']).toBe('"v1"')
        return responseJson(200, mapBody(serverSnapshot), '"v2"')
      }
      expect(request.headers['If-Match']).toBe('"v2"')
      expect(request.headers['If-None-Match']).toBeUndefined()
      const sent = bodySnapshot(request.body)
      expect(sortedPaths(sent)).toEqual([PATH_A, PATH_B, PATH_C])
      return responseJson(204, undefined, '"v3"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(result.state?.card.etag).toBe('"v3"')
    expect(sortedPaths((result.state as ClapLocalState).card.snapshot)).toEqual([PATH_A, PATH_B, PATH_C])
    expect(result.state?.profiles.size).toBe(0)
    const saved = decodeClapLocalRecord(cache.data.get(CLAP_STORE_KEY))
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.value.card.etag).toBe('"v3"')
    sync.dispose()
  })

  it('re-reads a 412 conflict, merges foreign entries and retries the PUT', async () => {
    const cache = new FakeCache()
    const base = confirmedState(snapshot({ [PATH_B]: entry('200:2', 20, 2) }), '"v1"')
    const state = withPending(base, [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const foreign = snapshot({
      [PATH_B]: entry('200:2', 20, 2),
      [PATH_C]: entry('300:3', 30, 3),
    })
    let puts = 0
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        if (network.requests.length === 1) {
          expect(request.headers['If-None-Match']).toBe('"v1"')
          return responseJson(304)
        }
        // 412 refresh is unconditional so the foreign map is always read.
        expect(request.headers['If-None-Match']).toBeUndefined()
        return responseJson(200, mapBody(foreign), '"v2"')
      }
      puts++
      if (puts === 1) {
        expect(request.headers['If-Match']).toBe('"v1"')
        return responseJson(412)
      }
      expect(request.headers['If-Match']).toBe('"v2"')
      const sent = bodySnapshot(request.body)
      expect(sortedPaths(sent)).toEqual([PATH_A, PATH_B, PATH_C])
      return responseJson(201, undefined, '"v3"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'GET', 'PUT'])
    expect(result.state?.card.etag).toBe('"v3"')
    expect(sortedPaths((result.state as ClapLocalState).card.snapshot)).toEqual([PATH_A, PATH_B, PATH_C])
    expect(result.conflicts).toEqual([])
    sync.dispose()
  })

  it('merges a foreign same-path write on 412 by stage-3 rules and reports the conflict', async () => {
    const cache = new FakeCache()
    const base = confirmedState(snapshot({ [PATH_A]: entry('100:old', 10, 1) }), '"v1"')
    const state = withPending(base, [{ path: PATH_A, value: entry('100:local', 50, 2) }])
    const foreign = snapshot({ [PATH_A]: entry('200:foreign', 60, 3) })
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        if (network.requests.length === 1) return responseJson(304)
        return responseJson(200, mapBody(foreign), '"v2"')
      }
      expect(request.headers['If-Match']).toBe('"v1"')
      return responseJson(412)
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'GET'])
    expect(result.conflicts).toEqual([{ kind: 'path', profileKey: KEY, path: PATH_A, reason: 'sig-mismatch' }])
    expect(result.state?.profiles.size).toBe(0)
    const cardEntry = result.state?.card.snapshot.profiles.get(KEY)?.entries.get(PATH_A)
    expect(cardEntry?.sig).toBe('200:foreign')
    expect(result.state?.card.etag).toBe('"v2"')
    sync.dispose()
  })

  it('limits conflict retries to two after the initial 412 and preserves pending', async () => {
    const cache = new FakeCache()
    const base = confirmedState(snapshot({ [PATH_B]: entry('200:2', 20, 2) }), '"v1"')
    const state = withPending(base, [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    let version = 1
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        if (network.requests.length === 1) return responseJson(304)
        version++
        const foreign = snapshot({
          [PATH_B]: entry('200:2', 20, 2),
          [PATH_C]: entry(`300:${version}`, 30 + version, version),
        })
        return responseJson(200, mapBody(foreign), `"v${version}"`)
      }
      return responseJson(412)
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('conflict')
    expect(network.requests.filter((request) => request.method === 'PUT')).toHaveLength(3)
    expect(network.requests.filter((request) => request.method === 'GET')).toHaveLength(3)
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    const saved = decodeClapLocalRecord(cache.data.get(CLAP_STORE_KEY))
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.value.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })

  it('treats a missing ETag on GET as a permanent error and preserves local data', async () => {
    const cache = new FakeCache()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const network = mockFetch(() => responseJson(200, mapBody(snapshot({ [PATH_B]: entry('2:2', 2) }))))
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('missing-etag')
    expect(network.requests).toHaveLength(1)
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    expect(result.state?.card.etag).toBeNull()
    sync.dispose()
  })

  it('rejects a weak ETag and an invalid snapshot without overwriting pending', async () => {
    const cache = new FakeCache()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const weak = mockFetch(() =>
      responseJson(200, mapBody(snapshot({ [PATH_B]: entry('2:2', 2) })), '"v1"', { weakEtag: true }),
    )
    const first = makeSync(cache, weak.fetch)
    const weakResult = await first.sync.sync(state)
    expect(weakResult.reason).toBe('missing-etag')
    expect(weak.requests).toHaveLength(1)

    const badBody = makeSync(cache, mockFetch(() => responseJson(200, '{not json', '"v1"')).fetch)
    const badResult = await badBody.sync.sync(state)
    expect(badResult.reason).toBe('invalid-snapshot')
    expect(badResult.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    expect(badResult.state?.card.etag).toBeNull()
    first.sync.dispose()
    badBody.sync.dispose()
  })

  it('keeps pending when a successful PUT response has no required ETag', async () => {
    const cache = new FakeCache()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      return responseJson(201)
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('missing-etag')
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    expect(result.state?.card.etag).toBeNull()
    sync.dispose()
  })

  it('checks the UTF-8 request size before sending a PUT', async () => {
    const cache = new FakeCache()
    const unicodePath = `/Music/${'я'.repeat(120)}.flac`
    const state = withPending(confirmedState(emptySnapshot(), null), [
      { path: unicodePath, value: entry('100:1', 10, 1) },
    ])
    const expectedBytes = new TextEncoder().encode(planClapPut(state).body).byteLength
    const network = mockFetch(() => responseJson(204))
    const { sync } = makeSync(cache, network.fetch, { maxBytes: expectedBytes - 1 })
    const result = await sync.sync(state)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('too-large')
    expect(result.message).toContain(String(expectedBytes))
    expect(network.requests.map((request) => request.method)).toEqual(['GET'])
    expect(result.state?.profiles.get(KEY)?.pending.has(unicodePath)).toBe(true)
    sync.dispose()
  })
})

describe('CLAP sync queue, concurrency and retries', () => {
  it('keeps an in-flight same-path update and new track pending, then sends them next', async () => {
    const cache = new FakeCache()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:v1', 10, 1) }])
    let releaseFirstPut!: (response: Response) => void
    const firstPut = new Promise<Response>((resolve) => {
      releaseFirstPut = resolve
    })
    let firstPutStarted!: () => void
    const started = new Promise<void>((resolve) => {
      firstPutStarted = resolve
    })
    let putCount = 0
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      putCount++
      if (putCount === 1) {
        firstPutStarted()
        return firstPut
      }
      expect(request.headers['If-Match']).toBe('"e1"')
      const sent = bodySnapshot(request.body)
      expect(sent.profiles.get(KEY)?.entries.get(PATH_A)?.sig).toBe('100:v2')
      expect(sent.profiles.get(KEY)?.entries.has(PATH_B)).toBe(true)
      return responseJson(204, undefined, '"e2"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const running = sync.sync(state)
    await started
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    const sentFirst = bodySnapshot(network.requests[1]?.body)
    expect(sortedPaths(sentFirst)).toEqual([PATH_A])
    expect(sentFirst.profiles.get(KEY)?.entries.get(PATH_A)?.sig).toBe('100:v1')

    let updated = applyClapLocalEntry(sync.getState() as ClapLocalState, {
      profileKey: KEY,
      path: PATH_A,
      entry: entry('100:v2', 20, 2),
      now: 6000,
    })
    updated = applyClapLocalEntry(updated, {
      profileKey: KEY,
      path: PATH_B,
      entry: entry('200:b', 30, 3),
      now: 6001,
    })
    const joined = sync.sync(updated)
    releaseFirstPut(responseJson(201, undefined, '"e1"'))

    const result = await running
    expect(await joined).toBe(result)
    expect(result.ok).toBe(true)
    expect(putCount).toBe(2)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'PUT'])
    expect(result.state?.card.etag).toBe('"e2"')
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    const card = result.state?.card.snapshot.profiles.get(KEY)?.entries
    expect(card?.get(PATH_A)?.sig).toBe('100:v2')
    expect(card?.has(PATH_B)).toBe(true)
    sync.dispose()
  })

  it('merges concurrent sync requests into one sequential GET/PUT pass', async () => {
    const cache = new FakeCache()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    let releaseGet!: (response: Response) => void
    const getPromise = new Promise<Response>((resolve) => {
      releaseGet = resolve
    })
    let getStarted!: () => void
    const started = new Promise<void>((resolve) => {
      getStarted = resolve
    })
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        getStarted()
        return getPromise
      }
      const sent = bodySnapshot(request.body)
      expect(sortedPaths(sent)).toEqual([PATH_A, PATH_B])
      return responseJson(201, undefined, '"v1"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const first = sync.sync(state)
    await started
    const updated = applyClapLocalEntry(state, {
      profileKey: KEY,
      path: PATH_B,
      entry: entry('200:2', 20, 2),
      now: 6000,
    })
    const second = sync.sync(updated)
    const third = sync.sync(updated)
    releaseGet(responseJson(204))
    const [r1, r2, r3] = await Promise.all([first, second, third])
    expect(r2).toBe(r1)
    expect(r3).toBe(r1)
    expect(r1.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(clapLocalNeedsPut(r1.state as ClapLocalState)).toBe(false)
    sync.dispose()
  })

  it('retries transient 5xx with bounded delays and no request loop', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const network = mockFetch(() => responseJson(503))
    const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [100, 200] })
    const running = sync.sync(confirmedState(snapshot({ [PATH_A]: entry('1:1', 1) }), '"v1"'))
    await waitUntil(() => network.requests.length === 1)
    await timers.advance(100)
    await waitUntil(() => network.requests.length === 2)
    await timers.advance(200)
    const result = await running
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('server-error')
    expect(result.status.retryable).toBe(true)
    expect(network.requests).toHaveLength(3)
    expect(network.requests.every((request) => request.method === 'GET')).toBe(true)
    expect(timers.scheduled.filter((ms) => ms < 1000)).toEqual([100, 200])
    expect(timers.tasks.size).toBe(0)
    sync.dispose()
  })

  it('succeeds after a transient retry and uses the fresh base', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    let getCount = 0
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        getCount++
        if (getCount === 1) return responseJson(500)
        expect(request.headers['If-None-Match']).toBe('"v1"')
        return responseJson(304)
      }
      throw new Error('no PUT expected')
    })
    const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [100, 200] })
    const state = confirmedState(snapshot({ [PATH_A]: entry('1:1', 1) }), '"v1"')
    const running = sync.sync(state)
    await waitUntil(() => network.requests.length === 1)
    await timers.advance(100)
    const result = await running
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(2)
    expect(timers.scheduled.filter((ms) => ms < 1000)).toEqual([100])
    sync.dispose()
  })

  it('times out with AbortController and preserves pending without retries', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const network = mockFetch(abortableHangingFetch())
    const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [], timeoutMs: 1000 })
    const running = sync.sync(state)
    await waitUntil(() => network.requests.length === 1)
    expect(network.requests[0]?.signal?.aborted).toBe(false)
    await timers.advance(1000)
    const result = await running
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('timeout')
    expect(result.status.retryable).toBe(true)
    expect(network.requests).toHaveLength(1)
    expect(network.requests[0]?.signal?.aborted).toBe(true)
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    const saved = decodeClapLocalRecord(cache.data.get(CLAP_STORE_KEY))
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.value.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })

  it('re-reads the map after a lost PUT response and confirms an already applied write', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const applied = snapshot({ [PATH_A]: entry('100:1', 10, 1) })
    let putCount = 0
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        if (network.requests.length === 1) return responseJson(204)
        expect(request.headers['If-None-Match']).toBeUndefined()
        return responseJson(200, mapBody(applied), '"e1"')
      }
      putCount++
      expect(putCount).toBe(1)
      return Promise.reject(new Error('connection reset after upload'))
    })
    const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [100] })
    const running = sync.sync(state)
    await waitUntil(() => network.requests.length === 2)
    await timers.advance(100)
    const result = await running
    expect(result.ok).toBe(true)
    expect(putCount).toBe(1)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'GET'])
    expect(result.state?.card.etag).toBe('"e1"')
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    sync.dispose()
  })

  it('re-reads and re-sends after a lost PUT response that was not applied', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    let putCount = 0
    const network = mockFetch((request) => {
      if (request.method === 'GET') {
        if (network.requests.length === 1) return responseJson(204)
        return responseJson(204)
      }
      putCount++
      if (putCount === 1) return Promise.reject(new Error('response lost'))
      expect(request.headers['If-None-Match']).toBe('*')
      return responseJson(201, undefined, '"e1"')
    })
    const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [100] })
    const running = sync.sync(state)
    await waitUntil(() => network.requests.length === 2)
    await timers.advance(100)
    const result = await running
    expect(result.ok).toBe(true)
    expect(putCount).toBe(2)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT', 'GET', 'PUT'])
    expect(result.state?.card.etag).toBe('"e1"')
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    sync.dispose()
  })

  it('stops immediately on permanent HTTP failures without a retry timer', async () => {
    const cases: Array<[number, string]> = [
      [401, 'unauthorized'],
      [403, 'read-only'],
      [404, 'unsupported'],
      [413, 'too-large'],
    ]
    for (const [status, reason] of cases) {
      const cache = new FakeCache()
      const timers = new TestTimers()
      const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
      const network = mockFetch(() => responseJson(status))
      const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [100, 200] })
      const result = await sync.sync(state)
      expect(result.ok).toBe(false)
      expect(result.reason).toBe(reason)
      expect(network.requests).toHaveLength(1)
      expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
      expect(timers.scheduled.filter((ms) => ms < 1000)).toEqual([])
      sync.dispose()
    }
  })

  it('treats old firmware 404 as unsupported and keeps pending without a loop', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const network = mockFetch((request) => {
      expect(request.method).toBe('GET')
      expect(request.headers['If-None-Match']).toBeUndefined()
      return responseJson(404, 'not found')
    })
    const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [100, 200] })
    const result = await sync.sync(state)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('unsupported')
    expect(result.message).toMatch(/firmware/i)
    expect(network.requests).toHaveLength(1)
    expect(network.requests[0]?.method).toBe('GET')
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    expect(timers.scheduled.filter((ms) => ms < 1000)).toEqual([])
    sync.dispose()
  })

  it('keeps pending on a read-only PUT 403 without retrying', async () => {
    const cache = new FakeCache()
    const timers = new TestTimers()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      return responseJson(403)
    })
    const { sync } = makeSync(cache, network.fetch, { timers, retryDelaysMs: [100, 200] })
    const result = await sync.sync(state)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('read-only')
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(result.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    expect(timers.scheduled.filter((ms) => ms < 1000)).toEqual([])
    const saved = decodeClapLocalRecord(cache.data.get(CLAP_STORE_KEY))
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.value.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    sync.dispose()
  })
})

describe('CLAP sync persistence and restart', () => {
  it('persists offline pending changes and sends them after restart', async () => {
    const cache = new FakeCache()
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const offline = makeSync(cache, mockFetch(() => Promise.reject(new Error('offline'))).fetch)
    const failed = await offline.sync.sync(state)
    expect(failed.ok).toBe(false)
    expect(failed.reason).toBe('network')
    expect(failed.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    offline.sync.dispose()
    const saved = decodeClapLocalRecord(cache.data.get(CLAP_STORE_KEY))
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.value.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)

    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      const sent = bodySnapshot(request.body)
      expect(sortedPaths(sent)).toEqual([PATH_A])
      return responseJson(201, undefined, '"e1"')
    })
    const restarted = makeSync(cache, network.fetch)
    const loaded = await restarted.sync.load()
    expect(loaded.ok).toBe(true)
    expect(loaded.source).toBe('v3')
    const result = await restarted.sync.sync()
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    restarted.sync.dispose()
  })

  it('continues in memory and over HTTP when IndexedDB writes fail, flagging tab-close loss risk', async () => {
    const cache = new FakeCache()
    cache.failSet = true
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      return responseJson(201, undefined, '"e1"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const result = await sync.sync(state)
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(result.state?.card.etag).toBe('"e1"')
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    expect(result.status.persistence).toBe('memory')
    expect(result.status.lossRiskOnClose).toBe(true)
    expect(result.status.storageMessage).toMatch(/lost if this tab closes/i)
    expect(cache.setCount).toBe(0)
    expect(await sync.persist()).toBe(false)
    expect(sync.getStatus().lossRiskOnClose).toBe(true)
    sync.dispose()
  })

  it('migrates legacy cache in memory when IDB write fails and still syncs', async () => {
    const cache = new FakeCache()
    cache.failSet = true
    cache.data.set(CLAP_LEGACY_V2_KEY, {
      format: CLAP_CACHE_FORMAT,
      version: CLAP_CACHE_VERSION,
      activeProfileKey: KEY,
      profiles: {
        [KEY]: {
          profile: PROFILE,
          generation: CLAP_DEFAULT_GENERATION,
          updatedAt: 1,
          entries: {
            [PATH_A]: { sig: '100:1', at: 10, vector: Array.from(makeVector(1)) },
          },
          failed: [],
        },
      },
    })
    const network = mockFetch((request) => {
      if (request.method === 'GET') return responseJson(204)
      const sent = bodySnapshot(request.body)
      expect(sortedPaths(sent)).toEqual([PATH_A])
      return responseJson(201, undefined, '"e1"')
    })
    const { sync } = makeSync(cache, network.fetch)
    const loaded = await sync.load()
    expect(loaded.ok).toBe(true)
    expect(loaded.source).toBe('v2')
    expect(loaded.state?.profiles.get(KEY)?.pending.has(PATH_A)).toBe(true)
    expect(sync.getStatus().persistence).toBe('memory')
    expect(sync.getStatus().lossRiskOnClose).toBe(true)
    expect(cache.data.has(CLAP_LEGACY_V2_KEY)).toBe(true)
    expect(cache.data.has(CLAP_STORE_KEY)).toBe(false)
    const result = await sync.sync()
    expect(result.ok).toBe(true)
    expect(network.requests.map((request) => request.method)).toEqual(['GET', 'PUT'])
    expect(clapLocalNeedsPut(result.state as ClapLocalState)).toBe(false)
    expect(result.status.lossRiskOnClose).toBe(true)
    sync.dispose()
  })

  it('starts an in-memory sync when storage reads throw', async () => {
    const cache = new FakeCache()
    cache.failGet = true
    const network = mockFetch(() => responseJson(204))
    const { sync } = makeSync(cache, network.fetch)
    const loaded = await sync.load()
    expect(loaded.ok).toBe(true)
    expect(loaded.source).toBe('empty')
    expect(sync.getStatus().persistence).toBe('memory')
    expect(sync.getStatus().lossRiskOnClose).toBe(true)
    const result = await sync.sync()
    expect(result.ok).toBe(true)
    expect(network.requests).toHaveLength(1)
    sync.dispose()
  })

  it('notifies status subscribers and exposes the checked IDB write contract', async () => {
    const cache = new FakeCache()
    const network = mockFetch((request) =>
      request.method === 'GET' ? responseJson(204) : responseJson(201, undefined, '"v1"'),
    )
    const { sync } = makeSync(cache, network.fetch)
    const seen: string[] = []
    const unsubscribe = sync.subscribe((status) => seen.push(status.phase))
    const state = withPending(confirmedState(emptySnapshot(), null), [{ path: PATH_A, value: entry('100:1', 10, 1) }])
    await sync.sync(state)
    unsubscribe()
    expect(seen).toContain('syncing')
    expect(seen).toContain('synced')

    // Node has no IndexedDB: the checked write reports false, while the
    // existing forgiving cacheSet contract still resolves to undefined.
    expect(await cacheSetChecked('clap-index-v3', { a: 1 })).toBe(false)
    await expect(cacheSet('clap-index-v3', { a: 1 })).resolves.toBeUndefined()
    sync.dispose()
  })
})
