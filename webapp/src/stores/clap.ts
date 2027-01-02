/**
 * Client-side CLAP audio embedding store & gentle background indexer.
 *
 * The model weights (~163 MB q8) and @huggingface/transformers runtime are
 * NEVER bundled into dist/ (to respect card bundle size limits). They are
 * loaded on demand only when the user manually starts indexing from #/clap.
 *
 * Embeddings (512-d L2-normalized Float32Array, 2 KB/track) are kept **per
 * uniform profile** (`model + dtype + windows`) so different variants live
 * side-by-side without ever mixing vectors from different settings. The local
 * IndexedDB record `clap-index-v3` holds pending writes, the last confirmed
 * player snapshot/ETag and the selected profile; when the page is served by
 * Host it is synced through `stores/clapSync.ts` with the shared map at
 * `.fiio-disc-host/clap-index.json` via `/api/clap/index`. Without Host the
 * same store works locally. The active profile is used by My Wave and k-means
 * playlists.
 */
import { computed, reactive, shallowRef, watch } from 'vue'
import { cardTransport } from '../gateway/address'
import { t } from '../i18n'
import { ClapAudioReader, ClapConnectionError } from './clapAudio'
import {
  AdaptiveConcurrencyController,
  CLAP_DIM,
  CLAP_MAX_AUTO_CONCURRENCY,
  CLAP_MIN_WAVE_TRACKS,
  CLAP_MODEL_ID,
  CLAP_SAMPLE_RATE,
  CLAP_WINDOW_COUNTS,
  CLAP_WINDOW_SEC,
  DEFAULT_CLAP_PROFILE,
  clapProfileKey,
  clapProfileLabel,
  clusterEmbeddings,
  dot,
  l2Normalize,
  meanCentroid,
  parseClapProfileKey,
  planClapWindows,
  type ClapCluster,
  type ClapDtype,
  type ClapProfile,
  type ClapWindowCount,
} from '../domain/clap'
import type { LibraryTrack } from '../domain/track'
import {
  applyClapLocalEntry,
  applyClapLocalImport,
  clapLocalGeneration,
  clearClapLocalProfile,
  selectClapLocalProfile,
  setClapLocalFailed,
  type ClapLocalState,
} from './clapMerge'
import { CLAP_DEFAULT_GENERATION, isValidClapProfile, parseClapUserFile, serializeClapUserFileV2 } from './clapStorage'
import { createClapSync, type ClapSyncStatus } from './clapSync'
import { dislikedSet } from './hostState'
import { tracks } from './library'
import { configureWaveIndexingYield, notifyWaveLibraryChanged, restoreWaveIndexing } from './waveIndexing'

export type { ClapDtype, ClapProfile, ClapWindowCount }
export type ClapStatus = 'idle' | 'loading-model' | 'indexing' | 'paused' | 'done' | 'error'
export type ClapBackend = 'webgpu' | 'wasm'

export interface StoredClapEntry {
  /** File signature so modified/replaced files are re-indexed automatically. */
  sig: string
  /** L2-normalized 512-d audio embedding. */
  vector: Float32Array
  /** Timestamp when computed. */
  at: number
}

interface ProfileBucket {
  profile: ClapProfile
  generation: string
  entries: Map<string, StoredClapEntry>
  failed: Set<string>
  updatedAt: number
}

const AUTO_INDEX_KEY = 'fiio-disc-host.clap-auto-index-new.v1'
const DEFAULT_TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2'

function readAutoIndexPref(): boolean {
  try {
    return localStorage.getItem(AUTO_INDEX_KEY) === '1'
  } catch {
    return false
  }
}

export function isClapAutoIndexEnabled(): boolean {
  return clapState.autoIndexNew
}

interface TransformersModule {
  AutoProcessor: {
    from_pretrained: (id: string, opts?: Record<string, unknown>) => Promise<ClapProcessor>
  }
  ClapAudioModelWithProjection: {
    from_pretrained: (id: string, opts?: Record<string, unknown>) => Promise<ClapAudioModel>
  }
  env?: {
    allowLocalModels?: boolean
    useBrowserCache?: boolean
  }
}

interface ClapProcessor {
  (input: Float32Array, opts?: Record<string, unknown>): Promise<Record<string, unknown>>
}

interface ClapAudioModel {
  (inputs: Record<string, unknown>): Promise<{
    audio_embeds?: { data: Float32Array | number[] }
    pooler_output?: { data: Float32Array | number[] }
  }>
}

/** Reactive map of profileKey -> isolated bucket of embeddings. */
const buckets = shallowRef<Map<string, ProfileBucket>>(new Map())
let hydration: Promise<void> | undefined
let localRestore: Promise<boolean> | undefined
/** Debounce for local IndexedDB writes; the max wait bounds continuous indexing. */
const LOCAL_PERSIST_DELAY_MS = 1500
const LOCAL_PERSIST_MAX_WAIT_MS = 6000
/** During an indexing run, coalesce network sends to at most once per minute. */
const RUN_NETWORK_SYNC_INTERVAL_MS = 60_000
/** Automatic revalidation (visibility/online/probe) coalesces into at most one read per window. */
const AUTO_SYNC_COOLDOWN_MS = 10_000
/** Local auto-indexing may start without waiting for the card map longer than this. */
const FIRST_CARD_READ_TIMEOUT_MS = 5_000
/** Bounded retries after transient sync failures: USB can restore the network without an `online` event. */
const PENDING_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000]
const sync = createClapSync({
  currentSignatures: () => {
    const map = new Map<string, string>()
    for (const track of playableMusicTracks.value) {
      if (track.path) map.set(track.path, trackSignature(track))
    }
    return map
  },
})
export const clapSyncStatus = shallowRef<ClapSyncStatus>(sync.getStatus())
sync.subscribe((status) => {
  clapSyncStatus.value = status
  handleSyncStatus(status)
})

export type ClapConcurrencyMode = 0 | 1 | 2 | 3 | 4 | 6

interface ClapState {
  status: ClapStatus
  backend: ClapBackend | null
  dtype: ClapDtype
  modelId: string
  pacingMs: number
  windowsPerTrack: ClapWindowCount
  /** 0 = automatic adaptive hill-climbing; 1..6 = fixed parallel workers. */
  concurrencyMode: ClapConcurrencyMode
  activeConcurrency: number
  concurrencyLocked: boolean
  inFlightCount: number
  modelProgress: number
  modelStatusText: string
  currentPath: string
  currentTitle: string
  lastError: string
  sessionProcessed: number
  avgSecondsPerTrack: number
  /** Per-client setting: automatically index newly appearing unindexed tracks. */
  autoIndexNew: boolean
}

export const clapState = reactive<ClapState>({
  status: 'idle',
  backend: null,
  dtype: DEFAULT_CLAP_PROFILE.dtype,
  modelId: CLAP_MODEL_ID,
  /** Delay between tracks so the FiiO Disc Wi-Fi & UI stay responsive. */
  pacingMs: 800,
  /** Number of 10s windows per track (1 = fast middle, 3 = start/middle/end like musik). */
  windowsPerTrack: DEFAULT_CLAP_PROFILE.windows,
  concurrencyMode: 0,
  activeConcurrency: 1,
  concurrencyLocked: false,
  inFlightCount: 0,
  modelProgress: 0,
  modelStatusText: '',
  currentPath: '',
  currentTitle: '',
  lastError: '',
  sessionProcessed: 0,
  avgSecondsPerTrack: 0,
  autoIndexNew: readAutoIndexPref(),
})

let processorRef: ClapProcessor | null = null
let modelRef: ClapAudioModel | null = null
let loadedKey = ''
let stopRequested = false
let audioReader: ClapAudioReader | null = null
const paused = () => stopRequested
let loopRunning = false
let autoIndexTimer: ReturnType<typeof setTimeout> | null = null
let autoIndexWatcherReady = false
let inferQueue: Promise<void> = Promise.resolve()
let localPersistTimer: ReturnType<typeof setTimeout> | null = null
let localPersistDeadline = 0
let localPersistChain: Promise<boolean> = Promise.resolve(true)
let networkSyncTimer: ReturnType<typeof setTimeout> | null = null
let networkDirty = false
let syncInFlight: Promise<void> | null = null
let localStateRevision = 0
let autoSyncInFlight: Promise<void> | null = null
let lastAutoSyncAt = 0
let firstCardReadSettled = false
let firstCardReadTimer: ReturnType<typeof setTimeout> | null = null
let firstCardReadGate: Promise<void> | null = null
let resolveFirstCardReadGate: (() => void) | null = null
let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null
let pendingRetryAttempt = 0
interface ActiveRun {
  id: number
  profileKey: string
  generation: string
}
let activeRun: ActiveRun | null = null
let runSeq = 0

function isCurrentRun(runId: number): boolean {
  return activeRun !== null && activeRun.id === runId
}

function clapBusyNow(): boolean {
  return clapState.status === 'loading-model' || clapState.status === 'indexing'
}

function missingIndexingWanted(): boolean {
  return clapState.autoIndexNew && !stopRequested && !loopRunning
}

function hasHostTransport(): boolean {
  return cardTransport() !== null
}

function autoIndexAllowed(): boolean {
  return !hasHostTransport() || firstCardReadSettled
}

function scheduleAutoIndexCheck(delayMs = 2000): void {
  if (autoIndexTimer) {
    clearTimeout(autoIndexTimer)
    autoIndexTimer = null
  }
  if (!autoIndexAllowed() || !clapState.autoIndexNew || loopRunning || stopRequested || clapState.status === 'paused')
    return
  autoIndexTimer = setTimeout(() => {
    autoIndexTimer = null
    if (!autoIndexAllowed() || !clapState.autoIndexNew || loopRunning || stopRequested || clapState.status === 'paused')
      return
    if (clapStats.value.remaining > 0) {
      void startClapIndexing('missing')
    }
  }, delayMs)
}

function ensureAutoIndexWatcher(): void {
  if (autoIndexWatcherReady) return
  autoIndexWatcherReady = true
  watch(
    () => [playableMusicTracks.value.length, clapStats.value.remaining, clapState.autoIndexNew] as const,
    ([total, remaining, enabled]) => {
      if (enabled && total > 0 && remaining > 0) {
        scheduleAutoIndexCheck(1500)
      }
      if (total > 0) notifyWaveLibraryChanged()
    },
    { immediate: true },
  )
}

function armAutoIndex(): void {
  if (!clapState.autoIndexNew || !autoIndexAllowed()) return
  ensureAutoIndexWatcher()
  scheduleAutoIndexCheck(500)
}

function markFirstCardReadSettled(): void {
  if (firstCardReadSettled) return
  firstCardReadSettled = true
  if (firstCardReadTimer) {
    clearTimeout(firstCardReadTimer)
    firstCardReadTimer = null
  }
  const resolve = resolveFirstCardReadGate
  resolveFirstCardReadGate = null
  firstCardReadGate = null
  resolve?.()
  armAutoIndex()
}

function beginFirstCardReadBound(): void {
  if (firstCardReadSettled || firstCardReadTimer || !hasHostTransport()) return
  firstCardReadTimer = setTimeout(() => {
    firstCardReadTimer = null
    markFirstCardReadSettled()
  }, FIRST_CARD_READ_TIMEOUT_MS)
}

function waitForFirstCardRead(): Promise<void> {
  if (firstCardReadSettled || !hasHostTransport()) return Promise.resolve()
  if (!firstCardReadGate) {
    firstCardReadGate = new Promise<void>((resolve) => {
      resolveFirstCardReadGate = resolve
    })
  }
  return firstCardReadGate
}

function handleSyncStatus(status: ClapSyncStatus): void {
  if (status.phase === 'synced') {
    resetPendingRetry()
    return
  }
  if (status.phase === 'error' && status.retryable && hasHostTransport()) {
    schedulePendingRetry()
  }
}

function resetPendingRetry(): void {
  if (pendingRetryTimer) {
    clearTimeout(pendingRetryTimer)
    pendingRetryTimer = null
  }
  pendingRetryAttempt = 0
}

function schedulePendingRetry(): void {
  if (pendingRetryTimer || !hasHostTransport()) return
  if (pendingRetryAttempt >= PENDING_RETRY_DELAYS_MS.length) return
  const delay = PENDING_RETRY_DELAYS_MS[pendingRetryAttempt] ?? 0
  pendingRetryAttempt++
  pendingRetryTimer = setTimeout(() => {
    pendingRetryTimer = null
    if (!hasHostTransport()) return
    void startAutoSync(true, false)
  }, delay)
}

export function setClapAutoIndexNew(enabled: boolean): void {
  clapState.autoIndexNew = enabled
  try {
    localStorage.setItem(AUTO_INDEX_KEY, enabled ? '1' : '0')
  } catch {
    // Ignore storage errors.
  }
  if (enabled) {
    stopRequested = false
    void hydrateClapIndex()
    if (hasHostTransport()) void restoreClapIndex()
    armAutoIndex()
  } else if (autoIndexTimer) {
    clearTimeout(autoIndexTimer)
    autoIndexTimer = null
  }
}

/** Serialize only the ONNX forward pass so WebGPU/WASM never collide while fetch/decode run in parallel. */
function withInferLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = inferQueue.then(fn, fn)
  inferQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

function trackSignature(track: LibraryTrack): string {
  return `${track.durationMs ?? 0}:${track.addedAt ?? 0}`
}

function parseWindowCount(val: unknown): ClapWindowCount | null {
  return typeof val === 'number' && CLAP_WINDOW_COUNTS.includes(val as ClapWindowCount)
    ? (val as ClapWindowCount)
    : null
}

export const activeProfile = computed<ClapProfile>(() => ({
  model: clapState.modelId,
  dtype: clapState.dtype,
  windows: clapState.windowsPerTrack,
}))

export const activeProfileKey = computed<string>(() => clapProfileKey(activeProfile.value))
export const activeProfileLabel = computed<string>(() => clapProfileLabel(activeProfile.value))

const activeBucket = computed<ProfileBucket | null>(() => buckets.value.get(activeProfileKey.value) ?? null)

const emptyEntries = new Map<string, StoredClapEntry>()
const emptyFailed = new Set<string>()

const activeEntries = computed<Map<string, StoredClapEntry>>(() => activeBucket.value?.entries ?? emptyEntries)
const activeFailed = computed<Set<string>>(() => activeBucket.value?.failed ?? emptyFailed)

export const playableMusicTracks = computed<LibraryTrack[]>(() =>
  tracks.value.filter((t) => Boolean(t.path) && !dislikedSet.value.has(t.path ?? '')),
)

export const clapStats = computed(() => {
  const all = playableMusicTracks.value
  const map = activeEntries.value
  const failed = activeFailed.value
  let indexed = 0
  let failedCount = 0
  for (const t of all) {
    const p = t.path
    if (!p) continue
    if (map.has(p)) indexed++
    else if (failed.has(p)) failedCount++
  }
  const total = all.length
  const remaining = Math.max(0, total - indexed - failedCount)
  const percent = total > 0 ? Math.min(100, Math.round((indexed / total) * 100)) : 0
  return {
    total,
    indexed,
    totalStored: map.size,
    failed: failedCount,
    remaining,
    percent,
    waveReady: indexed >= CLAP_MIN_WAVE_TRACKS,
    minForWave: CLAP_MIN_WAVE_TRACKS,
  }
})

export interface StoredProfileSummary {
  key: string
  profile: ClapProfile
  label: string
  indexed: number
  failed: number
  totalStored: number
  waveReady: boolean
  isActive: boolean
  updatedAt: number
}

/** Summary of all saved index profiles, newest first. */
export const storedProfiles = computed<StoredProfileSummary[]>(() => {
  const all = playableMusicTracks.value
  const currentKey = activeProfileKey.value
  const list: StoredProfileSummary[] = []
  for (const [key, bucket] of buckets.value) {
    if (!bucket.entries.size && !bucket.failed.size) continue
    let indexed = 0
    let failed = 0
    for (const t of all) {
      const p = t.path
      if (!p) continue
      if (bucket.entries.has(p)) indexed++
      else if (bucket.failed.has(p)) failed++
    }
    list.push({
      key,
      profile: bucket.profile,
      label: clapProfileLabel(bucket.profile),
      indexed,
      failed,
      totalStored: bucket.entries.size,
      waveReady: indexed >= CLAP_MIN_WAVE_TRACKS,
      isActive: key === currentKey,
      updatedAt: bucket.updatedAt,
    })
  }
  list.sort((a, b) => b.updatedAt - a.updatedAt)
  return list
})

export const isClapBusy = computed(() => clapState.status === 'loading-model' || clapState.status === 'indexing')

function buildBuckets(state: ClapLocalState): Map<string, ProfileBucket> {
  const out = new Map<string, ProfileBucket>()
  const keys = new Set<string>([...state.card.snapshot.profiles.keys(), ...state.profiles.keys()])
  for (const key of keys) {
    const card = state.card.snapshot.profiles.get(key)
    const local = state.profiles.get(key)
    const baseGeneration = card?.generation ?? CLAP_DEFAULT_GENERATION
    const cleared = Boolean(local && local.generation !== baseGeneration)
    const profile = card?.profile ?? local?.profile
    if (!profile) continue
    const entries = new Map<string, StoredClapEntry>()
    if (card && !cleared) {
      for (const [path, entry] of card.entries) entries.set(path, entry)
    }
    if (local) {
      for (const [path, entry] of local.pending) entries.set(path, entry)
    }
    const failed = new Set<string>(local?.failed ?? [])
    if (!entries.size && !failed.size) continue
    const generation =
      cleared && local ? local.generation : (card?.generation ?? local?.generation ?? CLAP_DEFAULT_GENERATION)
    out.set(key, {
      profile: { ...profile },
      generation,
      entries,
      failed,
      updatedAt: Math.max(card?.updatedAt ?? 0, local?.updatedAt ?? 0),
    })
  }
  return out
}

function adoptActiveProfileFromState(state: ClapLocalState): void {
  const profile = parseClapProfileKey(state.activeProfileKey)
  if (!profile) return
  if (clapState.modelId !== profile.model) clapState.modelId = profile.model
  if (clapState.dtype !== profile.dtype) clapState.dtype = profile.dtype
  if (clapState.windowsPerTrack !== profile.windows) clapState.windowsPerTrack = profile.windows
}

function applyLocalState(state: ClapLocalState, adoptActive = false): void {
  buckets.value = buildBuckets(state)
  if (adoptActive) adoptActiveProfileFromState(state)
  if (activeRun && clapLocalGeneration(state, activeRun.profileKey) !== activeRun.generation) {
    // The profile was cleared (locally or from the player): stop the stale run.
    stopRequested = true
    audioReader?.cancel()
  }
}

function commitState(state: ClapLocalState, adoptActive = false): void {
  localStateRevision++
  sync.setState(state)
  applyLocalState(state, adoptActive)
}

async function restoreLocalState(): Promise<boolean> {
  try {
    const result = await sync.load()
    if (!result.ok || !result.state) return false
    applyLocalState(result.state, true)
    return true
  } catch {
    return false
  }
}

function ensureLocalRestored(): Promise<boolean> {
  if (!localRestore) {
    localRestore = restoreLocalState().then((ok) => {
      if (!ok) localRestore = undefined
      return ok
    })
  }
  return localRestore
}

/** Restore the local CLAP copy once (retried after a failure); syncing stays repeatable. */
export function hydrateClapIndex(): Promise<void> {
  if (!hydration) {
    const attempt: Promise<void> = ensureLocalRestored().then((ok) => {
      if (!ok) {
        if (hydration === attempt) hydration = undefined
        return
      }
      if (!hasHostTransport()) {
        // Outside Host there is no card map to wait for: keep the local scenario.
        markFirstCardReadSettled()
      } else if (clapState.autoIndexNew) {
        // Auto-indexing must not choose `missing` before the first card read attempt.
        void restoreClapIndex()
      }
    })
    hydration = attempt
  }
  return hydration
}

async function requireLocalState(): Promise<ClapLocalState> {
  await hydrateClapIndex()
  const ok = await ensureLocalRestored()
  const state = ok ? sync.getState() : null
  if (!state) throw new Error('CLAP local storage is unavailable')
  return state
}

function flushLocalPersist(): Promise<boolean> {
  if (localPersistTimer) {
    clearTimeout(localPersistTimer)
    localPersistTimer = null
  }
  localPersistDeadline = 0
  localPersistChain = localPersistChain.then(
    () => sync.persist(),
    () => sync.persist(),
  )
  return localPersistChain
}

function scheduleLocalPersist(immediate = false): Promise<boolean> | undefined {
  if (immediate) return flushLocalPersist()
  const now = Date.now()
  if (!localPersistTimer) localPersistDeadline = now + LOCAL_PERSIST_MAX_WAIT_MS
  if (localPersistTimer) clearTimeout(localPersistTimer)
  const delay = Math.max(0, Math.min(LOCAL_PERSIST_DELAY_MS, localPersistDeadline - now))
  localPersistTimer = setTimeout(() => {
    localPersistTimer = null
    localPersistDeadline = 0
    void flushLocalPersist()
  }, delay)
}

function clearNetworkSyncTimer(): void {
  if (!networkSyncTimer) return
  clearTimeout(networkSyncTimer)
  networkSyncTimer = null
}

function applySyncState(state: ClapLocalState | null): void {
  if (!state) return
  applyLocalState(state, true)
}

function requestSync(): Promise<void> {
  if (syncInFlight) return syncInFlight
  beginFirstCardReadBound()
  const run = (async () => {
    for (;;) {
      const revisionAtStart = localStateRevision
      try {
        const result = await sync.sync()
        // Always read the latest shared state: a local commit may have landed
        // while the pass was finishing, so `result.state` can be stale.
        applySyncState(sync.getState() ?? result.state)
      } catch {
        // Network/storage errors stay in sync status; indexing is never failed by them.
        applySyncState(sync.getState())
      }
      // Repeat only when a local write landed during the pass; concurrent
      // callers share this run instead of scheduling another request.
      if (localStateRevision === revisionAtStart) break
    }
  })().finally(() => {
    if (syncInFlight === run) syncInFlight = null
    markFirstCardReadSettled()
  })
  syncInFlight = run
  return run
}

/** Repeatable synchronization with the player's CLAP index; never rejects. */
export async function syncClapIndex(): Promise<void> {
  resetPendingRetry()
  await ensureLocalRestored()
  await requestSync()
}

function startAutoSync(force: boolean, resetRetries = true): Promise<void> {
  if (!hasHostTransport()) return hydrateClapIndex()
  if (autoSyncInFlight) return autoSyncInFlight
  const canRetry = clapSyncStatus.value.phase === 'error' && clapSyncStatus.value.retryable
  const now = Date.now()
  if (!force && !canRetry && now - lastAutoSyncAt < AUTO_SYNC_COOLDOWN_MS) {
    return hydrateClapIndex()
  }
  lastAutoSyncAt = now
  if (resetRetries) resetPendingRetry()
  const run = (async () => {
    await hydrateClapIndex()
    if (!hasHostTransport()) {
      markFirstCardReadSettled()
      return
    }
    await requestSync()
  })().finally(() => {
    if (autoSyncInFlight === run) autoSyncInFlight = null
  })
  autoSyncInFlight = run
  return run
}

/**
 * Non-blocking revalidation used by the app shell: reads the card map once in
 * a while when Host is available and keeps the local-only scenario elsewhere.
 */
export function restoreClapIndex(options: { force?: boolean } = {}): Promise<void> {
  // The library load/restore points wake the separate Wave background indexer too.
  void restoreWaveIndexing()
  if (!hasHostTransport()) return hydrateClapIndex()
  return startAutoSync(options.force === true)
}

/**
 * Ensure ready vectors are available for early consumers (Wave, generated
 * mixes) without waiting for the model or full network retries.
 */
export async function ensureClapIndexLoaded(): Promise<void> {
  void restoreWaveIndexing()
  await hydrateClapIndex()
  if (!hasHostTransport() || firstCardReadSettled) return
  void restoreClapIndex()
  await waitForFirstCardRead()
}

function flushLocalAndSync(): void {
  clearNetworkSyncTimer()
  networkDirty = false
  void flushLocalPersist().then(() => requestSync())
}

function scheduleRunNetworkSync(): void {
  if (networkSyncTimer) return
  networkSyncTimer = setTimeout(() => {
    networkSyncTimer = null
    if (!networkDirty) return
    networkDirty = false
    void requestSync()
  }, RUN_NETWORK_SYNC_INTERVAL_MS)
}

/** Switch the active CLAP profile and remember it as the last selected. */
export async function selectClapProfile(
  next: Partial<Pick<ClapProfile, 'model' | 'dtype' | 'windows'>>,
): Promise<void> {
  if (isClapBusy.value) return
  const state = await requireLocalState()
  if (clapBusyNow()) return
  const current = activeProfile.value
  const candidate: ClapProfile = {
    model: typeof next.model === 'string' && next.model === CLAP_MODEL_ID ? next.model : current.model,
    dtype: next.dtype === 'q8' || next.dtype === 'fp32' ? next.dtype : current.dtype,
    windows: parseWindowCount(next.windows) ?? current.windows,
  }
  if (!isValidClapProfile(candidate)) return
  commitState(selectClapLocalProfile(state, clapProfileKey(candidate)), true)
  clapState.sessionProcessed = 0
  clapState.avgSecondsPerTrack = 0
  clapState.lastError = ''
  if (clapState.status === 'done' || clapState.status === 'paused' || clapState.status === 'error') {
    clapState.status = 'idle'
  }
  await scheduleLocalPersist(true)
  flushSyncNow()
}

function flushSyncNow(): void {
  clearNetworkSyncTimer()
  networkDirty = false
  void requestSync()
}

export function getClapVector(path: string | null | undefined): Float32Array | null {
  if (!path) return null
  return activeEntries.value.get(path)?.vector ?? null
}

export function hasClapEmbedding(path: string | null | undefined): boolean {
  if (!path) return false
  return activeEntries.value.has(path)
}

/** Check if the browser supports WebGPU adapter acquisition. */
async function detectBackend(): Promise<ClapBackend> {
  try {
    const nav = navigator as unknown as { gpu?: { requestAdapter: () => Promise<unknown> } }
    if (nav.gpu) {
      const adapter = await nav.gpu.requestAdapter()
      if (adapter) return 'webgpu'
    }
  } catch {
    // Fall back to WASM.
  }
  return 'wasm'
}

async function ensureModelLoaded(profile: ClapProfile): Promise<void> {
  const backend = await detectBackend()
  clapState.backend = backend
  const key = `${profile.model}:${profile.dtype}:${backend}`
  if (processorRef && modelRef && loadedKey === key) return

  clapState.status = 'loading-model'
  clapState.lastError = ''
  clapState.modelProgress = 0
  clapState.modelStatusText = 'Loading runtime…'

  const mod = (await import(/* @vite-ignore */ DEFAULT_TRANSFORMERS_CDN)) as TransformersModule
  if (mod.env) {
    mod.env.allowLocalModels = false
    mod.env.useBrowserCache = true
  }

  const progressMap = new Map<string, { loaded: number; total: number }>()
  const progress_callback = (info: {
    status?: string
    file?: string
    loaded?: number
    total?: number
    progress?: number
  }) => {
    if (info.status === 'progress' && info.file && typeof info.total === 'number' && info.total > 0) {
      progressMap.set(info.file, { loaded: info.loaded ?? 0, total: info.total })
      let loadedSum = 0
      let totalSum = 0
      for (const p of progressMap.values()) {
        loadedSum += p.loaded
        totalSum += p.total
      }
      clapState.modelProgress = totalSum > 0 ? Math.min(99, Math.round((loadedSum / totalSum) * 100)) : 0
      clapState.modelStatusText = `${info.file.split('/').pop() ?? 'model'} (${Math.round((info.loaded ?? 0) / 1048576)}/${Math.round(info.total / 1048576)} MB)`
    } else if (info.status === 'ready' || info.status === 'done') {
      clapState.modelProgress = 100
      clapState.modelStatusText = 'Model ready'
    } else if (info.status) {
      clapState.modelStatusText = info.status
    }
  }

  const processor = await mod.AutoProcessor.from_pretrained(profile.model, { progress_callback })
  const model = await mod.ClapAudioModelWithProjection.from_pretrained(profile.model, {
    dtype: profile.dtype,
    device: backend,
    progress_callback,
  })

  processorRef = processor
  modelRef = model
  loadedKey = key
  clapState.modelProgress = 100
  clapState.modelStatusText = 'Model ready'
}

/**
 * Decode audio bytes in the browser, mix to mono, resample to 48 kHz, and
 * return fixed 10-second windows ready for CLAP's audio processor.
 */
async function decodeTrackWindows(path: string, maxWindows: ClapWindowCount): Promise<Float32Array[]> {
  if (!audioReader || paused()) throw Error('Paused')
  const buffer = await audioReader.read(path)
  if (paused()) throw Error('Paused')

  const audio = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }
  const AudioCtx = audio.AudioContext ?? audio.webkitAudioContext
  if (!AudioCtx) throw new Error('Web Audio unavailable')
  const ctx = new AudioCtx()
  let decoded: AudioBuffer
  try {
    decoded = await ctx.decodeAudioData(buffer)
  } finally {
    void ctx.close().catch(() => undefined)
  }

  const durationSec = decoded.duration
  const windows = planClapWindows(durationSec, CLAP_WINDOW_SEC, maxWindows)
  if (!windows.length) throw new Error('Track has zero duration')

  const channels = decoded.numberOfChannels
  const srcRate = decoded.sampleRate
  const channelData: Float32Array[] = []
  for (let ch = 0; ch < channels; ch++) channelData.push(decoded.getChannelData(ch))

  const chunks: Float32Array[] = []
  for (const win of windows) {
    const startSample = Math.max(0, Math.floor(win.offsetSec * srcRate))
    const sampleCount = Math.min(decoded.length - startSample, Math.max(1, Math.floor(win.durationSec * srcRate)))
    if (sampleCount <= 0) continue

    const mono = new Float32Array(sampleCount)
    for (const data of channelData) {
      for (let i = 0; i < sampleCount; i++) {
        mono[i] = (mono[i] ?? 0) + (data[startSample + i] ?? 0)
      }
    }
    if (channels > 1) {
      const inv = 1 / channels
      for (let i = 0; i < sampleCount; i++) mono[i] = (mono[i] ?? 0) * inv
    }

    if (srcRate === CLAP_SAMPLE_RATE) {
      chunks.push(mono)
    } else {
      const targetLen = Math.max(1, Math.round((sampleCount * CLAP_SAMPLE_RATE) / srcRate))
      const offline = new OfflineAudioContext(1, targetLen, CLAP_SAMPLE_RATE)
      const tempBuf = offline.createBuffer(1, sampleCount, srcRate)
      tempBuf.copyToChannel(mono, 0)
      const src = offline.createBufferSource()
      src.buffer = tempBuf
      src.connect(offline.destination)
      src.start(0)
      const rendered = await offline.startRendering()
      chunks.push(rendered.getChannelData(0).slice())
    }
  }

  if (!chunks.length) throw new Error('No audio windows decoded')
  return chunks
}

async function computeTrackEmbedding(path: string, profile: ClapProfile): Promise<Float32Array> {
  if (!processorRef || !modelRef) throw new Error('CLAP model is not loaded')
  // Fetch, decode, and resample run in parallel across tracks.
  const windows = await decodeTrackWindows(path, profile.windows)

  // Keep both feature extraction (processorRef) and inference (modelRef) for
  // all windows of a track serialized behind one lock so ONNX Runtime Web
  // never throws "Session already started".
  return withInferLock(async () => {
    const runOnce = async (): Promise<Float32Array> => {
      if (!processorRef || !modelRef) await ensureModelLoaded(profile)
      if (!processorRef || !modelRef) throw new Error('CLAP model is not loaded')
      const windowVecs: Float32Array[] = []
      for (const pcm of windows) {
        if (paused()) throw new Error('Paused')
        const inputs = await processorRef(pcm)
        const output = await modelRef(inputs)
        const raw = output.audio_embeds?.data ?? output.pooler_output?.data
        if (!raw || raw.length < 32) {
          throw new Error(`Unexpected CLAP output size: ${raw?.length ?? 0}`)
        }
        windowVecs.push(l2Normalize(raw))
      }
      const mean = meanCentroid(windowVecs)
      if (!mean || mean.length < 32) throw new Error('Failed to average CLAP window vectors')
      return mean
    }

    try {
      return await runOnce()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!paused() && /session already started/i.test(msg)) {
        // Recover from a stuck ONNX Runtime Web session once before failing.
        processorRef = null
        modelRef = null
        loadedKey = ''
        await sleep(300)
        return await runOnce()
      }
      throw err
    }
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Manually load the model and start gentle background indexing for the active profile. */
export async function startClapIndexing(mode: 'missing' | 'continue' | 'refresh' = 'continue'): Promise<void> {
  await hydrateClapIndex()
  if (loopRunning) return
  if (mode === 'missing') {
    if (!clapState.autoIndexNew || stopRequested) return
    if (hasHostTransport() && !firstCardReadSettled) {
      // Let the first time-bounded card read finish so ready tracks are skipped.
      void restoreClapIndex()
      await waitForFirstCardRead()
      if (!missingIndexingWanted()) return
    }
    if (clapStats.value.remaining === 0) return
  }
  const restored = await ensureLocalRestored()
  const baseState = restored ? sync.getState() : null
  if (!baseState) {
    clapState.status = 'error'
    clapState.lastError = 'CLAP local storage is unavailable'
    return
  }
  stopRequested = false
  loopRunning = true
  audioReader = new ClapAudioReader()
  clapState.lastError = ''

  // Lock the profile for the entire indexing run so all written vectors match.
  const runProfile: ClapProfile = { ...activeProfile.value }
  const runKey = clapProfileKey(runProfile)
  if (baseState.activeProfileKey !== runKey && isValidClapProfile(runProfile)) {
    commitState(selectClapLocalProfile(baseState, runKey), true)
  }
  if (mode === 'continue') {
    // Continue/Retry retries previously failed tracks; only missing entries are picked.
    const before = sync.getState() ?? baseState
    const failed = before.profiles.get(runKey)?.failed
    if (failed?.size) {
      const generation = clapLocalGeneration(before, runKey)
      const now = Date.now()
      let nextState = before
      for (const path of failed) {
        nextState = setClapLocalFailed(nextState, { profileKey: runKey, path, failed: false, generation, now })
      }
      if (nextState !== before) commitState(nextState)
    }
  }
  const stateForRun = sync.getState() ?? baseState
  const runGeneration = clapLocalGeneration(stateForRun, runKey)
  const runId = ++runSeq
  activeRun = { id: runId, profileKey: runKey, generation: runGeneration }
  const runGenerationCurrent = (): boolean => {
    const state = sync.getState()
    return Boolean(state && clapLocalGeneration(state, runKey) === runGeneration)
  }
  const runActive = (): boolean => !paused() && isCurrentRun(runId) && runGenerationCurrent()

  try {
    await ensureModelLoaded(runProfile)
    if (!runActive()) {
      if (paused() && isCurrentRun(runId)) clapState.status = 'paused'
      return
    }

    clapState.status = 'indexing'
    const runStartMs = performance.now()
    const runProcessedStart = clapState.sessionProcessed
    const isAuto = clapState.concurrencyMode === 0
    const tuner = new AdaptiveConcurrencyController(
      isAuto ? CLAP_MAX_AUTO_CONCURRENCY : clapState.concurrencyMode,
      runStartMs,
    )
    if (!isAuto) {
      tuner.current = clapState.concurrencyMode
      tuner.best = clapState.concurrencyMode
      tuner.locked = true
    }
    clapState.activeConcurrency = tuner.current
    clapState.concurrencyLocked = tuner.locked

    const inFlightPaths = new Set<string>()
    const inFlightTasks = new Set<Promise<void>>()

    const syncConcurrencyDisplay = () => {
      const mode = clapState.concurrencyMode
      if (mode === 0) {
        clapState.activeConcurrency = tuner.current
        clapState.concurrencyLocked = tuner.locked
      } else {
        clapState.activeConcurrency = mode
        clapState.concurrencyLocked = true
      }
      clapState.inFlightCount = inFlightPaths.size
    }

    const pickNextTrack = (): LibraryTrack | undefined => {
      const bucket = buckets.value.get(runKey)
      return playableMusicTracks.value.find((t) => {
        const p = t.path
        if (!p || inFlightPaths.has(p)) return false
        const existing = bucket?.entries.get(p)
        if (existing && (mode !== 'refresh' || existing.sig === trackSignature(t))) return false
        if (bucket?.failed.has(p)) return false
        return true
      })
    }

    const processOne = async (track: LibraryTrack): Promise<void> => {
      const path = track.path
      if (!path) return
      clapState.currentPath = path
      clapState.currentTitle = [track.artist, track.title].filter(Boolean).join(' — ') || track.title

      try {
        const vector = await computeTrackEmbedding(path, runProfile)
        if (!runActive()) return
        const stateNow = sync.getState()
        if (!stateNow || clapLocalGeneration(stateNow, runKey) !== runGeneration) {
          stopRequested = true
          audioReader?.cancel()
          return
        }
        const entry = { sig: trackSignature(track), vector, at: Date.now() }
        const nextState = applyClapLocalEntry(stateNow, {
          profileKey: runKey,
          path,
          entry,
          generation: runGeneration,
          now: entry.at,
        })
        if (nextState === stateNow) {
          stopRequested = true
          audioReader?.cancel()
          return
        }
        commitState(nextState)

        const now = performance.now()
        clapState.sessionProcessed++
        const doneThisRun = clapState.sessionProcessed - runProcessedStart
        if (doneThisRun > 0) {
          clapState.avgSecondsPerTrack = Number(((now - runStartMs) / doneThisRun / 1000).toFixed(1))
        }
        if (clapState.concurrencyMode === 0) {
          tuner.recordSuccess(now)
          syncConcurrencyDisplay()
        }
        void scheduleLocalPersist(false)
        networkDirty = true
        scheduleRunNetworkSync()
      } catch (err) {
        if (paused()) return
        if (!runGenerationCurrent()) return
        if (err instanceof ClapConnectionError) {
          clapState.lastError = t('clap_usb_paused')
          pauseClapIndexing()
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        clapState.lastError = `${track.title}: ${msg}`
        const stateNow = sync.getState()
        if (stateNow && clapLocalGeneration(stateNow, runKey) === runGeneration) {
          const nextState = setClapLocalFailed(stateNow, {
            profileKey: runKey,
            path,
            failed: true,
            generation: runGeneration,
            now: Date.now(),
          })
          if (nextState !== stateNow) commitState(nextState)
        }
        if (clapState.concurrencyMode === 0) {
          tuner.recordError(performance.now())
          syncConcurrencyDisplay()
        }
        void scheduleLocalPersist(false)
      } finally {
        inFlightPaths.delete(path)
        syncConcurrencyDisplay()
      }
    }

    while (runActive()) {
      const target = clapState.concurrencyMode === 0 ? tuner.current : clapState.concurrencyMode
      let launched = false
      while (runActive() && inFlightTasks.size < target) {
        const next = pickNextTrack()
        if (!next?.path) break
        const path = next.path
        inFlightPaths.add(path)
        syncConcurrencyDisplay()
        const task = processOne(next).finally(() => {
          inFlightTasks.delete(task)
        })
        inFlightTasks.add(task)
        launched = true
        if (clapState.pacingMs > 0 && inFlightTasks.size < target) {
          await sleep(Math.min(clapState.pacingMs, 250))
        }
      }

      if (inFlightTasks.size === 0) {
        if (!launched) {
          clapState.currentPath = ''
          clapState.currentTitle = ''
          if (isCurrentRun(runId)) clapState.status = 'done'
          break
        }
        continue
      }

      await Promise.race(inFlightTasks)
      if (runActive() && clapState.pacingMs > 0 && inFlightTasks.size === 0) {
        await sleep(clapState.pacingMs)
      }
    }

    if (inFlightTasks.size > 0) {
      await Promise.allSettled(inFlightTasks)
    }

    if (paused() && isCurrentRun(runId)) {
      clapState.status = 'paused'
    }
  } catch (err) {
    if (isCurrentRun(runId)) {
      clapState.status = 'error'
      clapState.lastError = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (isCurrentRun(runId)) activeRun = null
    loopRunning = false
    audioReader = null
    clapState.inFlightCount = 0
    clapState.currentPath = ''
    clapState.currentTitle = ''
    await scheduleLocalPersist(true)
    flushSyncNow()
  }
}

export function pauseClapIndexing(): void {
  stopRequested = true
  audioReader?.cancel()
  if (clapState.status === 'indexing' || clapState.status === 'loading-model') {
    clapState.status = 'paused'
  }
  if (!loopRunning && sync.getState()) flushLocalAndSync()
}

export async function retryFailedClapTracks(): Promise<void> {
  const state = await requireLocalState()
  const key = activeProfileKey.value
  const local = state.profiles.get(key)
  if (!local || !local.failed.size) return
  const generation = clapLocalGeneration(state, key)
  const now = Date.now()
  let next = state
  for (const path of local.failed) {
    next = setClapLocalFailed(next, { profileKey: key, path, failed: false, generation, now })
  }
  if (next !== state) commitState(next)
  await scheduleLocalPersist(true)
  await startClapIndexing('continue')
}

/** Clear only the currently selected profile index, leaving other profiles intact. */
export async function clearClapIndex(): Promise<void> {
  const state = await requireLocalState()
  stopRequested = true
  audioReader?.cancel()
  activeRun = null
  const key = activeProfileKey.value
  let base = state
  if (base.activeProfileKey !== key) base = selectClapLocalProfile(base, key)
  const next = clearClapLocalProfile(base, key)
  commitState(next)
  clapState.sessionProcessed = 0
  clapState.avgSecondsPerTrack = 0
  clapState.lastError = ''
  clapState.status = 'idle'
  await scheduleLocalPersist(true)
  flushSyncNow()
}

export interface WaveSessionFeedback {
  /** Paths listened long or finished in this wave session (path -> weight). */
  positive?: ReadonlyMap<string, number>
  /** Paths skipped early in this wave session (path -> weight 0..1). */
  negative?: ReadonlyMap<string, number>
}

/** Snapshot the taste profile once, outside the per-candidate scoring loop. */
export function createWaveScorer(likedPaths: ReadonlySet<string>, session?: WaveSessionFeedback) {
  const map = activeEntries.value
  const likedVecs: Float32Array[] = []
  for (const p of likedPaths) {
    const v = map.get(p)?.vector
    if (v) likedVecs.push(v)
  }
  const baseTaste = meanCentroid(likedVecs)
  let taste: Float32Array | null = baseTaste
  const hasPos = Boolean(session?.positive?.size)
  const hasNeg = Boolean(session?.negative?.size)
  if (hasPos || hasNeg) {
    const shift = new Float32Array(CLAP_DIM)
    if (baseTaste) {
      for (let i = 0; i < CLAP_DIM; i++) shift[i] = baseTaste[i] ?? 0
    }
    let touched = Boolean(baseTaste)
    if (session?.positive) {
      for (const [p, w] of session.positive) {
        const v = map.get(p)?.vector
        if (!v || w <= 0) continue
        const scale = Math.min(1.5, w) * 0.45
        for (let i = 0; i < CLAP_DIM; i++) shift[i] = (shift[i] ?? 0) + (v[i] ?? 0) * scale
        touched = true
      }
    }
    if (session?.negative) {
      for (const [p, w] of session.negative) {
        const v = map.get(p)?.vector
        if (!v || w <= 0) continue
        const scale = Math.min(1.5, w) * 0.4
        for (let i = 0; i < CLAP_DIM; i++) shift[i] = (shift[i] ?? 0) - (v[i] ?? 0) * scale
        touched = true
      }
    }
    if (touched) {
      let norm = 0
      for (let i = 0; i < CLAP_DIM; i++) {
        const x = shift[i] ?? 0
        norm += x * x
      }
      norm = Math.sqrt(norm)
      if (norm > 1e-6) {
        for (let i = 0; i < CLAP_DIM; i++) shift[i] = (shift[i] ?? 0) / norm
        taste = shift
      }
    }
  }

  const negVecs: { v: Float32Array; w: number }[] = []
  if (session?.negative) {
    for (const [p, w] of session.negative) {
      const v = map.get(p)?.vector
      if (v && w > 0) negVecs.push({ v, w: Math.min(1.5, w) })
    }
  }

  const scores = new Map<string, number>()
  return (candidatePath: string, seedPath: string | null): number | null => {
    const candidate = map.get(candidatePath)?.vector
    if (!candidate) return null
    const seed = seedPath ? map.get(seedPath)?.vector : undefined
    let penalty = 0
    if (negVecs.length) {
      for (const neg of negVecs) {
        const s = dot(candidate, neg.v)
        if (s > 0.55) penalty = Math.max(penalty, (s - 0.55) * neg.w * 0.85)
      }
    }
    if (!taste) return seed ? dot(candidate, seed) - penalty : negVecs.length ? -penalty : null
    let affinity = scores.get(candidatePath)
    if (affinity === undefined) {
      affinity = dot(candidate, taste)
      scores.set(candidatePath, affinity)
    }
    return (seed ? 0.65 * dot(candidate, seed) + 0.35 * affinity : affinity) - penalty
  }
}

/** Build sound-based playlists using cosine k-means (ported from musik) on the active profile. */
export function buildClapClusters(k: number): ClapCluster[] {
  const allowed = new Set(playableMusicTracks.value.flatMap((t) => (t.path ? [t.path] : [])))
  const entries: { path: string; vector: Float32Array }[] = []
  for (const [path, entry] of activeEntries.value) {
    if (allowed.has(path)) entries.push({ path, vector: entry.vector })
  }
  return clusterEmbeddings(entries, k)
}

/** Export the active profile's embeddings as a compact JSON file with locked profile metadata. */
export function exportClapIndexJson(): string {
  // Read the current local view only; exporting never triggers a write or sync.
  return serializeClapUserFileV2(activeProfile.value, activeEntries.value)
}

/**
 * Import a JSON index into its matching profile bucket (never mixing different
 * settings) and switch the active profile to it. Legacy v1 files map to q8 · 3×10s.
 */
export async function importClapIndexJson(text: string): Promise<number> {
  const state = await requireLocalState()
  const parsed = parseClapUserFile(text)
  if (!parsed.ok) throw new Error(parsed.error)
  const file = parsed.value
  const baseGeneration = clapLocalGeneration(state, file.profileKey)
  let next = applyClapLocalImport(
    state,
    { profileKey: file.profileKey, entries: file.entries },
    { generation: baseGeneration, now: Date.now() },
  )
  next = selectClapLocalProfile(next, file.profileKey)
  commitState(next, true)
  await scheduleLocalPersist(true)
  flushSyncNow()
  return file.entries.size
}

// Wave background indexing yields while CLAP is loading a model or indexing.
configureWaveIndexingYield({ clapBusy: () => clapBusyNow() || loopRunning })
