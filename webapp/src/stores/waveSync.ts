/**
 * Syncs the compact Wave classification index with the player's
 * `.fiio-disc-host/wave-index.json` through the single Host endpoint
 * `/api/wave/index`. The CLAP index and its format are untouched.
 *
 * Rules:
 *  - Only a page served by Host talks to the endpoint; USB storage mode and
 *    missing Host stay local-only with a visible status and no requests.
 *  - Local state is saved first, then every pass starts with a conditional GET
 *    (`If-None-Match` only with a confirmed snapshot + ETag). All pending
 *    changes are sent in one batched conditional PUT (`If-Match` or
 *    `If-None-Match: *`).
 *  - A `412` re-reads unconditionally, merges by current file signature and
 *    adapter version and retries at most twice. Results for other adapters and
 *    changes made while a PUT is in flight stay pending.
 *  - Requests time out after 15 s, transient failures retry twice (1 s, 3 s),
 *    bodies above 16 MiB are refused before sending, and permanent failures
 *    (USB, old Host 404/405, unauthorized, read-only, invalid/missing ETag or
 *    snapshot, conflict, too-large) keep local state pending without a loop.
 */
import { cardTransport } from '../gateway/address'
import { cacheDeleteChecked, cacheGet, cacheSetChecked } from '../lib/idb'
import { isUsbConnected } from './usb'
import {
  applyWaveServerSnapshot,
  confirmWavePut,
  emptyWaveLocalState,
  loadWaveLocalState,
  planWavePut,
  saveWaveLocalState,
  waveLocalNeedsPut,
  waveSnapshotsEqual,
  waveTemporaryErrorCount,
  type WaveCurrentSignatures,
  type WaveLocalState,
  type WaveLocalStoreIO,
  type WaveMergeConflict,
  type WavePutPlan,
} from './waveIndex'
import { parseWaveIndexMap, type WaveIndexSnapshot } from './waveIndex'

export const WAVE_SYNC_URL = '/api/wave/index'
/** Matches the Host upload limit in http_server.c. */
export const WAVE_SYNC_MAX_BYTES = 16 * 1024 * 1024
export const WAVE_SYNC_TIMEOUT_MS = 15_000
/** Bounded delays for transient failures (two retries by default). */
export const WAVE_SYNC_RETRY_DELAYS_MS: readonly number[] = [1000, 3000]
/** After a 412: re-read, merge, PUT, at most two more times. */
export const WAVE_SYNC_MAX_CONFLICT_RETRIES = 2

export type WaveSyncErrorReason =
  | 'no-host'
  | 'usb'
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

export type WaveSyncPhase = 'idle' | 'local-only' | 'syncing' | 'synced' | 'error'

export interface WaveSyncTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface WaveSyncOptions {
  /** Same-origin fetch implementation; only called when Host is present. */
  fetch?: typeof fetch
  timers?: WaveSyncTimers
  /** Local store. Defaults to the checked IndexedDB cache. */
  cache?: WaveLocalStoreIO
  /** Host presence gate. Defaults to `cardTransport() !== null`. */
  hasHost?: () => boolean
  /** USB storage mode gate. Defaults to `isUsbConnected()`. */
  isUsb?: () => boolean
  /** Optional current library file signatures for conflict merging. */
  currentSignatures?: () => WaveCurrentSignatures | undefined
  timeoutMs?: number
  retryDelaysMs?: readonly number[]
  maxConflictRetries?: number
  maxBytes?: number
  now?: () => number
}

export interface WaveSyncStatus {
  phase: WaveSyncPhase
  reason: WaveSyncErrorReason | null
  message: string | null
  retryable: boolean
  httpStatus: number | null
  pending: boolean
  persistence: 'idb' | 'memory'
  /** True when pending/local changes exist only in memory and vanish on tab close. */
  lossRiskOnClose: boolean
  storageMessage: string | null
  etag: string | null
  conflicts: WaveMergeConflict[]
  temporaryErrors: number
}

export interface WaveSyncResult {
  ok: boolean
  state: WaveLocalState | null
  status: WaveSyncStatus
  reason: WaveSyncErrorReason | null
  message: string | null
  conflicts: WaveMergeConflict[]
}

export interface WaveSyncLoadResult {
  ok: boolean
  state: WaveLocalState | null
  source?: 'store' | 'empty'
  error?: string
  preserve?: true
}

export interface WaveSync {
  load(): Promise<WaveSyncLoadResult>
  getState(): WaveLocalState | null
  /** Replace the latest local state (after a local write/merge) in memory. */
  setState(state: WaveLocalState): void
  /** Persist the latest state to the local cache and report the checked result. */
  persist(): Promise<boolean>
  /** Queue/merge a sync pass; optional state replaces the latest local state. */
  sync(state?: WaveLocalState): Promise<WaveSyncResult>
  getStatus(): WaveSyncStatus
  subscribe(listener: (status: WaveSyncStatus) => void): () => void
  dispose(): void
}

interface SyncFailure {
  reason: WaveSyncErrorReason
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
  | { ok: true; notModified: false; etag: string | null; snapshot: WaveIndexSnapshot | null }
  | { ok: false; failure: SyncFailure }

type PutOutcome = { ok: true; etag: string } | { ok: false; failure: SyncFailure }

const defaultTimers: WaveSyncTimers = {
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

function classifyHttpStatus(status: number): SyncFailure {
  if (status === 401) {
    return {
      reason: 'unauthorized',
      message: 'The player requires authorization for the Wave index (HTTP 401).',
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 403) {
    return {
      reason: 'read-only',
      message: 'The player refused access to the Wave index; the card may be read-only (HTTP 403).',
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 404 || status === 405) {
    return {
      reason: 'unsupported',
      message: `The player firmware does not support the Wave index endpoint (HTTP ${status}).`,
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 413) {
    return {
      reason: 'too-large',
      message: 'The player rejected the Wave index as too large (HTTP 413).',
      transient: false,
      httpStatus: status,
    }
  }
  if (status === 408) {
    return {
      reason: 'timeout',
      message: 'The player timed out while handling the Wave index (HTTP 408).',
      transient: true,
      httpStatus: status,
    }
  }
  if (status === 429 || status >= 500) {
    return {
      reason: 'server-error',
      message: `The player could not handle the Wave index request right now (HTTP ${status}).`,
      transient: true,
      httpStatus: status,
    }
  }
  return {
    reason: 'http-error',
    message: `Unexpected Wave index response (HTTP ${status}).`,
    transient: false,
    httpStatus: status,
  }
}

export function createWaveIdbCache(): WaveLocalStoreIO {
  return {
    get: (key) => cacheGet(key),
    set: (key, value) => cacheSetChecked(key, value),
    delete: async (key) => {
      await cacheDeleteChecked(key)
    },
  }
}

export function createWaveSync(options: WaveSyncOptions = {}): WaveSync {
  const timers = options.timers ?? defaultTimers
  const cache = options.cache ?? createWaveIdbCache()
  const hasHost = options.hasHost ?? (() => cardTransport() !== null)
  const isUsb = options.isUsb ?? (() => isUsbConnected())
  const timeoutMs = options.timeoutMs ?? WAVE_SYNC_TIMEOUT_MS
  const retryDelaysMs = options.retryDelaysMs ?? WAVE_SYNC_RETRY_DELAYS_MS
  const maxConflictRetries = options.maxConflictRetries ?? WAVE_SYNC_MAX_CONFLICT_RETRIES
  const maxBytes = options.maxBytes ?? WAVE_SYNC_MAX_BYTES
  const now = options.now ?? (() => Date.now())
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init))

  let latest: WaveLocalState | null = null
  let loaded = false
  let loadSource: WaveSyncLoadResult['source']
  let persistence: 'idb' | 'memory' = 'idb'
  let storageMessage: string | null = null
  let running: Promise<WaveSyncResult> | null = null
  let disposed = false
  let retryTimer: unknown = null
  let retryWake: (() => void) | null = null
  const activeControllers = new Set<AbortController>()
  const listeners = new Set<(status: WaveSyncStatus) => void>()

  let status: WaveSyncStatus = {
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
    temporaryErrors: 0,
  }

  function updateStatus(patch: Partial<WaveSyncStatus> = {}): void {
    const pending = latest ? waveLocalNeedsPut(latest) : false
    status = {
      ...status,
      ...patch,
      pending,
      persistence,
      lossRiskOnClose: persistence === 'memory',
      storageMessage,
      etag: latest?.card.etag ?? null,
      conflicts: patch.conflicts ? [...patch.conflicts] : [...status.conflicts],
      temporaryErrors: waveTemporaryErrorCount(latest),
    }
    for (const listener of listeners) {
      try {
        listener(status)
      } catch {
        // A status listener must never break syncing.
      }
    }
  }

  function makeResult(ok: boolean, conflicts: WaveMergeConflict[] = status.conflicts): WaveSyncResult {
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
      saved = await saveWaveLocalState(cache, latest)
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
        'Browser storage is unavailable; Wave classification results are kept in memory only and will be lost if this tab closes.'
    }
    return saved
  }

  async function loadLocal(): Promise<WaveSyncLoadResult> {
    const loadedResult = await loadWaveLocalState(cache)
    if (!loadedResult.ok) {
      if (loadedResult.ioError) {
        latest = emptyWaveLocalState()
        loaded = true
        loadSource = 'empty'
        persistence = 'memory'
        storageMessage =
          'Browser storage could not be read; Wave classification results are kept in memory only and will be lost if this tab closes.'
        updateStatus({ phase: 'idle', reason: null, message: null, retryable: false, httpStatus: null })
        return {
          ok: true,
          state: latest,
          source: 'empty',
          error: loadedResult.error,
        }
      }
      updateStatus({
        phase: 'error',
        reason: 'cache-unreadable',
        message: loadedResult.error ?? 'Invalid wave local record',
        retryable: false,
        httpStatus: null,
        conflicts: [],
      })
      return { ok: false, state: null, error: loadedResult.error, preserve: true }
    }
    latest = loadedResult.state ?? emptyWaveLocalState()
    loaded = true
    loadSource = loadedResult.source ?? 'store'
    persistence = 'idb'
    storageMessage = null
    updateStatus({ phase: 'idle', reason: null, message: null, retryable: false, httpStatus: null })
    return { ok: true, state: latest, source: loadSource }
  }

  async function load(): Promise<WaveSyncLoadResult> {
    if (loaded && latest) return { ok: true, state: latest, source: loadSource }
    return loadLocal()
  }

  function setState(state: WaveLocalState): void {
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
    const timeoutError = new Error('Wave index request timed out')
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
      const response = await Promise.race([fetchImpl(WAVE_SYNC_URL, init), aborted])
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
          message: 'The player did not answer the Wave index request in time.',
          transient: true,
        }
      }
      return {
        ok: false,
        reason: 'network',
        message: `Cannot reach the player Wave index: ${errorMessage(err)}`,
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
            message: 'The player answered 304 without a confirmed Wave snapshot.',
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
            message: 'The player sent the Wave index without a valid ETag; local data was kept.',
            transient: false,
            httpStatus: 200,
          },
        }
      }
      const bytes = utf8Length(raw.text)
      if (bytes > maxBytes) {
        return {
          ok: false,
          failure: {
            reason: 'too-large',
            message: `The Wave index sent by the player is ${bytes} bytes, above the ${maxBytes} byte limit; local data was kept.`,
            transient: false,
            httpStatus: 200,
          },
        }
      }
      const parsed = parseWaveIndexMap(raw.text)
      if (!parsed.ok) {
        return {
          ok: false,
          failure: {
            reason: 'invalid-snapshot',
            message: `The player sent an invalid Wave index (${parsed.error}); local data was kept and the card file was not overwritten.`,
            transient: false,
            httpStatus: 200,
          },
        }
      }
      return { ok: true, notModified: false, etag, snapshot: parsed.value }
    }
    return { ok: false, failure: classifyHttpStatus(raw.status) }
  }

  async function sendPut(plan: WavePutPlan): Promise<PutOutcome> {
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
            message: 'The player saved the Wave index without returning an ETag; local changes stay pending.',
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
          message: 'The Wave index changed on the player while saving.',
          transient: false,
          httpStatus: 412,
          conflict: true,
        },
      }
    }
    return { ok: false, failure: classifyHttpStatus(raw.status) }
  }

  function currentSignatures(): WaveCurrentSignatures | undefined {
    try {
      return options.currentSignatures?.()
    } catch {
      return undefined
    }
  }

  function finishSuccess(conflicts: WaveMergeConflict[]): WaveSyncResult {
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

  function finishFailure(failure: SyncFailure, conflicts: WaveMergeConflict[]): WaveSyncResult {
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

  async function runPass(): Promise<WaveSyncResult> {
    if (!loaded || !latest) {
      const loadedResult = await loadLocal()
      if (!loadedResult.ok) return makeResult(false, [])
    }

    // Save the local snapshot first so offline work survives a reload.
    await saveLatest()

    if (isUsb()) {
      updateStatus({
        phase: 'local-only',
        reason: 'usb',
        message: 'USB storage mode is active; Wave classification results are kept locally.',
        retryable: false,
        httpStatus: null,
        conflicts: [],
      })
      return makeResult(false, [])
    }

    if (!hasHost()) {
      updateStatus({
        phase: 'local-only',
        reason: 'no-host',
        message: 'Host is not available; Wave classification results are kept locally.',
        retryable: false,
        httpStatus: null,
        conflicts: [],
      })
      return makeResult(false, [])
    }

    updateStatus({ phase: 'syncing', reason: null, message: null, retryable: false, httpStatus: null, conflicts: [] })

    const accumulatedConflicts: WaveMergeConflict[] = []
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
        const baseState = latest as WaveLocalState
        const response = base.notModified
          ? { etag: baseState.card.etag, snapshot: baseState.card.snapshot }
          : { etag: base.etag, snapshot: base.snapshot }
        const merged = applyWaveServerSnapshot(baseState, response, {
          now: now(),
          currentSignatures: currentSignatures(),
        })
        latest = merged.state
        accumulatedConflicts.push(...merged.conflicts)
        await saveLatest()
        updateStatus({ conflicts: accumulatedConflicts, etag: latest.card.etag })
      }

      const state = latest as WaveLocalState
      if (!waveLocalNeedsPut(state)) return finishSuccess(accumulatedConflicts)

      const plan = planWavePut(state)
      if (waveSnapshotsEqual(plan.snapshot, state.card.snapshot)) return finishSuccess(accumulatedConflicts)

      const bytes = utf8Length(plan.body)
      if (bytes > maxBytes) {
        return finishFailure(
          {
            reason: 'too-large',
            message: `The Wave index is ${bytes} bytes, above the ${maxBytes} byte limit; it was not sent.`,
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
                message: 'The Wave index kept changing on the player; local changes are still pending.',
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
          // Re-read before retrying so an applied write is confirmed from the
          // card instead of being sent twice.
          needGet = true
          forceUnconditionalGet = true
          await saveLatest()
          await waitDelay(delay)
          continue
        }
        return finishFailure(put.failure, accumulatedConflicts)
      }

      const current = latest as WaveLocalState
      latest = confirmWavePut(current, plan.snapshot, put.etag, now())
      await saveLatest()
      transientRetries = 0
      conflictRetries = 0
      needGet = false
      forceUnconditionalGet = false
      updateStatus({ etag: latest.card.etag, conflicts: accumulatedConflicts })
      // Loop: changes made while the PUT was in flight remain pending and are
      // sent next with the freshly confirmed ETag.
    }
  }

  async function runQueue(): Promise<WaveSyncResult> {
    try {
      return await runPass()
    } catch (err) {
      return finishFailure(
        {
          reason: 'invalid-response',
          message: `Wave sync failed: ${errorMessage(err)}`,
          transient: false,
        },
        [],
      )
    }
  }

  function sync(nextState?: WaveLocalState): Promise<WaveSyncResult> {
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

  function getStatus(): WaveSyncStatus {
    return status
  }

  function subscribe(listener: (status: WaveSyncStatus) => void): () => void {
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
