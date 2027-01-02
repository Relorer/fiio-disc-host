/**
 * Background indexing for the Wave classifiers.
 *
 * Opt-in is separate from CLAP (`fiio-disc-host.wave-indexing.v1`): an old
 * CLAP auto-index consent never downloads the Wave weights. Once enabled the
 * indexer walks the whole music library on startup, library updates and
 * registry version changes, running only the tasks that are still missing.
 *
 * One track is processed at a time. Audio is yielded while something plays or
 * CLAP is indexing, cancelled when the card changes, and audio behind a
 * cancelled/unfinished track is not decoded again on later passes. Decoded
 * windows are mono, resampled per adapter, and released after the track.
 *
 * Lyrics come from text already loaded in this session, otherwise from Host
 * `/api/media/lyrics` or (over USB) the neighbouring `.lrc` and the scanner's
 * own embedded-tags parser. Online lyric lookup is never started here. A read
 * failure is an error, distinct from having no lyrics. A changed sidecar is
 * detected on rescan by its metadata/text fingerprint and its lyric-derived
 * language result replaces an old audio result.
 */
import { reactive, ref, shallowRef, watch } from 'vue'
import { cardTransport } from '../gateway/address'
import { mediaLyrics, type LyricsText } from '../gateway/media'
import { decodeLyricsBytes, lyricsSidecarPath, readEmbeddedLyrics, type EmbeddedLyricsRead } from '../cardmode/scan'
import { planClapWindows } from '../domain/clap'
import {
  MMS_LANGUAGE_CODES,
  VOXLINGUA_LANGUAGE_CODES,
  WAVE_CLASSIFIER_THRESHOLDS,
  WAVE_COMPACT_LABELS,
  WAVE_ADAPTERS,
  WAVE_LID_ADAPTERS,
  detectLyricLanguage,
  selectLidWindowIndexes,
  type LyricTextState,
  type WaveClassifierAdapterId,
  type WaveCompactResult,
  type WaveProcessorInfo,
} from '../domain/waveClassifiers'
import {
  waveFeaturesFromSummary,
  type WaveConfidence,
  type WaveFeatures,
  type WaveStoredResult,
} from '../domain/waveFeatures'
import {
  getWaveAdapter,
  disposeWaveModels,
  waveModelsStatus,
  type WaveModelErrorCode,
  type WaveModelErrorReason,
} from '../lib/waveModels'
import type { LibraryTrack } from '../domain/track'
import { http, connection } from './connection'
import { ClapAudioReader, ClapConnectionError } from './clapAudio'
import { tracks } from './library'
import { availableLyricsFor, type AvailableLyrics } from './lyricsAvailability'
import { isUsbConnected, readUSB } from './usb'
import {
  WAVE_LYRICS_KEY,
  WAVE_MAX_UNKNOWN_LABELS,
  applyWaveLocalLyrics,
  applyWaveLocalResult,
  clearWaveLocalError,
  compactWaveLabels,
  dequantizeWaveScore,
  isValidWavePathKey,
  lookupWaveLyrics,
  lookupWaveResult,
  makeWaveFileSignature,
  setWaveLocalError,
  waveLyricsFingerprint,
  type WaveAdapterResult,
  type WaveLocalState,
} from './waveIndex'
import { createWaveSync, type WaveSyncStatus } from './waveSync'

export const WAVE_INDEXING_PREF_KEY = 'fiio-disc-host.wave-indexing.v1'
export const WAVE_INDEXING_WINDOWS = 3
export const WAVE_INDEXING_WINDOW_SEC = 10
/** Commit local progress every few tracks instead of after every adapter result. */
export const WAVE_PERSIST_BATCH_SIZE = 5
const AUTO_START_DELAY_MS = 700

export type WaveIndexingStatus = 'idle' | 'loading-models' | 'indexing' | 'paused' | 'done' | 'error'
export type WaveYieldReason = 'playback' | 'clap'

interface AdapterInfo {
  id: string
  runCondition: string
  processor: WaveProcessorInfo
  dtype: string
  adapterRevision: number
  modelRevision: string
  processorRevision: string
  labelCount: number
  weightsBytes: number
}

interface AdapterPlan {
  every: AdapterInfo[]
  lid: AdapterInfo | null
  lyricLid: AdapterInfo[]
  all: AdapterInfo[]
  models: string[]
  defaultLid: string | null
  downloadBytes: number
  signature: string
}

function adapterInfos(): AdapterInfo[] {
  return WAVE_ADAPTERS.map((descriptor) => ({
    id: descriptor.id,
    runCondition: descriptor.runCondition,
    processor: descriptor.processor,
    dtype: descriptor.dtype,
    adapterRevision: descriptor.adapterRevision,
    modelRevision: descriptor.modelRevision,
    processorRevision: descriptor.processorRevision,
    labelCount: descriptor.labelCount,
    weightsBytes: descriptor.weightsBytes,
  }))
}

function buildAdapterPlan(status: { models?: readonly string[]; defaultLidAdapter?: string | null }): AdapterPlan {
  const infos = adapterInfos()
  const models = [...(status.models ?? [])]
  const present = new Set(models)
  const every = infos.filter((info) => present.has(info.id) && info.runCondition === 'every-audio-window')
  const defaultLid = status.defaultLidAdapter ?? null
  const lid = defaultLid && present.has(defaultLid) ? (infos.find((info) => info.id === defaultLid) ?? null) : null
  const lyricLid = infos.filter(
    (info) =>
      info.runCondition === 'vocal-window-without-usable-lyrics' && (present.has(info.id) || info.id === defaultLid),
  )
  const all: AdapterInfo[] = []
  const seen = new Set<string>()
  for (const info of [...every, ...(lid ? [lid] : [])]) {
    if (seen.has(info.id)) continue
    seen.add(info.id)
    all.push(info)
  }
  const downloadBytes = [...all, ...lyricLid]
    .filter((info, index, list) => list.findIndex((item) => item.id === info.id) === index)
    .reduce((sum, info) => sum + info.weightsBytes, 0)
  return {
    every,
    lid,
    lyricLid,
    all,
    models,
    defaultLid,
    downloadBytes: all.reduce((sum, info) => sum + info.weightsBytes, 0) || downloadBytes,
    signature:
      JSON.stringify(
        infos.map((info) => [
          info.id,
          info.adapterRevision,
          info.modelRevision,
          info.processorRevision,
          info.dtype,
          info.labelCount,
        ]),
      ) + JSON.stringify([models, defaultLid]),
  }
}

const fallbackPlan = buildAdapterPlan({
  models: ['ast-audioset', 'mms-lid'],
  defaultLidAdapter: 'mms-lid',
})

export interface WaveIndexingState {
  enabled: boolean
  status: WaveIndexingStatus
  waitingFor: WaveYieldReason | null
  total: number
  complete: number
  failed: number
  remaining: number
  percent: number
  currentPath: string
  currentTitle: string
  lastError: string
  lastErrorCode: WaveModelErrorCode | ''
  lastErrorReason: WaveModelErrorReason | ''
  lastErrorStatus: number
  lastErrorUrl: string
  modelProgress: number
  downloadBytes: number
  sessionProcessed: number
  avgSecondsPerTrack: number
}

function readEnabledPref(): boolean {
  try {
    return localStorage.getItem(WAVE_INDEXING_PREF_KEY) === '1'
  } catch {
    return false
  }
}

function writeEnabledPref(enabled: boolean): void {
  try {
    localStorage.setItem(WAVE_INDEXING_PREF_KEY, enabled ? '1' : '0')
  } catch {
    // Ignore storage failures; the in-memory switch still works.
  }
}

export const waveIndexingState = reactive<WaveIndexingState>({
  enabled: readEnabledPref(),
  status: 'idle',
  waitingFor: null,
  total: 0,
  complete: 0,
  failed: 0,
  remaining: 0,
  percent: 0,
  currentPath: '',
  currentTitle: '',
  lastError: '',
  lastErrorCode: '',
  lastErrorReason: '',
  lastErrorStatus: 0,
  lastErrorUrl: '',
  modelProgress: 0,
  downloadBytes: fallbackPlan.downloadBytes,
  sessionProcessed: 0,
  avgSecondsPerTrack: 0,
})

const sync = createWaveSync({
  currentSignatures: () => {
    const map = new Map<string, string>()
    for (const track of tracks.value) {
      if (track.path) map.set(track.path, makeWaveFileSignature(track.durationMs, track.addedAt))
    }
    return map
  },
})
export const waveIndexingSyncStatus = shallowRef<WaveSyncStatus>(sync.getStatus())
/** Bumped after hydration and each committed batch so My Wave can refresh lazily. */
export const waveIndexRevision = ref(0)
const waveIndexListeners = new Set<() => void>()
let featureDataVersion = 0
sync.subscribe((status) => {
  waveIndexingSyncStatus.value = status
  featureDataVersion++
})

/** Subscribes to hydration and committed-batch changes; returns an unsubscribe function. */
export function onWaveIndexUpdate(listener: () => void): () => void {
  waveIndexListeners.add(listener)
  return () => {
    waveIndexListeners.delete(listener)
  }
}

function notifyWaveIndexChanged(): void {
  featureDataVersion++
  waveIndexRevision.value++
  for (const listener of [...waveIndexListeners]) {
    try {
      listener()
    } catch {
      // A listener must never break indexing or hydration.
    }
  }
}

interface CachedIndexedFeatures {
  sig: string
  version: number
  features: WaveFeatures
}
const indexedFeatureCache = new Map<string, CachedIndexedFeatures>()

function storedResult(result: WaveAdapterResult): WaveStoredResult {
  return {
    state: result.state,
    labels: result.labels.map(([id, score]) => [id, dequantizeWaveScore(score)] as const),
    source: result.source,
    ...(result.windows !== undefined ? { windows: result.windows } : {}),
    ...(result.extra !== undefined ? { extra: result.extra } : {}),
  }
}

/**
 * Synchronous, in-memory classifier features for one library path and current
 * file signature. Reads only the hydrated local state (no Promise, network,
 * IndexedDB or model call); a missing or stale entry returns null so the tuner
 * keeps that candidate's content axes strictly neutral.
 */
export function indexedWaveFeatures(path: string, sig: string): WaveFeatures | null {
  const cached = indexedFeatureCache.get(path)
  if (cached && cached.sig === sig && cached.version === featureDataVersion) return cached.features
  if (!localState) return null
  const astLookup = lookupWaveResult(localState, path, 'ast-audioset', { currentSig: sig })
  const ast =
    (astLookup.status === 'ok' || astLookup.status === 'unknown') && astLookup.result
      ? storedResult(astLookup.result)
      : null
  let lid: (WaveStoredResult & { adapter: (typeof WAVE_LID_ADAPTERS)[number] }) | null = null
  let lidPriority = -1
  for (const adapter of WAVE_LID_ADAPTERS) {
    const lookup = lookupWaveResult(localState, path, adapter, { currentSig: sig })
    if ((lookup.status !== 'ok' && lookup.status !== 'unknown') || !lookup.result) continue
    const stored = storedResult(lookup.result)
    const priority = (stored.source === 'lyrics' ? 100 : 0) + (stored.state === 'ok' ? 10 : 0)
    if (priority > lidPriority) {
      lidPriority = priority
      lid = { ...stored, adapter }
    }
  }
  if (!ast && !lid) return null
  const lyricsLookup = lookupWaveLyrics(localState, path, { currentSig: sig })
  const lyricsState = lyricsLookup.status === 'ok' && lyricsLookup.check ? lyricsLookup.check.state : undefined
  const features = waveFeaturesFromSummary({ ast, lid, lyricsState })
  indexedFeatureCache.set(path, { sig, version: featureDataVersion, features })
  return features
}

let localState: WaveLocalState | null = null
let adapterPlan: AdapterPlan = fallbackPlan
let hydratePromise: Promise<boolean> | null = null
let bridgeReady = false
let runPromise: Promise<void> | null = null
let runToken = 0
let runController: AbortController | null = null
let currentReader: ClapAudioReader | null = null
let stopRequested = false
let userPaused = false
let cardRestartPending = false
let rescheduleAfterRun = false
let autoIndexTimer: ReturnType<typeof setTimeout> | null = null
let forceLyricsRecheckPending = false
const forceLyricsPaths = new Set<string>()
const loadedAdapters = new Set<string>()
let trackBatchCount = 0
let persistChain: Promise<boolean> = Promise.resolve(true)
let lastCardKey = ''
let lastScanPhase = ''
let packageUnavailable = false

interface YieldProbes {
  playbackActive: () => boolean | Promise<boolean>
  clapBusy: () => boolean | Promise<boolean>
  pollMs: number
}

async function defaultPlaybackActive(): Promise<boolean> {
  try {
    const output = await import('./output')
    return output.nowIsPlaying.value
  } catch {
    return false
  }
}

const yieldProbes: YieldProbes = {
  playbackActive: defaultPlaybackActive,
  // clap.ts installs its live busy probe at module load; false is the safe fallback.
  clapBusy: () => false,
  pollMs: 250,
}

/** Plug the CLAP busy flag (or tests) into the cooperative yield gate. */
export function configureWaveIndexingYield(
  probes: Partial<Pick<YieldProbes, 'playbackActive' | 'clapBusy' | 'pollMs'>>,
): void {
  if (probes.playbackActive) yieldProbes.playbackActive = probes.playbackActive
  if (probes.clapBusy) yieldProbes.clapBusy = probes.clapBusy
  if (typeof probes.pollMs === 'number' && probes.pollMs > 0) yieldProbes.pollMs = probes.pollMs
}

class CancelledRunError extends Error {
  constructor() {
    super('Cancelled')
    this.name = 'CancelledRunError'
  }
}

class UsbPausedError extends Error {
  constructor() {
    super('USB connection lost')
    this.name = 'UsbPausedError'
  }
}

class TrackFailure extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'TrackFailure'
    this.code = code
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface IndexingErrorDetails {
  code?: WaveModelErrorCode | ''
  reason?: WaveModelErrorReason | ''
  httpStatus?: number
  url?: string
}

function setIndexingError(message: string, details: IndexingErrorDetails = {}): void {
  waveIndexingState.lastError = safeMessage(message)
  waveIndexingState.lastErrorCode = details.code ?? ''
  waveIndexingState.lastErrorReason = details.reason ?? ''
  waveIndexingState.lastErrorStatus = details.httpStatus ?? 0
  waveIndexingState.lastErrorUrl = details.url ?? ''
}

function clearIndexingError(): void {
  waveIndexingState.lastError = ''
  waveIndexingState.lastErrorCode = ''
  waveIndexingState.lastErrorReason = ''
  waveIndexingState.lastErrorStatus = 0
  waveIndexingState.lastErrorUrl = ''
}

function safeMessage(message: string): string {
  let cleaned = ''
  for (const char of message) {
    const code = char.charCodeAt(0)
    cleaned += code < 0x20 || code === 0x7f ? ' ' : char
  }
  return cleaned.trim().slice(0, 500) || 'Wave error'
}

function safeCode(code: string): string {
  const cleaned = code
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^-+/, '')
  return (cleaned || 'wave-error').slice(0, 64)
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

function throwIfStopped(token: number): void {
  if (stopRequested || token !== runToken) throw new CancelledRunError()
}

function collectTracks(): LibraryTrack[] {
  const list: LibraryTrack[] = []
  const seen = new Set<string>()
  for (const track of tracks.value) {
    const path = track.path
    if (!path || !isValidWavePathKey(path) || seen.has(path)) continue
    seen.add(path)
    list.push(track)
  }
  return list
}

function getLyricsCheck(path: string, sig: string) {
  const result = lookupWaveLyrics(localState as WaveLocalState, path, { currentSig: sig })
  return result.status === 'ok' && result.check ? result.check : undefined
}

function hasCompletedResult(lookup: ReturnType<typeof lookupWaveResult>): boolean {
  return (lookup.status === 'ok' || lookup.status === 'unknown') && lookup.result !== undefined
}

interface TrackAssessment {
  complete: boolean
  failed: boolean
  needProcess: boolean
  needLyrics: boolean
}

function assessTrack(track: LibraryTrack, plan: AdapterPlan = adapterPlan): TrackAssessment | null {
  const path = track.path
  if (!path || !isValidWavePathKey(path) || !localState) return null
  const sig = makeWaveFileSignature(track.durationMs, track.addedAt)
  const lyricsLookup = lookupWaveLyrics(localState, path, { currentSig: sig })
  const lyricsError = lyricsLookup.status === 'error'
  const lyricsCheck = lyricsLookup.status === 'ok' ? lyricsLookup.check : undefined
  const forceLyrics = forceLyricsPaths.has(path)

  let everyMissing = false
  let everyError = false
  for (const info of plan.every) {
    const lookup = lookupWaveResult(localState, path, info.id as WaveClassifierAdapterId, { currentSig: sig })
    if (lookup.status === 'none') everyMissing = true
    if (lookup.status === 'error') everyError = true
  }

  let lidError = false
  let lidComplete = true
  if (plan.lid) {
    const lookup = lookupWaveResult(localState, path, plan.lid.id as WaveClassifierAdapterId, { currentSig: sig })
    if (lookup.status === 'error') lidError = true
    if (!lyricsCheck) {
      lidComplete = false
    } else if (lyricsCheck.state === 'confident') {
      lidComplete =
        hasCompletedResult(lookup) &&
        lookup.result?.source === 'lyrics' &&
        lookup.result.extra?.lyricsFp === lyricsCheck.fp
    } else if (lyricsCheck.state === 'ambiguous') {
      lidComplete = hasCompletedResult(lookup) && lookup.result?.source !== 'lyrics'
    } else {
      lidComplete = hasCompletedResult(lookup) && lookup.result?.source === 'audio'
    }
  }

  const needLyrics =
    !lyricsError &&
    (!lyricsCheck || forceLyrics || (lyricsCheck.state === 'confident' && Boolean(plan.lid) && !lidComplete))
  const failed = lyricsError || everyError || lidError
  const complete = !failed && !needLyrics && !everyMissing && lidComplete
  return {
    complete,
    failed,
    needProcess: !complete && !failed,
    needLyrics,
  }
}

function recomputeStats(): void {
  const plan = adapterPlan
  let complete = 0
  let failed = 0
  let remaining = 0
  let total = 0
  if (localState) {
    for (const track of collectTracks()) {
      const assessment = assessTrack(track, plan)
      if (!assessment) continue
      total++
      if (assessment.complete) complete++
      else if (assessment.failed) failed++
      else remaining++
    }
  } else {
    total = collectTracks().length
    remaining = total
  }
  waveIndexingState.total = total
  waveIndexingState.complete = complete
  waveIndexingState.failed = failed
  waveIndexingState.remaining = remaining
  waveIndexingState.percent = total > 0 ? Math.min(100, Math.round((complete / total) * 100)) : 0
}

function updatePercent(): void {
  waveIndexingState.percent =
    waveIndexingState.total > 0
      ? Math.min(100, Math.round((waveIndexingState.complete / waveIndexingState.total) * 100))
      : 0
}

function updateModelProgress(): void {
  const total = adapterPlan.downloadBytes
  if (total <= 0) {
    waveIndexingState.modelProgress = 0
    return
  }
  let loaded = 0
  for (const info of adapterPlan.all) {
    if (loadedAdapters.has(info.id)) loaded += info.weightsBytes
  }
  waveIndexingState.modelProgress = Math.min(100, Math.round((loaded / total) * 100))
}

async function ensureAdapterPlan(): Promise<boolean> {
  try {
    const status = await waveModelsStatus()
    if (!status.available) {
      packageUnavailable = true
      waveIndexingState.status = 'error'
      setIndexingError(status.detail || 'Wave model package is unavailable', {
        code: status.errorCode ?? '',
        reason: status.errorReason ?? '',
        httpStatus: status.httpStatus ?? 0,
        url: status.manifestUrl ?? status.packageBase,
      })
      return false
    }
    const next = buildAdapterPlan({
      models: status.models,
      defaultLidAdapter: status.defaultLidAdapter ?? null,
    })
    if (next.signature !== adapterPlan.signature) loadedAdapters.clear()
    adapterPlan = next
    packageUnavailable = false
    clearIndexingError()
    waveIndexingState.downloadBytes = next.downloadBytes
    updateModelProgress()
    return true
  } catch (error) {
    packageUnavailable = true
    waveIndexingState.status = 'error'
    setIndexingError(errorMessage(error))
    return false
  }
}

/* --------------------------------------------------------- Lyrics and text */

interface LyricsFound {
  status: 'found'
  text: string
  source: 'sidecar' | 'embedded' | 'player'
  via: 'available' | 'host' | 'usb-sidecar' | 'usb-embedded'
  bytes?: number
  etag?: string | null
  mtime?: number | null
}

interface LyricsAbsent {
  status: 'absent'
  via: 'host' | 'usb-sidecar' | 'usb-embedded'
  bytes?: number
  etag?: string | null
  mtime?: number | null
}

interface LyricsError {
  status: 'error'
  code: string
  message: string
}

type LyricsResolution = LyricsFound | LyricsAbsent | LyricsError

function hasHostMedia(): boolean {
  return cardTransport() !== null || connection.media
}

function usbFetchFor(path: string, signal: AbortSignal): typeof fetch {
  return async (_input, init) => {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const headers = init?.headers
    let range: string | null = null
    if (headers instanceof Headers) range = headers.get('Range')
    else if (Array.isArray(headers)) {
      const hit = headers.find(([name]) => name.toLowerCase() === 'range')
      range = hit?.[1] ?? null
    } else if (headers) {
      range = headers.Range ?? headers.range ?? null
    }
    const response = await readUSB(path, range, signal)
    if (!response) throw new Error(`USB read failed for ${path}`)
    return response
  }
}

async function resolveLyrics(track: LibraryTrack, force: boolean, token: number): Promise<LyricsResolution> {
  const path = track.path as string
  if (!force) {
    const available: AvailableLyrics | null = availableLyricsFor(path)
    if (available) {
      return {
        status: 'found',
        text: available.text,
        source: available.source,
        via: 'available',
      }
    }
  }

  if (isUsbConnected()) {
    const signal = runController?.signal
    if (!signal) throw new CancelledRunError()
    try {
      const sidecar = lyricsSidecarPath(path)
      const response = await readUSB(sidecar, null, signal)
      if (signal.aborted) throw new CancelledRunError()
      if (!response) return { status: 'error', code: 'lyrics-read', message: 'USB unavailable while reading lyrics' }
      if (response.status !== 404) {
        if (!response.ok) {
          return {
            status: 'error',
            code: 'lyrics-read',
            message: `USB ${response.status} reading lyrics sidecar for ${path}`,
          }
        }
        const raw = new Uint8Array(await response.arrayBuffer())
        const text = decodeLyricsBytes(raw)
        const sizeHeader = Number(response.headers.get('content-length'))
        const bytes = Number.isFinite(sizeHeader) && sizeHeader > 0 ? sizeHeader : raw.length
        if (!text.trim()) return { status: 'absent', via: 'usb-sidecar', bytes }
        return {
          status: 'found',
          text,
          source: 'sidecar',
          via: 'usb-sidecar',
          bytes,
        }
      }
      const embedded: EmbeddedLyricsRead = await readEmbeddedLyrics({ path }, usbFetchFor(path, signal), signal)
      throwIfStopped(token)
      if (embedded.status === 'error') {
        return { status: 'error', code: 'lyrics-read', message: embedded.message }
      }
      if (embedded.status === 'absent') return { status: 'absent', via: 'usb-embedded' }
      return {
        status: 'found',
        text: embedded.text,
        source: 'embedded',
        via: 'usb-embedded',
        bytes: embedded.bytes,
      }
    } catch (error) {
      if (error instanceof CancelledRunError || stopRequested || signal.aborted) throw new CancelledRunError()
      return { status: 'error', code: 'lyrics-read', message: errorMessage(error) }
    }
  }

  if (hasHostMedia()) {
    try {
      const lyrics: LyricsText | null = await mediaLyrics(http, path)
      throwIfStopped(token)
      if (!lyrics) return { status: 'absent', via: 'host' }
      if (!lyrics.text.trim()) {
        return {
          status: 'absent',
          via: 'host',
          ...(lyrics.bytes !== undefined ? { bytes: lyrics.bytes } : {}),
          ...(lyrics.etag !== undefined ? { etag: lyrics.etag } : {}),
          ...(lyrics.mtime !== undefined ? { mtime: lyrics.mtime } : {}),
        }
      }
      return {
        status: 'found',
        text: lyrics.text,
        source: lyrics.source,
        via: 'host',
        ...(lyrics.bytes !== undefined ? { bytes: lyrics.bytes } : {}),
        ...(lyrics.etag !== undefined ? { etag: lyrics.etag } : {}),
        ...(lyrics.mtime !== undefined ? { mtime: lyrics.mtime } : {}),
      }
    } catch (error) {
      if (error instanceof CancelledRunError || stopRequested) throw new CancelledRunError()
      return { status: 'error', code: 'lyrics-read', message: errorMessage(error) }
    }
  }

  return {
    status: 'error',
    code: 'lyrics-unavailable',
    message: 'Media routes are unavailable, so lyrics could not be read.',
  }
}

function lyricsExtra(resolution: Exclude<LyricsResolution, LyricsError>): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = { via: resolution.via }
  if (resolution.status === 'found') extra.source = resolution.source
  if (resolution.bytes !== undefined) extra.bytes = resolution.bytes
  if (resolution.etag) extra.etag = resolution.etag
  if (resolution.mtime !== undefined && resolution.mtime !== null) extra.mtime = resolution.mtime
  return Object.keys(extra).length ? extra : undefined
}

function compactLimit(adapter: string): number {
  const known = (WAVE_COMPACT_LABELS as Readonly<Record<string, number>>)[adapter]
  return typeof known === 'number' && known > 0 ? known : WAVE_MAX_UNKNOWN_LABELS
}

function lyricLabelId(adapter: string, lyric: Extract<LyricTextState, { kind: 'confident' }>): number {
  const codes =
    adapter === 'mms-lid' ? MMS_LANGUAGE_CODES : adapter === 'voxlingua-lid' ? VOXLINGUA_LANGUAGE_CODES : null
  if (!codes) return 0
  const exact = codes.indexOf(lyric.code)
  if (exact >= 0) return exact
  if (lyric.language === 'ru') {
    const russian = codes.indexOf(adapter === 'mms-lid' ? 'rus' : 'ru')
    if (russian >= 0) return russian
  }
  const fallback = codes.indexOf(adapter === 'mms-lid' ? 'eng' : 'en')
  return fallback >= 0 ? fallback : 0
}

function applyLyricResults(
  path: string,
  sig: string,
  lyric: Extract<LyricTextState, { kind: 'confident' }>,
  fp: string,
  now: number,
): void {
  if (!localState) return
  for (const info of adapterPlan.lyricLid) {
    const current = lookupWaveResult(localState, path, info.id as WaveClassifierAdapterId, { currentSig: sig })
    if (current.status === 'ok' && current.result?.source === 'lyrics' && current.result.extra?.lyricsFp === fp) {
      continue
    }
    const labelId = lyricLabelId(info.id, lyric)
    const labels = compactWaveLabels([[labelId, 1]], compactLimit(info.id))
    try {
      localState = applyWaveLocalResult(localState, {
        path,
        sig,
        adapter: info.id as WaveClassifierAdapterId,
        state: 'ok',
        labels,
        confidence: 'high',
        source: 'lyrics',
        at: now,
        windows: 0,
        now,
        extra: { lyricsFp: fp, language: lyric.language, code: lyric.code },
      })
      sync.setState(localState)
    } catch {
      // A result from a custom adapter with an incompatible label table is ignored; others remain.
    }
  }
}

function applyUnknownLidResult(path: string, sig: string, info: AdapterInfo, now: number): void {
  if (!localState) return
  const current = lookupWaveResult(localState, path, info.id as WaveClassifierAdapterId, { currentSig: sig })
  if (hasCompletedResult(current) && current.result?.source !== 'lyrics') return
  try {
    localState = applyWaveLocalResult(localState, {
      path,
      sig,
      adapter: info.id as WaveClassifierAdapterId,
      state: 'unknown',
      labels: [],
      confidence: 'unknown',
      source: 'audio',
      at: now,
      windows: 0,
      now,
    })
    sync.setState(localState)
  } catch {
    // Ignore an adapter whose version cannot be represented; other results survive.
  }
}

/* --------------------------------------------------------- Audio decoding */

interface DecodedWindows {
  durationSec: number
  windowCount: number
  windowsByRate: Map<number, Float32Array[]>
}

function resampleLinear(samples: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate) return samples
  const ratio = dstRate / srcRate
  const length = Math.max(1, Math.round(samples.length * ratio))
  const out = new Float32Array(length)
  if (samples.length === 0) return out
  const last = samples.length - 1
  for (let i = 0; i < length; i++) {
    const pos = i / ratio
    const index = Math.floor(pos)
    const frac = pos - index
    const a = samples[Math.min(last, Math.max(0, index))] ?? 0
    const b = samples[Math.min(last, index + 1)] ?? a
    out[i] = a + (b - a) * frac
  }
  return out
}

async function decodeWaveWindows(buffer: ArrayBuffer, rates: readonly number[]): Promise<DecodedWindows> {
  const globals = globalThis as unknown as {
    AudioContext?: new () => AudioContext
    webkitAudioContext?: new () => AudioContext
    window?: { AudioContext?: new () => AudioContext; webkitAudioContext?: new () => AudioContext }
  }
  const AudioCtx =
    globals.AudioContext ??
    globals.webkitAudioContext ??
    globals.window?.AudioContext ??
    globals.window?.webkitAudioContext
  if (!AudioCtx) throw new TrackFailure('no-codec', 'Web Audio is unavailable')
  const ctx = new AudioCtx()
  let decoded: AudioBuffer
  try {
    try {
      decoded = await ctx.decodeAudioData(buffer)
    } catch (error) {
      throw new TrackFailure('no-codec', `Audio could not be decoded: ${errorMessage(error)}`)
    }
  } finally {
    void ctx.close().catch(() => undefined)
  }
  const duration = decoded.duration
  const windows = planClapWindows(duration, WAVE_INDEXING_WINDOW_SEC, WAVE_INDEXING_WINDOWS)
  if (!windows.length) throw new TrackFailure('no-audio', 'Track has zero duration')
  const srcRate = decoded.sampleRate
  const channels = decoded.numberOfChannels
  const channelData: Float32Array[] = []
  for (let ch = 0; ch < channels; ch++) channelData.push(decoded.getChannelData(ch))
  const monoWindows: Float32Array[] = []
  for (const win of windows) {
    const startSample = Math.max(0, Math.floor(win.offsetSec * srcRate))
    const sampleCount = Math.min(decoded.length - startSample, Math.max(1, Math.floor(win.durationSec * srcRate)))
    if (sampleCount <= 0) continue
    const mono = new Float32Array(sampleCount)
    for (const data of channelData) {
      for (let i = 0; i < sampleCount; i++) mono[i] = (mono[i] ?? 0) + (data[startSample + i] ?? 0)
    }
    if (channels > 1) {
      const inv = 1 / channels
      for (let i = 0; i < sampleCount; i++) mono[i] = (mono[i] ?? 0) * inv
    }
    monoWindows.push(mono)
  }
  // Drop references to the full decoded audio before running models.
  channelData.length = 0
  if (!monoWindows.length) throw new TrackFailure('no-audio', 'No audio windows decoded')

  const windowsByRate = new Map<number, Float32Array[]>()
  const uniqueRates = [...new Set(rates.filter((rate) => Number.isFinite(rate) && rate > 0))]
  let sourceKept = false
  for (const rate of uniqueRates) {
    if (rate === srcRate) {
      windowsByRate.set(rate, [...monoWindows])
      sourceKept = true
    } else {
      windowsByRate.set(
        rate,
        monoWindows.map((samples) => resampleLinear(samples, srcRate, rate)),
      )
    }
  }
  if (!sourceKept) for (const samples of monoWindows) samples.fill(0)
  const windowCount = monoWindows.length
  monoWindows.length = 0
  return { durationSec: duration, windowCount, windowsByRate }
}

function windowForAdapter(
  windowsByRate: Map<number, Float32Array[]>,
  info: AdapterInfo,
  index: number,
): Float32Array | null {
  const windows = windowsByRate.get(info.processor.samplingRate)
  const samples = windows?.[index]
  if (!samples) return null
  const maxSamples = Math.floor(info.processor.samplingRate * info.processor.maxSeconds)
  if (maxSamples > 0 && samples.length > maxSamples) return samples.subarray(0, maxSamples)
  return samples
}

function releaseWindows(windowsByRate: Map<number, Float32Array[]>): void {
  const seen = new Set<Float32Array>()
  for (const windows of windowsByRate.values()) {
    for (const samples of windows) {
      if (seen.has(samples)) continue
      seen.add(samples)
      samples.fill(0)
    }
    windows.length = 0
  }
  windowsByRate.clear()
}

/* -------------------------------------------------------- Adapter results */

interface AggregatedResult {
  state: 'ok' | 'unknown'
  labels: [number, number][]
  confidence: WaveConfidence
}

function aggregateCompactResults(adapter: string, results: readonly WaveCompactResult[]): AggregatedResult {
  if (!results.length) return { state: 'unknown', labels: [], confidence: 'unknown' }
  const sums = new Map<number, number>()
  for (const result of results) {
    for (const [labelId, score] of result.labels) {
      sums.set(labelId, (sums.get(labelId) ?? 0) + score)
    }
  }
  const averaged = [...sums.entries()]
    .map(([labelId, sum]) => [labelId, sum / results.length] as [number, number])
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
  const limit = compactLimit(adapter)
  const trimmed = averaged.slice(0, limit)
  if (!trimmed.length) return { state: 'unknown', labels: [], confidence: 'unknown' }
  const top = trimmed[0]?.[1] ?? 0
  const confidence: WaveConfidence =
    top >= WAVE_CLASSIFIER_THRESHOLDS.signalHigh
      ? 'high'
      : top >= WAVE_CLASSIFIER_THRESHOLDS.signalMedium
        ? 'medium'
        : 'low'
  const quantized = compactWaveLabels(trimmed, limit).map(([id, score]) => [id, score] as [number, number])
  return { state: 'ok', labels: quantized, confidence }
}

function applyAggregatedAudioResult(
  info: AdapterInfo,
  compacts: readonly WaveCompactResult[],
  path: string,
  sig: string,
  now: number,
): void {
  if (!localState) return
  const aggregated = aggregateCompactResults(info.id, compacts)
  const extra: Record<string, unknown> = {}
  if (info.id === 'ast-audioset') {
    try {
      extra.vocalWindows = selectLidWindowIndexes(compacts, null)
    } catch {
      extra.vocalWindows = []
    }
  }
  localState = applyWaveLocalResult(localState, {
    path,
    sig,
    adapter: info.id as WaveClassifierAdapterId,
    state: aggregated.state,
    labels: aggregated.labels,
    confidence: aggregated.confidence,
    source: 'audio',
    at: now,
    windows: compacts.length,
    now,
    ...(Object.keys(extra).length ? { extra } : {}),
  })
  sync.setState(localState)
}

function recordPathError(
  path: string,
  target: { adapter?: string; lyrics?: boolean },
  code: string,
  message: string,
  now: number,
): void {
  if (!localState) return
  try {
    localState = setWaveLocalError(localState, {
      path,
      ...(target.adapter ? { adapter: target.adapter as WaveClassifierAdapterId } : { key: WAVE_LYRICS_KEY }),
      code: safeCode(code),
      message: safeMessage(message),
      at: now,
      now,
    })
    sync.setState(localState)
  } catch {
    // An invalid adapter id never breaks the rest of the queue.
  }
}

function storedAstVocalWindows(path: string, sig: string, windowCount: number): number[] {
  if (!localState) return []
  const lookup = lookupWaveResult(localState, path, 'ast-audioset', { currentSig: sig })
  if (!hasCompletedResult(lookup) || !lookup.result) return []
  const stored = lookup.result.extra?.vocalWindows
  if (Array.isArray(stored)) {
    return stored
      .filter((value): value is number => Number.isInteger(value) && value >= 0 && value < windowCount)
      .filter((value, index, list) => list.indexOf(value) === index)
  }
  const scores = new Map<number, number>()
  for (const [labelId, score] of lookup.result.labels) scores.set(labelId, score / 10_000)
  let maxVocal = 0
  for (const id of [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 254, 255,
  ]) {
    maxVocal = Math.max(maxVocal, scores.get(id) ?? 0)
  }
  const silence = scores.get(500) ?? 0
  if (silence >= WAVE_CLASSIFIER_THRESHOLDS.astSilence) return []
  if (maxVocal < WAVE_CLASSIFIER_THRESHOLDS.astVocalHigh) return []
  return Array.from({ length: windowCount }, (_, index) => index)
}

async function ensureAdapterLoaded(info: AdapterInfo, token: number): Promise<void> {
  const handle = getWaveAdapter(info.id as WaveClassifierAdapterId)
  if (handle.isLoaded()) {
    loadedAdapters.add(info.id)
    updateModelProgress()
    return
  }
  waveIndexingState.status = 'loading-models'
  updateModelProgress()
  await handle.load()
  throwIfStopped(token)
  loadedAdapters.add(info.id)
  updateModelProgress()
  waveIndexingState.status = 'indexing'
}

interface AdapterRun {
  compacts: WaveCompactResult[]
  error?: string
}

async function runAdapterOnWindows(
  info: AdapterInfo,
  indexes: readonly number[],
  windowsByRate: Map<number, Float32Array[]>,
  token: number,
): Promise<AdapterRun> {
  await ensureAdapterLoaded(info, token)
  const handle = getWaveAdapter(info.id as WaveClassifierAdapterId)
  const compacts: WaveCompactResult[] = []
  for (const index of indexes) {
    throwIfStopped(token)
    const samples = windowForAdapter(windowsByRate, info, index)
    if (!samples) return { compacts, error: `Audio window ${index} is unavailable` }
    try {
      const result = await handle.run(samples, index)
      compacts.push(result)
    } catch (error) {
      return { compacts, error: errorMessage(error) }
    }
  }
  return { compacts }
}

/* ----------------------------------------------------------- Track work */

async function waitForYieldGate(token: number): Promise<void> {
  for (;;) {
    throwIfStopped(token)
    let reason: WaveYieldReason | null = null
    try {
      if (await yieldProbes.playbackActive()) reason = 'playback'
      else if (await yieldProbes.clapBusy()) reason = 'clap'
    } catch {
      reason = null
    }
    throwIfStopped(token)
    if (!reason) {
      waveIndexingState.waitingFor = null
      return
    }
    waveIndexingState.waitingFor = reason
    await new Promise<void>((resolve) => setTimeout(resolve, yieldProbes.pollMs))
  }
}

function titleOf(track: LibraryTrack): string {
  return [track.artist, track.title].filter(Boolean).join(' — ') || track.title
}

async function processTrack(track: LibraryTrack, token: number, assessment: TrackAssessment): Promise<void> {
  if (!localState) return
  const path = track.path as string
  const sig = makeWaveFileSignature(track.durationMs, track.addedAt)
  const now = Date.now()
  let lyricsFailed = false

  if (assessment.needLyrics) {
    const existingPending = localState.pending.get(path)
    const existingCard = localState.card.snapshot.tracks.get(path)
    const audioChanged =
      (existingPending !== undefined && existingPending.sig !== sig && existingPending.lyrics !== undefined) ||
      (existingCard !== undefined && existingCard.sig !== sig && existingCard.lyrics !== undefined)
    const force = forceLyricsPaths.has(path) || audioChanged
    const resolved = await resolveLyrics(track, force, token)
    throwIfStopped(token)
    if (resolved.status === 'error') {
      lyricsFailed = true
      recordPathError(path, { lyrics: true }, resolved.code, resolved.message, now)
    } else {
      const text = resolved.status === 'found' ? resolved.text : null
      const detected = detectLyricLanguage(text)
      const state = detected.kind
      const fp = waveLyricsFingerprint(text)
      const extra = lyricsExtra(resolved)
      const previous = lookupWaveLyrics(localState, path, { currentSig: sig })
      const same =
        previous.status === 'ok' &&
        previous.check !== undefined &&
        previous.check.fp === fp &&
        previous.check.state === state &&
        jsonEqual(previous.check.extra, extra)
      if (!same) {
        localState = applyWaveLocalLyrics(localState, {
          path,
          sig,
          fp,
          state,
          at: now,
          now,
          ...(extra ? { extra } : {}),
        })
        sync.setState(localState)
      } else if (previous.status === 'error') {
        localState = clearWaveLocalError(localState, { path, key: WAVE_LYRICS_KEY })
        sync.setState(localState)
      }
      forceLyricsPaths.delete(path)
      if (detected.kind === 'confident') {
        applyLyricResults(path, sig, detected, fp, now)
      } else if (detected.kind === 'ambiguous' && adapterPlan.lid) {
        const lookup = lookupWaveResult(localState, path, adapterPlan.lid.id as WaveClassifierAdapterId, {
          currentSig: sig,
        })
        if (lookup.status === 'none' || (lookup.result?.source === 'lyrics' && lookup.status !== 'error')) {
          applyUnknownLidResult(path, sig, adapterPlan.lid, now)
        }
      }
    }
  }

  const updateCheck = getLyricsCheck(path, sig)
  if (!lyricsFailed && adapterPlan.lid && updateCheck?.state === 'ambiguous') {
    const lookup = lookupWaveResult(localState, path, adapterPlan.lid.id as WaveClassifierAdapterId, {
      currentSig: sig,
    })
    if (lookup.status === 'none' || (lookup.result?.source === 'lyrics' && lookup.status !== 'error')) {
      applyUnknownLidResult(path, sig, adapterPlan.lid, now)
    }
  }
  const missingEvery = adapterPlan.every.filter(
    (info) =>
      lookupWaveResult(localState as WaveLocalState, path, info.id as WaveClassifierAdapterId, { currentSig: sig })
        .status === 'none',
  )
  const check = getLyricsCheck(path, sig)
  let needAudioLid = false
  if (!lyricsFailed && adapterPlan.lid && check?.state === 'absent') {
    const lookup = lookupWaveResult(localState, path, adapterPlan.lid.id as WaveClassifierAdapterId, {
      currentSig: sig,
    })
    needAudioLid = lookup.status === 'none' || (hasCompletedResult(lookup) && lookup.result?.source === 'lyrics')
  }
  if (!missingEvery.length && !needAudioLid) return

  await waitForYieldGate(token)
  throwIfStopped(token)

  const reader = new ClapAudioReader()
  currentReader = reader
  let windowsByRate: Map<number, Float32Array[]> | null = null
  const adaptersNeedingAudio = [...missingEvery, ...(needAudioLid && adapterPlan.lid ? [adapterPlan.lid] : [])]
  try {
    let audioBytes: ArrayBuffer
    try {
      audioBytes = await reader.read(path)
    } catch (error) {
      if (stopRequested || token !== runToken) throw new CancelledRunError()
      if (error instanceof ClapConnectionError) throw new UsbPausedError()
      const message = `Could not read ${path}: ${errorMessage(error)}`
      for (const info of adaptersNeedingAudio) {
        recordPathError(path, { adapter: info.id }, 'read-error', message, now)
      }
      return
    }
    throwIfStopped(token)

    const rates = adaptersNeedingAudio.map((info) => info.processor.samplingRate)
    let decoded: DecodedWindows
    try {
      decoded = await decodeWaveWindows(audioBytes, rates)
    } catch (error) {
      if (error instanceof TrackFailure) {
        for (const info of adaptersNeedingAudio) {
          recordPathError(path, { adapter: info.id }, error.code, error.message, now)
        }
        return
      }
      throw error
    }
    windowsByRate = decoded.windowsByRate
    const windows = windowsByRate
    throwIfStopped(token)

    let astCompacts: WaveCompactResult[] | null = null
    let astFailed = false
    for (const info of missingEvery) {
      throwIfStopped(token)
      const indexes = Array.from({ length: decoded.windowCount }, (_, index) => index)
      let run: AdapterRun
      try {
        run = await runAdapterOnWindows(info, indexes, windows, token)
      } catch (error) {
        if (error instanceof CancelledRunError || stopRequested) throw error
        run = { compacts: [], error: errorMessage(error) }
      }
      waveIndexingState.status = 'indexing'
      if (run.error) {
        if (info.id === 'ast-audioset') astFailed = true
        recordPathError(path, { adapter: info.id }, 'adapter-failed', run.error, now)
        continue
      }
      if (info.id === 'ast-audioset') astCompacts = run.compacts
      try {
        applyAggregatedAudioResult(info, run.compacts, path, sig, now)
      } catch (error) {
        recordPathError(path, { adapter: info.id }, 'result-invalid', errorMessage(error), now)
      }
    }

    if (needAudioLid && adapterPlan.lid && !lyricsFailed && !astFailed) {
      const lidInfo = adapterPlan.lid
      let indexes: number[]
      if (astCompacts) {
        try {
          indexes = selectLidWindowIndexes(astCompacts, null)
        } catch {
          indexes = []
        }
      } else {
        indexes = storedAstVocalWindows(path, sig, decoded.windowCount)
      }
      indexes = indexes.filter(
        (value, index, list) => value >= 0 && value < decoded.windowCount && list.indexOf(value) === index,
      )
      if (!indexes.length) {
        applyUnknownLidResult(path, sig, lidInfo, now)
      } else {
        let run: AdapterRun
        try {
          run = await runAdapterOnWindows(lidInfo, indexes, windows, token)
        } catch (error) {
          if (error instanceof CancelledRunError || stopRequested) throw error
          run = { compacts: [], error: errorMessage(error) }
        }
        waveIndexingState.status = 'indexing'
        if (run.error) {
          recordPathError(path, { adapter: lidInfo.id }, 'adapter-failed', run.error, now)
        } else {
          try {
            applyAggregatedAudioResult(lidInfo, run.compacts, path, sig, now)
          } catch (error) {
            recordPathError(path, { adapter: lidInfo.id }, 'result-invalid', errorMessage(error), now)
          }
        }
      }
    }
  } finally {
    if (windowsByRate) releaseWindows(windowsByRate)
    if (currentReader === reader) currentReader = null
  }
}

/* ------------------------------------------------------- Run orchestration */

interface CardScanStateLike {
  phase: string
  deviceId: string
  cardId: string
}

function handleCardScanState(next: CardScanStateLike): void {
  const key = next.deviceId && next.cardId ? `${next.deviceId}|${next.cardId}` : next.deviceId || next.cardId || ''
  let cardChanged = false
  if (key) {
    if (!lastCardKey) lastCardKey = key
    else if (key !== lastCardKey) {
      lastCardKey = key
      cardChanged = true
      cardRestartPending = true
      // A different card cancels the current run; progress already made stays local.
      stopRequested = true
      runController?.abort()
      currentReader?.cancel()
      runController = null
    }
  }
  if (next.phase === 'ready' && (cardChanged || lastScanPhase !== 'ready')) {
    if (cardChanged) cardRestartPending = false
    requestLyricsRecheck()
    if (waveIndexingState.enabled && !userPaused) scheduleAutoIndexCheck(800)
  }
  lastScanPhase = next.phase
}

let cardBridgeStarted = false

function ensureBridge(): void {
  if (bridgeReady) return
  bridgeReady = true
  watch(
    () => tracks.value,
    () => {
      if (localState) recomputeStats()
      if (waveIndexingState.enabled && !userPaused) scheduleAutoIndexCheck(AUTO_START_DELAY_MS)
    },
    { flush: 'post' },
  )
  if (!cardBridgeStarted) {
    cardBridgeStarted = true
    void import('../cardmode/client')
      .then((client) => {
        if (typeof client.onCardScanState === 'function') client.onCardScanState(handleCardScanState)
      })
      .catch(() => undefined)
  }
}

function markCurrentTracksForLyricsRecheck(): void {
  for (const track of collectTracks()) if (track.path) forceLyricsPaths.add(track.path)
}

function requestLyricsRecheck(): void {
  // Remember the request even if the library arrives after the scan signal.
  forceLyricsRecheckPending = true
  markCurrentTracksForLyricsRecheck()
}

/** Wake the Wave indexer when a library/status watcher notices new work. */
export function notifyWaveLibraryChanged(): void {
  if (waveIndexingState.enabled && !userPaused) scheduleAutoIndexCheck(AUTO_START_DELAY_MS)
}

function scheduleAutoIndexCheck(delayMs = AUTO_START_DELAY_MS): void {
  ensureBridge()
  if (!waveIndexingState.enabled || userPaused) return
  // A missing/broken package is retried explicitly, not by a timer loop.
  if (packageUnavailable) return
  if (runPromise !== null) {
    rescheduleAfterRun = true
    return
  }
  if (autoIndexTimer) clearTimeout(autoIndexTimer)
  autoIndexTimer = setTimeout(() => {
    autoIndexTimer = null
    if (!waveIndexingState.enabled || userPaused) return
    if (runPromise !== null) {
      rescheduleAfterRun = true
      return
    }
    void startWaveIndexing('missing').catch(() => undefined)
  }, delayMs)
}

async function refreshAdapterPlanQuietly(): Promise<void> {
  try {
    const status = await waveModelsStatus()
    if (!status.available) return
    packageUnavailable = false
    const next = buildAdapterPlan({
      models: status.models,
      defaultLidAdapter: status.defaultLidAdapter ?? null,
    })
    if (next.signature !== adapterPlan.signature) loadedAdapters.clear()
    adapterPlan = next
    waveIndexingState.downloadBytes = next.downloadBytes
    updateModelProgress()
  } catch {
    // The size and plan fallback stay visible until the package can be read.
  }
}

/** Restore the local Wave index and schedule the automatic pass when enabled. */
export async function restoreWaveIndexing(): Promise<void> {
  ensureBridge()
  waveIndexingState.enabled = readEnabledPref()
  const ok = await hydrateWaveIndexing()
  if (!ok) return
  await refreshAdapterPlanQuietly()
  recomputeStats()
  if (waveIndexingState.enabled && !userPaused) scheduleAutoIndexCheck(500)
}

export function hydrateWaveIndexing(): Promise<boolean> {
  ensureBridge()
  if (!hydratePromise) {
    const attempt: Promise<boolean> = (async () => {
      const result = await sync.load()
      if (!result.ok || !result.state) {
        waveIndexingState.status = 'error'
        setIndexingError(result.error || 'Wave local storage is unavailable')
        return false
      }
      localState = result.state
      recomputeStats()
      // An empty local record carries no classifier data: skip the revision
      // bump so My Wave does not re-roll its preview or queued tail for nothing.
      if (localState.card.snapshot.tracks.size > 0 || localState.pending.size > 0) notifyWaveIndexChanged()
      return true
    })().then((ok) => {
      if (!ok && hydratePromise === attempt) hydratePromise = null
      return ok
    })
    hydratePromise = attempt
  }
  return hydratePromise
}

async function persistLocalProgress(): Promise<boolean> {
  trackBatchCount = 0
  if (!localState) return false
  sync.setState(localState)
  persistChain = persistChain.then(
    () => sync.persist(),
    () => sync.persist(),
  )
  const saved = await persistChain
  // Hydration and committed batches wake the preview only after the batch.
  notifyWaveIndexChanged()
  return saved
}

async function maybeBatchPersist(force: boolean): Promise<void> {
  trackBatchCount++
  if (!force && trackBatchCount < WAVE_PERSIST_BATCH_SIZE) return
  await persistLocalProgress()
}

function hasHostSync(): boolean {
  return cardTransport() !== null && !isUsbConnected()
}

async function syncProgressToHost(): Promise<void> {
  if (!hasHostSync() || !localState || cardRestartPending) return
  try {
    await persistLocalProgress()
    await sync.sync(localState)
    const latest = sync.getState()
    if (latest) {
      localState = latest
      notifyWaveIndexChanged()
    }
  } catch {
    // Network sync failures never fail indexing; local progress is kept.
  }
}

function clearAutoTimer(): void {
  if (!autoIndexTimer) return
  clearTimeout(autoIndexTimer)
  autoIndexTimer = null
}

function clearLocalErrors(): boolean {
  if (!localState || localState.errors.size === 0) return false
  localState = { ...localState, errors: new Map() }
  sync.setState(localState)
  return true
}

async function runLoop(token: number): Promise<void> {
  const hydrated = await hydrateWaveIndexing()
  if (!hydrated) return
  if (!localState) return
  const ok = await ensureAdapterPlan()
  if (!ok) return
  throwIfStopped(token)
  if (waveIndexingState.enabled && hasHostSync()) {
    try {
      await sync.sync(localState)
      const latest = sync.getState()
      if (latest) {
        localState = latest
        notifyWaveIndexChanged()
      }
    } catch {
      // Keep local progress when the card map cannot be reached.
    }
  }
  throwIfStopped(token)

  if (forceLyricsRecheckPending) {
    forceLyricsRecheckPending = false
    markCurrentTracksForLyricsRecheck()
  }

  const allTracks = collectTracks()
  const candidates: LibraryTrack[] = []
  let complete = 0
  let failed = 0
  let remaining = 0
  for (const track of allTracks) {
    const assessment = assessTrack(track)
    if (!assessment) continue
    if (assessment.complete) complete++
    else if (assessment.failed) failed++
    else {
      remaining++
      candidates.push(track)
    }
  }
  waveIndexingState.total = allTracks.length
  waveIndexingState.complete = complete
  waveIndexingState.failed = failed
  waveIndexingState.remaining = remaining
  updatePercent()
  if (!candidates.length) {
    waveIndexingState.status = 'done'
    await maybeBatchPersist(true)
    return
  }

  waveIndexingState.status = 'indexing'
  clearIndexingError()
  waveIndexingState.sessionProcessed = 0
  waveIndexingState.avgSecondsPerTrack = 0
  const startedAt = performance.now()
  let processedThisRun = 0

  for (const track of candidates) {
    throwIfStopped(token)
    await waitForYieldGate(token)
    throwIfStopped(token)
    const path = track.path as string
    waveIndexingState.currentPath = path
    waveIndexingState.currentTitle = titleOf(track)
    let stopped = false
    try {
      const before = assessTrack(track) ?? { complete: false, failed: false, needProcess: true, needLyrics: false }
      await processTrack(track, token, before)
    } catch (error) {
      if (error instanceof CancelledRunError || stopRequested) {
        stopped = true
      } else if (error instanceof UsbPausedError) {
        userPaused = true
        stopRequested = true
        setIndexingError('USB connection lost. Reconnect and resume indexing.')
        stopped = true
      } else {
        setIndexingError(errorMessage(error))
        recordPathError(
          path,
          { adapter: adapterPlan.every[0]?.id ?? 'ast-audioset' },
          'track-failed',
          errorMessage(error),
          Date.now(),
        )
      }
    }
    waveIndexingState.currentPath = ''
    waveIndexingState.currentTitle = ''
    if (stopped) break

    const after = assessTrack(track)
    if (after?.complete) {
      waveIndexingState.complete++
      if (waveIndexingState.remaining > 0) waveIndexingState.remaining--
    } else if (after?.failed) {
      waveIndexingState.failed++
      if (waveIndexingState.remaining > 0) waveIndexingState.remaining--
    }
    updatePercent()
    processedThisRun++
    waveIndexingState.sessionProcessed = processedThisRun
    const elapsed = performance.now() - startedAt
    if (processedThisRun > 0) {
      waveIndexingState.avgSecondsPerTrack = Number((elapsed / processedThisRun / 1000).toFixed(1))
    }
    await maybeBatchPersist(false)
  }

  await persistLocalProgress()
  if (!stopRequested && !cardRestartPending) await syncProgressToHost()
  recomputeStats()
}

function launchRun(): Promise<void> {
  const token = ++runToken
  runController = new AbortController()
  stopRequested = false
  waveIndexingState.waitingFor = null
  const run = runLoop(token)
    .catch((error: unknown) => {
      if (error instanceof CancelledRunError) return
      waveIndexingState.status = 'error'
      setIndexingError(errorMessage(error))
    })
    .finally(() => {
      if (runPromise === run) runPromise = null
      if (currentReader) {
        currentReader.cancel()
        currentReader = null
      }
      runController = null
      waveIndexingState.currentPath = ''
      waveIndexingState.currentTitle = ''
      waveIndexingState.waitingFor = null
      if (userPaused) waveIndexingState.status = 'paused'
      else if (!waveIndexingState.enabled) waveIndexingState.status = 'idle'
      else if (stopRequested) waveIndexingState.status = 'idle'
      else if (waveIndexingState.status !== 'error') waveIndexingState.status = 'done'
      if (cardRestartPending && waveIndexingState.enabled && !userPaused && lastScanPhase === 'ready') {
        cardRestartPending = false
        scheduleAutoIndexCheck(500)
      } else if (rescheduleAfterRun && waveIndexingState.enabled && !userPaused) {
        rescheduleAfterRun = false
        scheduleAutoIndexCheck(500)
      } else {
        rescheduleAfterRun = false
      }
    })
  runPromise = run
  return run
}

/** Start or resume one background pass over the library (missing tasks only). */
export async function startWaveIndexing(mode: 'missing' | 'refresh' = 'missing'): Promise<void> {
  if (!waveIndexingState.enabled) return
  ensureBridge()
  const previousRun = runPromise
  if (previousRun !== null) {
    if (!stopRequested) return previousRun
    await previousRun.catch(() => undefined)
  }
  if (mode === 'refresh') requestLyricsRecheck()
  packageUnavailable = false
  userPaused = false
  cardRestartPending = false
  clearAutoTimer()
  return launchRun()
}

/** Stop the current pass; progress is committed and the same track resumes later. */
export function pauseWaveIndexing(): void {
  userPaused = true
  stopRequested = true
  cardRestartPending = false
  rescheduleAfterRun = false
  clearAutoTimer()
  runController?.abort()
  currentReader?.cancel()
  waveIndexingState.waitingFor = null
  waveIndexingState.status = 'paused'
  if (runPromise === null) void persistLocalProgress()
}

/** Turn Wave background indexing (and the model download consent) on or off. */
export function setWaveIndexingEnabled(enabled: boolean): void {
  waveIndexingState.enabled = enabled
  writeEnabledPref(enabled)
  if (enabled) {
    userPaused = false
    stopRequested = false
    clearAutoTimer()
    ensureBridge()
    void hydrateWaveIndexing()
      .then((ok) => {
        if (!ok || !waveIndexingState.enabled) return
        return startWaveIndexing('missing')
      })
      .catch(() => undefined)
    return
  }
  userPaused = false
  stopRequested = true
  cardRestartPending = false
  rescheduleAfterRun = false
  clearAutoTimer()
  runController?.abort()
  currentReader?.cancel()
  waveIndexingState.waitingFor = null
  if (runPromise === null) waveIndexingState.status = 'idle'
  loadedAdapters.clear()
  updateModelProgress()
  void disposeWaveModels().catch(() => undefined)
}

/** Clear temporary failures and schedule the affected tracks again. */
export async function retryFailedWaveIndexing(): Promise<void> {
  if (!waveIndexingState.enabled) return
  const ok = await hydrateWaveIndexing()
  if (!ok) return
  if (clearLocalErrors()) await persistLocalProgress()
  await startWaveIndexing('missing')
}

/**
 * Recheck the library without discarding valid results: sidecar/embedded
 * lyrics are read again (changes replace lyric-derived results by hash), and
 * any task missing for the current registry version is run.
 */
export async function rescanWaveIndexing(): Promise<void> {
  if (!waveIndexingState.enabled) return
  const ok = await hydrateWaveIndexing()
  if (!ok) return
  if (clearLocalErrors()) await persistLocalProgress()
  requestLyricsRecheck()
  if (runPromise !== null) {
    rescheduleAfterRun = true
    return
  }
  userPaused = false
  stopRequested = false
  await startWaveIndexing('missing')
}

export function isWaveIndexingEnabled(): boolean {
  return waveIndexingState.enabled
}
