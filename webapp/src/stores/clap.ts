/**
 * Client-side CLAP audio embedding store & gentle background indexer.
 *
 * The model weights (~163 MB q8) and @huggingface/transformers runtime are
 * NEVER bundled into dist/ (to respect card bundle size limits). They are
 * loaded on demand only when the user manually starts indexing from #/clap.
 *
 * Embeddings (512-d L2-normalized Float32Array, 2 KB/track) are persisted in
 * IndexedDB keyed by track path + file signature (`size:mtime`).
 */
import { computed, reactive, ref, shallowRef } from 'vue'
import { cardAudioUrl } from '../cardmode/client'
import {
  CLAP_DIM,
  CLAP_MIN_WAVE_TRACKS,
  CLAP_MODEL_ID,
  CLAP_SAMPLE_RATE,
  clusterEmbeddings,
  dot,
  l2Normalize,
  meanCentroid,
  planClapWindows,
  type ClapCluster,
} from '../domain/clap'
import type { LibraryTrack } from '../domain/track'
import { cacheGet, cacheSet } from '../lib/idb'
import { dislikedSet } from './hostState'
import { tracks } from './library'

export type ClapStatus = 'idle' | 'loading-model' | 'indexing' | 'paused' | 'done' | 'error'
export type ClapBackend = 'webgpu' | 'wasm'
export type ClapDtype = 'q8' | 'fp32'

export interface StoredClapEntry {
  /** File signature so modified/replaced files are re-indexed automatically. */
  sig: string
  /** L2-normalized 512-d audio embedding. */
  vector: Float32Array
  /** Timestamp when computed. */
  at: number
}

interface StoredClapBlob {
  version: number
  model: string
  entries: Record<string, StoredClapEntry>
  failed: string[]
}

const IDB_KEY = 'clap-index-v1'
const DEFAULT_TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2'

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

/** Reactive map of path -> stored embedding. Using shallowRef for fast lookups. */
const embeddings = shallowRef<Map<string, StoredClapEntry>>(new Map())
const failedPaths = shallowRef<Set<string>>(new Set())
const hydrated = ref(false)

interface ClapState {
  status: ClapStatus
  backend: ClapBackend | null
  dtype: ClapDtype
  modelId: string
  pacingMs: number
  windowsPerTrack: 1 | 3
  modelProgress: number
  modelStatusText: string
  currentPath: string
  currentTitle: string
  lastError: string
  sessionProcessed: number
  avgSecondsPerTrack: number
}

export const clapState = reactive<ClapState>({
  status: 'idle',
  backend: null,
  dtype: 'q8',
  modelId: CLAP_MODEL_ID,
  /** Delay between tracks so the FiiO Disc Wi-Fi & UI stay responsive. */
  pacingMs: 800,
  /** Number of 10s windows per track (1 = fast middle, 3 = start/middle/end like musik). */
  windowsPerTrack: 3,
  modelProgress: 0,
  modelStatusText: '',
  currentPath: '',
  currentTitle: '',
  lastError: '',
  sessionProcessed: 0,
  avgSecondsPerTrack: 0,
})

let processorRef: ClapProcessor | null = null
let modelRef: ClapAudioModel | null = null
let loadedKey = ''
let stopRequested = false
const paused = () => stopRequested
let loopRunning = false
let persistTimer: ReturnType<typeof setTimeout> | null = null
let totalElapsedMs = 0

function trackSignature(track: LibraryTrack): string {
  return `${track.durationMs ?? 0}:${track.addedAt ?? 0}`
}

export const playableMusicTracks = computed<LibraryTrack[]>(() =>
  tracks.value.filter((t) => Boolean(t.path) && !dislikedSet.value.has(t.path ?? '')),
)

export const clapStats = computed(() => {
  const all = playableMusicTracks.value
  const map = embeddings.value
  const failed = failedPaths.value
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

export const isClapBusy = computed(() => clapState.status === 'loading-model' || clapState.status === 'indexing')

/** Load cached embeddings from IndexedDB once. Safe to call multiple times. */
export async function hydrateClapIndex(): Promise<void> {
  if (hydrated.value) return
  hydrated.value = true
  const raw = await cacheGet<{
    version: number
    entries?: Record<string, Partial<StoredClapEntry> | null>
    failed?: string[]
  }>(IDB_KEY)
  if (!raw || typeof raw !== 'object' || raw.version !== 1) return
  const next = new Map<string, StoredClapEntry>()
  for (const [path, entry] of Object.entries(raw.entries ?? {})) {
    if (!entry?.vector) continue
    const vec = entry.vector instanceof Float32Array ? entry.vector : new Float32Array(entry.vector)
    if (vec.length >= 32) {
      next.set(path, { sig: entry.sig ?? '', vector: vec, at: entry.at ?? 0 })
    }
  }
  embeddings.value = next
  failedPaths.value = new Set(Array.isArray(raw.failed) ? raw.failed : [])
}

function schedulePersist(immediate = false): Promise<void> | void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const write = async () => {
    const entries: Record<string, StoredClapEntry> = {}
    for (const [path, entry] of embeddings.value) {
      entries[path] = {
        sig: entry.sig,
        vector: entry.vector,
        at: entry.at,
      }
    }
    const payload: StoredClapBlob = {
      version: 1,
      model: clapState.modelId,
      entries,
      failed: [...failedPaths.value],
    }
    await cacheSet(IDB_KEY, payload)
  }
  if (immediate) {
    return write()
  } else {
    persistTimer = setTimeout(() => {
      persistTimer = null
      void write()
    }, 1500)
  }
}

export function getClapVector(path: string | null | undefined): Float32Array | null {
  if (!path) return null
  return embeddings.value.get(path)?.vector ?? null
}

export function hasClapEmbedding(path: string | null | undefined): boolean {
  if (!path) return false
  return embeddings.value.has(path)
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

async function ensureModelLoaded(): Promise<void> {
  const backend = await detectBackend()
  clapState.backend = backend
  const key = `${clapState.modelId}:${clapState.dtype}:${backend}`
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

  const processor = await mod.AutoProcessor.from_pretrained(clapState.modelId, { progress_callback })
  const model = await mod.ClapAudioModelWithProjection.from_pretrained(clapState.modelId, {
    dtype: clapState.dtype,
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
async function decodeTrackWindows(path: string, maxWindows: 1 | 3): Promise<Float32Array[]> {
  const url = cardAudioUrl(path)
  const response = await fetch(url, { cache: 'no-cache' })
  if (!response.ok) throw new Error(`HTTP ${response.status} reading ${path}`)
  const buffer = await response.arrayBuffer()

  const audio = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }
  const AudioCtx = audio.AudioContext ?? audio.webkitAudioContext
  if (!AudioCtx) throw new Error('Web Audio unavailable')
  const ctx = new AudioCtx()
  let decoded: AudioBuffer
  try {
    decoded = await ctx.decodeAudioData(buffer.slice(0))
  } finally {
    void ctx.close().catch(() => undefined)
  }

  const durationSec = decoded.duration
  let windows = planClapWindows(durationSec)
  if (!windows.length) throw new Error('Track has zero duration')
  if (maxWindows === 1 && windows.length > 1) {
    const mid = Math.floor(windows.length / 2)
    windows = windows.slice(mid, mid + 1)
  }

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

async function computeTrackEmbedding(path: string): Promise<Float32Array> {
  if (!processorRef || !modelRef) throw new Error('CLAP model is not loaded')
  const windows = await decodeTrackWindows(path, clapState.windowsPerTrack)
  const windowVecs: Float32Array[] = []

  for (const pcm of windows) {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Manually load the model and start gentle background indexing. */
export async function startClapIndexing(): Promise<void> {
  await hydrateClapIndex()
  if (loopRunning) return
  stopRequested = false
  loopRunning = true
  clapState.lastError = ''

  try {
    await ensureModelLoaded()
    if (paused()) {
      clapState.status = 'paused'
      return
    }

    clapState.status = 'indexing'
    while (!paused()) {
      const next = playableMusicTracks.value.find((t) => {
        const p = t.path
        if (!p) return false
        const existing = embeddings.value.get(p)
        if (existing && existing.sig === trackSignature(t)) return false
        if (failedPaths.value.has(p)) return false
        return true
      })

      if (!next?.path) {
        clapState.currentPath = ''
        clapState.currentTitle = ''
        clapState.status = 'done'
        break
      }

      const path = next.path
      clapState.currentPath = path
      clapState.currentTitle = [next.artist, next.title].filter(Boolean).join(' — ') || next.title

      const t0 = performance.now()
      try {
        const vector = await computeTrackEmbedding(path)
        if (paused()) break
        const updated = new Map(embeddings.value)
        updated.set(path, { sig: trackSignature(next), vector, at: Date.now() })
        embeddings.value = updated

        const dt = performance.now() - t0
        totalElapsedMs += dt
        clapState.sessionProcessed++
        clapState.avgSecondsPerTrack = Number((totalElapsedMs / clapState.sessionProcessed / 1000).toFixed(1))
        void schedulePersist(false)
      } catch (err) {
        if (paused()) break
        const msg = err instanceof Error ? err.message : String(err)
        clapState.lastError = `${next.title}: ${msg}`
        const failed = new Set(failedPaths.value)
        failed.add(path)
        failedPaths.value = failed
        void schedulePersist(false)
      }

      if (paused()) break
      if (clapState.pacingMs > 0) {
        await sleep(clapState.pacingMs)
      }
    }

    if (paused()) {
      clapState.status = 'paused'
    }
  } catch (err) {
    clapState.status = 'error'
    clapState.lastError = err instanceof Error ? err.message : String(err)
  } finally {
    loopRunning = false
    clapState.currentPath = ''
    clapState.currentTitle = ''
    await schedulePersist(true)
  }
}

export function pauseClapIndexing(): void {
  stopRequested = true
  if (clapState.status === 'indexing' || clapState.status === 'loading-model') {
    clapState.status = 'paused'
  }
}

export async function retryFailedClapTracks(): Promise<void> {
  failedPaths.value = new Set()
  await schedulePersist(true)
}

export async function clearClapIndex(): Promise<void> {
  pauseClapIndexing()
  embeddings.value = new Map()
  failedPaths.value = new Set()
  clapState.sessionProcessed = 0
  clapState.avgSecondsPerTrack = 0
  clapState.lastError = ''
  clapState.status = 'idle'
  totalElapsedMs = 0
  await schedulePersist(true)
}

/**
 * Return cosine similarity score for a candidate track relative to the current
 * seed track and the user's liked tracks centroid. Returns null if not enough
 * vectors are available.
 */
export function clapWaveScore(
  candidatePath: string,
  seedPath: string | null,
  likedPaths: ReadonlySet<string>,
): number | null {
  const candVec = embeddings.value.get(candidatePath)?.vector
  if (!candVec) return null

  const seedVec = seedPath ? embeddings.value.get(seedPath)?.vector : undefined
  const likedVecs: Float32Array[] = []
  for (const p of likedPaths) {
    const v = embeddings.value.get(p)?.vector
    if (v) likedVecs.push(v)
  }
  const tasteVec = likedVecs.length ? meanCentroid(likedVecs) : null

  if (seedVec && tasteVec) return 0.65 * dot(candVec, seedVec) + 0.35 * dot(candVec, tasteVec)
  if (seedVec) return dot(candVec, seedVec)
  if (tasteVec) return dot(candVec, tasteVec)
  return null
}

/** Build sound-based playlists using cosine k-means (ported from musik). */
export function buildClapClusters(k: number): ClapCluster[] {
  const allowed = new Set(playableMusicTracks.value.flatMap((t) => (t.path ? [t.path] : [])))
  const entries: { path: string; vector: Float32Array }[] = []
  for (const [path, entry] of embeddings.value) {
    if (allowed.has(path)) entries.push({ path, vector: entry.vector })
  }
  return clusterEmbeddings(entries, k)
}

/** Export embeddings as a compact JSON file for backup or transfer to another browser. */
export function exportClapIndexJson(): string {
  const entries: Record<string, { sig: string; v: number[]; at: number }> = {}
  for (const [path, entry] of embeddings.value) {
    // Round to 4 decimals to keep JSON compact (~3.5 KB/track).
    entries[path] = {
      sig: entry.sig,
      v: Array.from(entry.vector, (n) => Math.round(n * 10000) / 10000),
      at: entry.at,
    }
  }
  return JSON.stringify({
    version: 1,
    model: clapState.modelId,
    dim: CLAP_DIM,
    entries,
  })
}

export async function importClapIndexJson(text: string): Promise<number> {
  await hydrateClapIndex()
  const parsed = JSON.parse(text) as {
    version?: number
    entries?: Record<string, { sig?: string; v?: number[]; at?: number } | null> | null
  } | null
  if (!parsed || typeof parsed.entries !== 'object' || !parsed.entries || Array.isArray(parsed.entries)) {
    throw new Error('Invalid CLAP index JSON format')
  }
  const next = new Map(embeddings.value)
  let imported = 0
  for (const [path, item] of Object.entries(parsed.entries)) {
    if (!item || !Array.isArray(item.v) || item.v.length < 32 || !item.v.every(Number.isFinite)) continue
    next.set(path, {
      sig: item.sig ?? '',
      vector: l2Normalize(item.v),
      at: item.at ?? Date.now(),
    })
    imported++
  }
  embeddings.value = next
  await schedulePersist(true)
  return imported
}
