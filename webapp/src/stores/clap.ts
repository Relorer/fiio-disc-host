/**
 * Client-side CLAP audio embedding store & gentle background indexer.
 *
 * The model weights (~163 MB q8) and @huggingface/transformers runtime are
 * NEVER bundled into dist/ (to respect card bundle size limits). They are
 * loaded on demand only when the user manually starts indexing from #/clap.
 *
 * Embeddings (512-d L2-normalized Float32Array, 2 KB/track) are persisted in
 * IndexedDB **per uniform profile** (`model + dtype + windows`). Different
 * variants live side-by-side without ever mixing vectors from different
 * settings, and the last selected profile is restored on reload and used by
 * My Wave and k-means playlists.
 */
import { computed, reactive, ref, shallowRef, watch } from 'vue'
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
import { cacheGet, cacheSet } from '../lib/idb'
import { dislikedSet } from './hostState'
import { tracks } from './library'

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
  entries: Map<string, StoredClapEntry>
  failed: Set<string>
  updatedAt: number
}

interface SerializedProfileBucket {
  profile: ClapProfile
  entries: Record<string, StoredClapEntry>
  failed: string[]
  updatedAt: number
}

interface StoredClapBlobV2 {
  version: 2
  activeProfileKey: string
  profiles: Record<string, SerializedProfileBucket>
}

interface StoredClapBlobV1 {
  version?: number
  model?: string
  entries?: Record<string, Partial<StoredClapEntry> | null>
  failed?: string[]
}

const IDB_KEY_V2 = 'clap-index-v2'
const IDB_KEY_V1 = 'clap-index-v1'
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
const hydrated = ref(false)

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
let persistTimer: ReturnType<typeof setTimeout> | null = null
let autoIndexTimer: ReturnType<typeof setTimeout> | null = null
let autoIndexWatcherReady = false
let inferQueue: Promise<void> = Promise.resolve()

function hasPendingUnindexedTrack(): boolean {
  const map = activeEntries.value
  const failed = activeFailed.value
  for (const track of playableMusicTracks.value) {
    const p = track.path
    if (!p || failed.has(p)) continue
    const existing = map.get(p)
    if (!existing || existing.sig !== trackSignature(track)) return true
  }
  return false
}

function scheduleAutoIndexCheck(delayMs = 2000): void {
  if (autoIndexTimer) {
    clearTimeout(autoIndexTimer)
    autoIndexTimer = null
  }
  if (!clapState.autoIndexNew || loopRunning || stopRequested || clapState.status === 'paused') return
  autoIndexTimer = setTimeout(() => {
    autoIndexTimer = null
    if (!clapState.autoIndexNew || loopRunning || stopRequested || clapState.status === 'paused') return
    if (hasPendingUnindexedTrack()) {
      void startClapIndexing()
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
    },
    { immediate: true },
  )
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
    ensureAutoIndexWatcher()
    void hydrateClapIndex().then(() => scheduleAutoIndexCheck(500))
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

function ensureBucket(profile: ClapProfile): ProfileBucket {
  const key = clapProfileKey(profile)
  const existing = buckets.value.get(key)
  if (existing) return existing
  return {
    profile: { ...profile },
    entries: new Map(),
    failed: new Set(),
    updatedAt: Date.now(),
  }
}

function setBucket(profile: ClapProfile, bucket: ProfileBucket): void {
  const next = new Map(buckets.value)
  next.set(clapProfileKey(profile), bucket)
  buckets.value = next
}

function hydrateEntries(raw: Record<string, Partial<StoredClapEntry> | null> | undefined): Map<string, StoredClapEntry> {
  const out = new Map<string, StoredClapEntry>()
  for (const [path, entry] of Object.entries(raw ?? {})) {
    if (!entry?.vector) continue
    const vec = entry.vector instanceof Float32Array ? entry.vector : new Float32Array(entry.vector)
    if (vec.length >= 32) {
      out.set(path, { sig: entry.sig ?? '', vector: vec, at: entry.at ?? 0 })
    }
  }
  return out
}

/** Load cached profile buckets from IndexedDB once (migrating v1 if present). */
export async function hydrateClapIndex(): Promise<void> {
  if (hydrated.value) return
  hydrated.value = true
  if (clapState.autoIndexNew) ensureAutoIndexWatcher()

  // Previously saved buckets can be incomplete. Validate before restoring.
  const rawV2 = await cacheGet<{
    version?: number
    activeProfileKey?: string
    profiles?: Record<string, Partial<SerializedProfileBucket> | null>
  }>(IDB_KEY_V2)
  if (rawV2 && typeof rawV2 === 'object' && rawV2.version === 2) {
    const next = new Map<string, ProfileBucket>()
    for (const [key, item] of Object.entries(rawV2.profiles ?? {})) {
      if (!item || typeof item !== 'object') continue
      const parsedProfile = item.profile ?? parseClapProfileKey(key)
      if (!parsedProfile) continue
      const entries = hydrateEntries(item.entries)
      const failed = new Set(Array.isArray(item.failed) ? item.failed : [])
      if (entries.size || failed.size) {
        next.set(clapProfileKey(parsedProfile), {
          profile: {
            model: parsedProfile.model || CLAP_MODEL_ID,
            dtype: parsedProfile.dtype === 'fp32' ? 'fp32' : 'q8',
            windows: parseWindowCount(parsedProfile.windows) ?? DEFAULT_CLAP_PROFILE.windows,
          },
          entries,
          failed,
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
        })
      }
    }
    buckets.value = next

    const restored = rawV2.activeProfileKey ? parseClapProfileKey(rawV2.activeProfileKey) : null
    if (restored) {
      clapState.modelId = restored.model
      clapState.dtype = restored.dtype
      clapState.windowsPerTrack = restored.windows
    }
    if (clapState.autoIndexNew) scheduleAutoIndexCheck(2500)
    return
  }

  // Seamless one-time migration from legacy single-profile v1 cache.
  const rawV1 = await cacheGet<StoredClapBlobV1>(IDB_KEY_V1)
  if (!rawV1 || typeof rawV1 !== 'object' || rawV1.version !== 1) return
  const profile: ClapProfile = {
    model: typeof rawV1.model === 'string' && rawV1.model ? rawV1.model : CLAP_MODEL_ID,
    dtype: DEFAULT_CLAP_PROFILE.dtype,
    windows: DEFAULT_CLAP_PROFILE.windows,
  }
  const entries = hydrateEntries(rawV1.entries)
  const failed = new Set(Array.isArray(rawV1.failed) ? rawV1.failed : [])
  if (entries.size || failed.size) {
    const key = clapProfileKey(profile)
    const next = new Map<string, ProfileBucket>()
    next.set(key, { profile, entries, failed, updatedAt: Date.now() })
    buckets.value = next
    clapState.modelId = profile.model
    clapState.dtype = profile.dtype
    clapState.windowsPerTrack = profile.windows
    await schedulePersist(true)
  }
}

function schedulePersist(immediate = false): Promise<void> | void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const write = async () => {
    const profiles: Record<string, SerializedProfileBucket> = {}
    for (const [key, bucket] of buckets.value) {
      if (!bucket.entries.size && !bucket.failed.size) continue
      const entries: Record<string, StoredClapEntry> = {}
      for (const [path, entry] of bucket.entries) {
        entries[path] = {
          sig: entry.sig,
          vector: entry.vector,
          at: entry.at,
        }
      }
      profiles[key] = {
        profile: { ...bucket.profile },
        entries,
        failed: [...bucket.failed],
        updatedAt: bucket.updatedAt,
      }
    }
    const payload: StoredClapBlobV2 = {
      version: 2,
      activeProfileKey: activeProfileKey.value,
      profiles,
    }
    await cacheSet(IDB_KEY_V2, payload)
  }
  if (immediate) {
    return write()
  }
  persistTimer = setTimeout(() => {
    persistTimer = null
    void write()
  }, 1500)
}

/** Switch the active CLAP profile and remember it as the last selected. */
export async function selectClapProfile(next: Partial<Pick<ClapProfile, 'model' | 'dtype' | 'windows'>>): Promise<void> {
  if (isClapBusy.value) return
  if (typeof next.model === 'string' && next.model) clapState.modelId = next.model
  if (next.dtype === 'q8' || next.dtype === 'fp32') clapState.dtype = next.dtype
  const validWin = parseWindowCount(next.windows)
  if (validWin) clapState.windowsPerTrack = validWin
  clapState.sessionProcessed = 0
  clapState.avgSecondsPerTrack = 0
  clapState.lastError = ''
  if (clapState.status === 'done' || clapState.status === 'paused' || clapState.status === 'error') {
    clapState.status = 'idle'
  }
  await schedulePersist(true)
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
export async function startClapIndexing(): Promise<void> {
  await hydrateClapIndex()
  if (loopRunning) return
  stopRequested = false
  loopRunning = true
  audioReader = new ClapAudioReader()
  clapState.lastError = ''

  // Lock the profile for the entire indexing run so all written vectors match.
  const runProfile: ClapProfile = { ...activeProfile.value }

  try {
    await ensureModelLoaded(runProfile)
    if (paused()) {
      clapState.status = 'paused'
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
      const bucket = ensureBucket(runProfile)
      return playableMusicTracks.value.find((t) => {
        const p = t.path
        if (!p || inFlightPaths.has(p)) return false
        const existing = bucket.entries.get(p)
        if (existing && existing.sig === trackSignature(t)) return false
        if (bucket.failed.has(p)) return false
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
        if (paused()) return
        const current = ensureBucket(runProfile)
        const updatedEntries = new Map(current.entries)
        updatedEntries.set(path, { sig: trackSignature(track), vector, at: Date.now() })
        setBucket(runProfile, {
          profile: current.profile,
          entries: updatedEntries,
          failed: current.failed,
          updatedAt: Date.now(),
        })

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
        void schedulePersist(false)
      } catch (err) {
        if (paused()) return
        if (err instanceof ClapConnectionError) {
          clapState.lastError = t('clap_usb_paused')
          pauseClapIndexing()
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        clapState.lastError = `${track.title}: ${msg}`
        const current = ensureBucket(runProfile)
        const updatedFailed = new Set(current.failed)
        updatedFailed.add(path)
        setBucket(runProfile, {
          profile: current.profile,
          entries: current.entries,
          failed: updatedFailed,
          updatedAt: Date.now(),
        })
        if (clapState.concurrencyMode === 0) {
          tuner.recordError(performance.now())
          syncConcurrencyDisplay()
        }
        void schedulePersist(false)
      } finally {
        inFlightPaths.delete(path)
        syncConcurrencyDisplay()
      }
    }

    while (!paused()) {
      const target = clapState.concurrencyMode === 0 ? tuner.current : clapState.concurrencyMode
      let launched = false
      while (!paused() && inFlightTasks.size < target) {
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
          clapState.status = 'done'
          break
        }
        continue
      }

      await Promise.race(inFlightTasks)
      if (!paused() && clapState.pacingMs > 0 && inFlightTasks.size === 0) {
        await sleep(clapState.pacingMs)
      }
    }

    if (inFlightTasks.size > 0) {
      await Promise.allSettled(inFlightTasks)
    }

    if (paused()) {
      clapState.status = 'paused'
    }
  } catch (err) {
    clapState.status = 'error'
    clapState.lastError = err instanceof Error ? err.message : String(err)
  } finally {
    loopRunning = false
    audioReader = null
    clapState.inFlightCount = 0
    clapState.currentPath = ''
    clapState.currentTitle = ''
    await schedulePersist(true)
  }
}

export function pauseClapIndexing(): void {
  stopRequested = true
  audioReader?.cancel()
  if (clapState.status === 'indexing' || clapState.status === 'loading-model') {
    clapState.status = 'paused'
  }
}

export async function retryFailedClapTracks(): Promise<void> {
  const profile = activeProfile.value
  const current = buckets.value.get(clapProfileKey(profile))
  if (!current || !current.failed.size) return
  setBucket(profile, {
    profile: current.profile,
    entries: current.entries,
    failed: new Set(),
    updatedAt: Date.now(),
  })
  await schedulePersist(true)
}

/** Clear only the currently selected profile index, leaving other profiles intact. */
export async function clearClapIndex(): Promise<void> {
  pauseClapIndexing()
  const key = activeProfileKey.value
  if (buckets.value.has(key)) {
    const next = new Map(buckets.value)
    next.delete(key)
    buckets.value = next
  }
  clapState.sessionProcessed = 0
  clapState.avgSecondsPerTrack = 0
  clapState.lastError = ''
  clapState.status = 'idle'
  await schedulePersist(true)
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
  const profile = activeProfile.value
  const entries: Record<string, { sig: string; v: number[]; at: number }> = {}
  for (const [path, entry] of activeEntries.value) {
    // Round to 4 decimals to keep JSON compact (~3.5 KB/track).
    entries[path] = {
      sig: entry.sig,
      v: Array.from(entry.vector, (n) => Math.round(n * 10000) / 10000),
      at: entry.at,
    }
  }
  return JSON.stringify({
    version: 2,
    profile,
    profileKey: clapProfileKey(profile),
    model: profile.model,
    dim: CLAP_DIM,
    entries,
  })
}

/**
 * Import a JSON index into its matching profile bucket (never mixing different
 * settings) and switch the active profile to it. Legacy v1 files map to q8 · 3×10s.
 */
export async function importClapIndexJson(text: string): Promise<number> {
  await hydrateClapIndex()
  const parsed = JSON.parse(text) as {
    version?: number
    model?: string
    profile?: Partial<ClapProfile>
    profileKey?: string
    entries?: Record<string, { sig?: string; v?: number[]; at?: number } | null> | null
  } | null
  if (!parsed || typeof parsed.entries !== 'object' || !parsed.entries || Array.isArray(parsed.entries)) {
    throw new Error('Invalid CLAP index JSON format')
  }

  const fromKey = typeof parsed.profileKey === 'string' ? parseClapProfileKey(parsed.profileKey) : null
  const profile: ClapProfile = {
    model:
      (typeof parsed.profile?.model === 'string' && parsed.profile.model) ||
      fromKey?.model ||
      (typeof parsed.model === 'string' && parsed.model) ||
      CLAP_MODEL_ID,
    dtype:
      parsed.profile?.dtype === 'fp32' || parsed.profile?.dtype === 'q8'
        ? parsed.profile.dtype
        : (fromKey?.dtype ?? DEFAULT_CLAP_PROFILE.dtype),
    windows: parseWindowCount(parsed.profile?.windows) ?? fromKey?.windows ?? DEFAULT_CLAP_PROFILE.windows,
  }

  const bucket = ensureBucket(profile)
  const nextEntries = new Map(bucket.entries)
  let imported = 0
  for (const [path, item] of Object.entries(parsed.entries)) {
    if (!item || !Array.isArray(item.v) || item.v.length < 32 || !item.v.every(Number.isFinite)) continue
    nextEntries.set(path, {
      sig: item.sig ?? '',
      vector: l2Normalize(item.v),
      at: item.at ?? Date.now(),
    })
    imported++
  }

  setBucket(profile, {
    profile,
    entries: nextEntries,
    failed: bucket.failed,
    updatedAt: Date.now(),
  })
  clapState.modelId = profile.model
  clapState.dtype = profile.dtype
  clapState.windowsPerTrack = profile.windows
  await schedulePersist(true)
  return imported
}
