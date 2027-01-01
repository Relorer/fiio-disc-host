/**
 * Syncs the local CLAP index with the player's `.fiio-disc-host/clap-index.json`
 * through the single Host endpoint `/api/clap/index`.
 *
 * Rules:
 *  - Only a page served by Host (a `cardTransport()` is installed) talks to the
 *    endpoint. The call is a plain same-origin `fetch`, never the emulator's
 *    `cardFetch`, and nothing is requested without Host.
 *  - Every pass starts by reading the map (conditional with If-None-Match only
 *    when a confirmed snapshot + ETag exist). A 304 reuses that snapshot, 204
 *    is an empty map. PUT always carries If-Match of the confirmed ETag or
 *    If-None-Match: * when creating.
 *  - A 412 re-reads the map, merges with the stage-3 rules and retries at most
 *    twice. A lost PUT response is re-read before retrying so an already
 *    applied write is confirmed instead of sent twice.
 *  - Confirmation clears only operations that were actually sent and still
 *    match their versions; changes made while a PUT is in flight (including
 *    for the same path) stay pending and are sent next in the same queue.
 *  - Network calls are sequential and concurrent `sync()` calls are merged.
 *    Retries happen only for transient failures with bounded delays; permanent
 *    failures keep local state/pending and stop without a request loop.
 *  - Local persistence uses the checked IndexedDB write. When it fails the
 *    state still lives in memory and syncs over HTTP, with an explicit
 *    `lossRiskOnClose` flag.
 *  - Each request times out after 15 s; bodies above the Host's 16 MiB limit
 *    are refused locally before sending.
 */
import { cardTransport } from '../gateway/address'
import { cacheDeleteChecked, cacheGet, cacheSetChecked } from '../lib/idb'
import {
  CLAP_LEGACY_V1_KEY,
  CLAP_LEGACY_V2_KEY,
  CLAP_STORE_KEY,
  applyClapServerSnapshot,
  clapLocalNeedsPut,
  confirmClapPut,
  emptyClapLocalState,
  migrateClapLocalState,
  planClapPut,
  saveClapLocalState,
  type ClapCurrentSignatures,
  type ClapLocalState,
  type ClapLocalStoreIO,
  type ClapMergeConflict,
  type ClapPutPlan,
} from './clapMerge'
import { decodeClapCache, parseClapIndexMap, type ClapIndexSnapshot } from './clapStorage'

export const CLAP_SYNC_URL = '/api/clap/index'
/** Matches the Host upload limit in http_server.c. */
export const CLAP_SYNC_MAX_BYTES = 16 * 1024 * 1024
export const CLAP_SYNC_TIMEOUT_MS = 15_000
/** Bounded delays for transient failures (two retries by default). */
export const CLAP_SYNC_RETRY_DELAYS_MS: readonly number[] = [1000, 3000]
/** After a 412: re-read, merge, PUT, at most two more times. */
export const CLAP_SYNC_MAX_CONFLICT_RETRIES = 2

export type ClapSyncErrorReason =
  | 'no-host'
  | 'timeout'
  | 'network'
  | 'server-error'
  | 'unauthorized'
  | 'read-only'
  | 'unsupported'
  | 'too-large'
  | 'invalid-response'
  | 'missing-etag'
  | 'invalid-snapshot'
  | 'conflict'
  | 'http-error'
  | 'cache-unreadable'

export type ClapSyncPhase = 'idle' | 'local-only' | 'syncing' | 'synced' | 'error'

export interface ClapSyncTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface ClapSyncOptions {
  /** Same-origin fetch implementation; only called when Host is present. */
  fetch?: typeof fetch
  timers?: ClapSyncTimers
  /** Local v3/migration store. Defaults to the checked IndexedDB cache. */
  cache?: ClapLocalStoreIO
  /** Host presence gate. Defaults to `cardTransport() !== null`. */
  hasHost?: () => boolean
  /** Optional current library file signatures for stage-3 conflict merging. */
  currentSignatures?: () => ClapCurrentSignatures | undefined
  timeoutMs?: number
  retryDelaysMs?: readonly number[]
  maxConflictRetries?: number
  maxBytes?: number
  now?: () => number
}

export interface ClapSyncStatus {
  phase: ClapSyncPhase
  reason: ClapSyncErrorReason | null
  message: string | null
  retryable: boolean
  httpStatus: number | null
  pending: boolean
  persistence: 'idb' | 'memory'
  /** True when pending/local changes exist only in memory and vanish on tab close. */
  lossRiskOnClose: boolean
  storageMessage: string | null
  etag: string | null
  conflicts: ClapMergeConflict[]
}

export interface ClapSyncResult {
  ok: boolean
  state: ClapLocalState | null
  status: ClapSyncStatus
  reason: ClapSyncErrorReason | null
  message: string | null
  conflicts: ClapMergeConflict[]
}

export interface ClapSyncLoadResult {
  ok: boolean
  state: ClapLocalState | null
  source?: 'v3' | 'v2' | 'v1' | 'empty'
  error?: string
  preserve?: true
}

export interface ClapSync {
  load(): Promise<ClapSyncLoadResult>
  getState(): ClapLocalState | null
  /** Replace the latest local state (after a local write/merge) in memory. */
  setState(state: ClapLocalState): void
  /** Persist the latest state to the local cache and report the checked result. */
  persist(): Promise<boolean>
  /** Queue/merge a sync pass; optional state replaces the latest local state. */
  sync(state?: ClapLocalState): Promise<ClapSyncResult>
  getStatus(): ClapSyncStatus
  subscribe(listener: (status: ClapSyncStatus) => void): () => void
  dispose(): void
}

interface SyncFailure {
  reason: ClapSyncErrorReason
  message: string
  transient: boolean
  httpStatus?: number
  conflict?: boolean
  lostResponse?: boolean
}

interface RawHttpSuccess {
  ok: true
  status: number
  etagRaw: string | null
  text: string
}

interface RawHttpFailure {
  ok: false
  reason: 'timeout' | 'network'
  message: string
  transient: true
}

type RawHttpResult = RawHttpSuccess | RawHttpFailure

type BaseOutcome =
  | { ok: true; notModified: true }
  | { ok: true; notModified: false; etag: string | null; snapshot: ClapIndexSnapshot | null }
  | { ok: false; failure: SyncFailure }

type PutOutcome = { ok: true; etag: string } | { ok: false; failure: SyncFailure }

const defaultTimers: ClapSyncTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function validStrongEtag(raw: string | null): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > 256 || value.startsWith('W/') || hasControlChar(value)) return null
  return value
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function sameVector(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function snapshotsEqual(a: ClapIndexSnapshot, b: ClapIndexSnapshot): boolean {
  if (a.activeProfileKey !== b.activeProfileKey || a.profiles.size !== b.profiles.size) return false
  for (const [key, bucketA] of a.profiles) {
    const bucketB = b.profiles.get(key)
    if (!bucketB) return false
    if (
      bucketA.profile.model !== bucketB.profile.model ||
      bucketA.profile.dtype !== bucketB.profile.dtype ||
      bucketA.profile.windows !== bucketB.profile.windows ||
      bucketA.generation !== bucketB.generation ||
      bucketA.updatedAt !== bucketB.updatedAt ||
      bucketA.entries.size !== bucketB.entries.size
    ) {
      return false
    }
    for (const [path, entryA] of bucketA.entries) {
      const entryB = bucketB.entries.get(path)
      if (
        !entryB ||
        entryA.sig !== entryB.sig ||
        entryA.at !== entryB.at ||
        !sameVector(entryA.vector, entryB.vector)
      ) {
        return false
      }
    }
  }
  return true
}

function classifyHttpStatus(status: number): SyncFailure {
  if (status === 401) {
    return {
      reason: 'unauthorized',
      message: 'The player requires authorization for the CLAP index (HTTP 401).',
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 403) {
    return {
      reason: 'read-only',
      message: 'The player refused access to the CLAP index; the card may be read-only (HTTP 403).',
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 404 || status === 405) {
    return {
      reason: 'unsupported',
      message: `The player firmware does not support the CLAP index endpoint (HTTP ${status}).`,
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 413) {
    return {
      reason: 'too-large',
      message: 'The player rejected the CLAP index as too large (HTTP 413).',
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 408) {
    return {
      reason: 'timeout',
      message: 'The player timed out while handling the CLAP index (HTTP 408).',
      transient: true,
      httpStatus: status,
    }
  }
  if (status === 429 || status >= 500) {
    return {
      reason: 'server-error',
      message: `The player could not handle the CLAP index request right now (HTTP ${status}).`,
      transient: true,
      httpStatus: status,
    }
  }
  return {
    reason: 'http-error',
    message: `Unexpected CLAP index response (HTTP ${status}).`,
    transient: false,
    httpStatus: status,
  }
}

export function createClapIdbCache(): ClapLocalStoreIO {
  return {
    get: (key) => cacheGet(key),
    set: (key, value) => cacheSetChecked(key, value),
    delete: async (key) => {
      await cacheDeleteChecked(key)
    },
  }
}

export function createClapSync(options: ClapSyncOptions = {}): ClapSync {
  const timers = options.timers ?? defaultTimers
  const cache = options.cache ?? createClapIdbCache()
  const hasHost = options.hasHost ?? (() => cardTransport() !== null)
  const timeoutMs = options.timeoutMs ?? CLAP_SYNC_TIMEOUT_MS
  const retryDelaysMs = options.retryDelaysMs ?? CLAP_SYNC_RETRY_DELAYS_MS
  const maxConflictRetries = options.maxConflictRetries ?? CLAP_SYNC_MAX_CONFLICT_RETRIES
  const maxBytes = options.maxBytes ?? CLAP_SYNC_MAX_BYTES
  const now = options.now ?? (() => Date.now())
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init))

  let latest: ClapLocalState | null = null
  let loaded = false
  let loadSource: ClapSyncLoadResult['source']
  let persistence: 'idb' | 'memory' = 'idb'
  let storageMessage: string | null = null
  let running: Promise<ClapSyncResult> | null = null
  let disposed = false
  let retryTimer: unknown = null
  let retryWake: (() => void) | null = null
  const activeControllers = new Set<AbortController>()
  const listeners = new Set<(status: ClapSyncStatus) => void>()

  let status: ClapSyncStatus = {
    phase: 'idle',
    reason: null,
    message: null,
    retryable: false,
    httpStatus: null,
    pending: false,
    persistence: 'idb',
    lossRiskOnClose: false,
    storageMessage: null,
    etag: null,
    conflicts: [],
  }

  function updateStatus(patch: Partial<ClapSyncStatus> = {}): void {
    const pending = latest ? clapLocalNeedsPut(latest) : false
    status = {
      ...status,
      ...patch,
      pending,
      persistence,
      lossRiskOnClose: persistence === 'memory',
      storageMessage,
      etag: latest?.card.etag ?? null,
      conflicts: patch.conflicts ? [...patch.conflicts] : [...status.conflicts],
    }
    for (const listener of listeners) {
      try {
        listener(status)
      } catch {
        // A status listener must never break syncing.
      }
    }
  }

  function makeResult(ok: boolean, conflicts: ClapMergeConflict[] = status.conflicts): ClapSyncResult {
    return {
      ok,
      state: latest,
      status,
      reason: status.reason,
      message: status.message,
      conflicts: [...conflicts],
    }
  }

  async function saveLatest(): Promise<boolean> {
    if (!latest) return false
    let saved: boolean
    try {
      saved = await saveClapLocalState(cache, latest)
    } catch {
      saved = false
    }
    if (saved) {
      if (persistence !== 'idb' || storageMessage !== null) {
        persistence = 'idb'
        storageMessage = null
      }
    } else {
      persistence = 'memory'
      storageMessage =
        'Browser storage is unavailable; CLAP changes are kept in memory only and will be lost if this tab closes.'
    }
    return saved
  }

  async function loadLocal(): Promise<ClapSyncLoadResult> {
    let rawV3: unknown
    try {
      rawV3 = await cache.get(CLAP_STORE_KEY)
    } catch (err) {
      // Storage is unreadable: keep working in memory and over HTTP.
      latest = emptyClapLocalState({ migrationDone: true })
      loaded = true
      loadSource = 'empty'
      persistence = 'memory'
      storageMessage =
        'Browser storage could not be read; CLAP changes are kept in memory only and will be lost if this tab closes.'
      updateStatus({ phase: 'idle', reason: null, message: null, retryable: false, httpStatus: null })
      return {
        ok: true,
        state: latest,
        source: 'empty',
        error: `Cannot read CLAP local record: ${errorMessage(err)}`,
      }
    }

    if (rawV3 !== undefined) {
      const migrated = migrateClapLocalState({ v3: rawV3 }, now())
      if (!migrated.ok) {
        updateStatus({
          phase: 'error',
          reason: 'cache-unreadable',
          message: migrated.error,
          retryable: false,
          httpStatus: null,
          conflicts: [],
        })
        return { ok: false, state: null, error: migrated.error, preserve: true }
      }
      latest = migrated.state
      loaded = true
      loadSource = 'v3'
      persistence = 'idb'
      storageMessage = null
      updateStatus({ phase: 'idle', reason: null, message: null, retryable: false, httpStatus: null })
      return { ok: true, state: latest, source: 'v3' }
    }

    let rawV2: unknown
    let rawV1: unknown
    try {
      rawV2 = await cache.get(CLAP_LEGACY_V2_KEY)
      if (rawV2 === undefined) {
        rawV1 = await cache.get(CLAP_LEGACY_V1_KEY)
      } else if (!decodeClapCache(rawV2).ok) {
        rawV1 = await cache.get(CLAP_LEGACY_V1_KEY)
      }
    } catch (err) {
      latest = emptyClapLocalState({ migrationDone: true })
      loaded = true
      loadSource = 'empty'
      persistence = 'memory'
      storageMessage =
        'Browser storage could not be read; CLAP changes are kept in memory only and will be lost if this tab closes.'
      updateStatus({ phase: 'idle', reason: null, message: null, retryable: false, httpStatus: null })
      return {
        ok: true,
        state: latest,
        source: 'empty',
        error: `Cannot read legacy CLAP cache: ${errorMessage(err)}`,
      }
    }

    const migrated = migrateClapLocalState({ v2: rawV2, v1: rawV1 }, now())
    if (!migrated.ok) {
      updateStatus({
        phase: 'error',
        reason: 'cache-unreadable',
        message: migrated.error,
        retryable: false,
        httpStatus: null,
        conflicts: [],
      })
      return { ok: false, state: null, error: migrated.error, preserve: true }
    }
    latest = migrated.state
    loaded = true
    loadSource = migrated.source
    const saved = await saveLatest()
    if (saved) {
      for (const key of migrated.legacyKeys) {
        try {
          await cache.delete(key)
        } catch {
          // v3 already exists, so leftover legacy data can never migrate twice.
        }
      }
    }
    updateStatus({ phase: 'idle', reason: null, message: null, retryable: false, httpStatus: null })
    return {
      ok: true,
      state: latest,
      source: migrated.source,
      ...(saved ? {} : { error: storageMessage ?? undefined }),
    }
  }

  async function load(): Promise<ClapSyncLoadResult> {
    if (loaded && latest) return { ok: true, state: latest, source: loadSource }
    return loadLocal()
  }

  function setState(state: ClapLocalState): void {
    latest = state
    loaded = true
    updateStatus()
  }

  async function persist(): Promise<boolean> {
    const saved = await saveLatest()
    updateStatus()
    return saved
  }

  function waitDelay(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (disposed) {
        resolve()
        return
      }
      retryWake = resolve
      retryTimer = timers.setTimeout(() => {
        retryTimer = null
        retryWake = null
        resolve()
      }, ms)
    })
  }

  async function requestRaw(
    method: 'GET' | 'PUT',
    headers: Record<string, string>,
    body?: string,
  ): Promise<RawHttpResult> {
    const controller = new AbortController()
    activeControllers.add(controller)
    const timeoutError = new Error('CLAP index request timed out')
    const timer = timers.setTimeout(() => {
      controller.abort()
    }, timeoutMs)
    const aborted = new Promise<never>((_resolve, reject) => {
      if (controller.signal.aborted) reject(timeoutError)
      else controller.signal.addEventListener('abort', () => reject(timeoutError), { once: true })
    })
    try {
      const init: RequestInit = { method, headers, signal: controller.signal }
      if (method === 'GET') init.cache = 'no-store'
      if (body !== undefined) init.body = body
      const response = await Promise.race([fetchImpl(CLAP_SYNC_URL, init), aborted])
      const statusCode = response.status
      const etagRaw = response.headers.get('ETag')
      let text = ''
      if (statusCode !== 204 && statusCode !== 304) {
        text = await Promise.race([response.text(), aborted])
      }
      return { ok: true, status: statusCode, etagRaw, text }
    } catch (err) {
      if (err === timeoutError || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return {
          ok: false,
          reason: 'timeout',
          message: 'The player did not answer the CLAP index request in time.',
          transient: true,
        }
      }
      return {
        ok: false,
        reason: 'network',
        message: `Cannot reach the player CLAP index: ${errorMessage(err)}`,
        transient: true,
      }
    } finally {
      timers.clearTimeout(timer)
      activeControllers.delete(controller)
    }
  }

  async function fetchBase(forceUnconditional: boolean): Promise<BaseOutcome> {
    const state = latest
    const conditionalEtag =
      !forceUnconditional && state && typeof state.card.etag === 'string' && state.card.etag.length > 0
        ? state.card.etag
        : null
    const headers: Record<string, string> = {}
    if (conditionalEtag) headers['If-None-Match'] = conditionalEtag
    const raw = await requestRaw('GET', headers)
    if (!raw.ok) {
      return {
        ok: false,
        failure: { reason: raw.reason, message: raw.message, transient: true },
      }
    }
    if (raw.status === 304) {
      if (!conditionalEtag) {
        return {
          ok: false,
          failure: {
            reason: 'invalid-response',
            message: 'The player answered 304 without a confirmed CLAP snapshot.',
            transient: false,
            httpStatus: 304,
          },
        }
      }
      return { ok: true, notModified: true }
    }
    if (raw.status === 204) return { ok: true, notModified: false, etag: null, snapshot: null }
    if (raw.status === 200) {
      const etag = validStrongEtag(raw.etagRaw)
      if (!etag) {
        return {
          ok: false,
          failure: {
            reason: 'missing-etag',
            message: 'The player sent the CLAP index without a valid ETag; local data was kept.',
            transient: false,
            httpStatus: 200,
          },
        }
      }
      const parsed = parseClapIndexMap(raw.text)
      if (!parsed.ok) {
        return {
          ok: false,
          failure: {
            reason: 'invalid-snapshot',
            message: `The player sent an invalid CLAP index (${parsed.error}); local data was kept.`,
            transient: false,
            httpStatus: 200,
          },
        }
      }
      return { ok: true, notModified: false, etag, snapshot: parsed.value }
    }
    return { ok: false, failure: classifyHttpStatus(raw.status) }
  }

  async function sendPut(plan: ClapPutPlan): Promise<PutOutcome> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (plan.ifMatch) headers['If-Match'] = plan.ifMatch
    else headers['If-None-Match'] = plan.ifNoneMatch ?? '*'
    const raw = await requestRaw('PUT', headers, plan.body)
    if (!raw.ok) {
      return {
        ok: false,
        failure: {
          reason: raw.reason,
          message: raw.message,
          transient: true,
          lostResponse: true,
        },
      }
    }
    if (raw.status === 200 || raw.status === 201 || raw.status === 204) {
      const etag = validStrongEtag(raw.etagRaw)
      if (!etag) {
        return {
          ok: false,
          failure: {
            reason: 'missing-etag',
            message: 'The player saved the CLAP index without returning an ETag; local changes stay pending.',
            transient: false,
            httpStatus: raw.status,
          },
        }
      }
      return { ok: true, etag }
    }
    if (raw.status === 412) {
      return {
        ok: false,
        failure: {
          reason: 'conflict',
          message: 'The CLAP index changed on the player while saving.',
          transient: false,
          httpStatus: 412,
          conflict: true,
        },
      }
    }
    return { ok: false, failure: classifyHttpStatus(raw.status) }
  }

  function currentSignatures(): ClapCurrentSignatures | undefined {
    try {
      return options.currentSignatures?.()
    } catch {
      return undefined
    }
  }

  function finishSuccess(conflicts: ClapMergeConflict[]): ClapSyncResult {
    updateStatus({
      phase: 'synced',
      reason: null,
      message: null,
      retryable: false,
      httpStatus: null,
      conflicts,
    })
    return makeResult(true, conflicts)
  }

  function finishFailure(failure: SyncFailure, conflicts: ClapMergeConflict[]): ClapSyncResult {
    updateStatus({
      phase: 'error',
      reason: failure.reason,
      message: failure.message,
      retryable: failure.transient,
      httpStatus: failure.httpStatus ?? null,
      conflicts,
    })
    return makeResult(false, conflicts)
  }

  async function runPass(): Promise<ClapSyncResult> {
    if (!loaded || !latest) {
      const loadedResult = await loadLocal()
      if (!loadedResult.ok) {
        return makeResult(false, [])
      }
    }

    // Persist local pending changes before any network work so an offline
    // session survives a restart (and storage failure is visible in status).
    await saveLatest()

    if (!hasHost()) {
      updateStatus({
        phase: 'local-only',
        reason: 'no-host',
        message: 'Host is not available; the CLAP index is kept locally.',
        retryable: false,
        httpStatus: null,
        conflicts: [],
      })
      return makeResult(false, [])
    }

    updateStatus({ phase: 'syncing', reason: null, message: null, retryable: false, httpStatus: null, conflicts: [] })

    const accumulatedConflicts: ClapMergeConflict[] = []
    let needGet = true
    let forceUnconditionalGet = false
    let transientRetries = 0
    let conflictRetries = 0

    for (;;) {
      if (disposed) return makeResult(false, accumulatedConflicts)

      if (needGet) {
        const base = await fetchBase(forceUnconditionalGet)
        if (!base.ok) {
          if (base.failure.transient && transientRetries < retryDelaysMs.length) {
            const delay = retryDelaysMs[transientRetries] ?? 0
            transientRetries++
            updateStatus({
              phase: 'syncing',
              reason: base.failure.reason,
              message: base.failure.message,
              retryable: true,
              httpStatus: base.failure.httpStatus ?? null,
              conflicts: accumulatedConflicts,
            })
            await waitDelay(delay)
            continue
          }
          return finishFailure(base.failure, accumulatedConflicts)
        }
        const baseState = latest as ClapLocalState
        const response = base.notModified
          ? { etag: baseState.card.etag, snapshot: baseState.card.snapshot }
          : { etag: base.etag, snapshot: base.snapshot }
        const merged = applyClapServerSnapshot(baseState, response, {
          now: now(),
          currentSignatures: currentSignatures(),
        })
        latest = merged.state
        accumulatedConflicts.push(...merged.conflicts)
        await saveLatest()
        updateStatus({ conflicts: accumulatedConflicts, etag: latest.card.etag })
      }

      const state = latest as ClapLocalState
      if (!clapLocalNeedsPut(state)) return finishSuccess(accumulatedConflicts)

      const plan = planClapPut(state)
      if (snapshotsEqual(plan.snapshot, state.card.snapshot)) return finishSuccess(accumulatedConflicts)

      const bytes = utf8Length(plan.body)
      if (bytes > maxBytes) {
        return finishFailure(
          {
            reason: 'too-large',
            message: `The CLAP index is ${bytes} bytes, above the ${maxBytes} byte limit; it was not sent.`,
            transient: false,
          },
          accumulatedConflicts,
        )
      }

      const put = await sendPut(plan)
      if (!put.ok) {
        if (put.failure.conflict && put.failure.httpStatus === 412) {
          if (conflictRetries >= maxConflictRetries) {
            return finishFailure(
              {
                reason: 'conflict',
                message: 'The CLAP index kept changing on the player; local changes are still pending.',
                transient: false,
                httpStatus: 412,
              },
              accumulatedConflicts,
            )
          }
          conflictRetries++
          needGet = true
          forceUnconditionalGet = true
          await saveLatest()
          continue
        }
        if (put.failure.transient && transientRetries < retryDelaysMs.length) {
          const delay = retryDelaysMs[transientRetries] ?? 0
          transientRetries++
          updateStatus({
            phase: 'syncing',
            reason: put.failure.reason,
            message: put.failure.message,
            retryable: true,
            httpStatus: put.failure.httpStatus ?? null,
            conflicts: accumulatedConflicts,
          })
          // Re-read the map before retrying so an already applied PUT is
          // confirmed from the card instead of being sent again blindly.
          needGet = true
          forceUnconditionalGet = true
          await saveLatest()
          await waitDelay(delay)
          continue
        }
        return finishFailure(put.failure, accumulatedConflicts)
      }

      const current = latest as ClapLocalState
      latest = confirmClapPut(current, plan.snapshot, put.etag, now())
      await saveLatest()
      transientRetries = 0
      conflictRetries = 0
      needGet = false
      forceUnconditionalGet = false
      updateStatus({ etag: latest.card.etag, conflicts: accumulatedConflicts })
      // Loop: if in-flight local changes remain pending, send them with the
      // freshly confirmed ETag; otherwise the success check below ends here.
    }
  }

  async function runQueue(): Promise<ClapSyncResult> {
    try {
      return await runPass()
    } catch (err) {
      return finishFailure(
        {
          reason: 'invalid-response',
          message: `CLAP sync failed: ${errorMessage(err)}`,
          transient: false,
        },
        [],
      )
    }
  }

  function sync(nextState?: ClapLocalState): Promise<ClapSyncResult> {
    if (nextState) {
      latest = nextState
      loaded = true
      updateStatus()
    }
    if (running) return running
    const run = runQueue().finally(() => {
      if (running === run) running = null
    })
    running = run
    return run
  }

  function getStatus(): ClapSyncStatus {
    return status
  }

  function subscribe(listener: (status: ClapSyncStatus) => void): () => void {
    listeners.add(listener)
    try {
      listener(status)
    } catch {
      // Ignore listener errors.
    }
    return () => listeners.delete(listener)
  }

  function dispose(): void {
    disposed = true
    if (retryTimer !== null) {
      timers.clearTimeout(retryTimer)
      retryTimer = null
    }
    if (retryWake) {
      const wake = retryWake
      retryWake = null
      wake()
    }
    for (const controller of activeControllers) controller.abort()
    activeControllers.clear()
    listeners.clear()
  }

  return {
    load,
    getState: () => latest,
    setState,
    persist,
    sync,
    getStatus,
    subscribe,
    dispose,
  }
}
