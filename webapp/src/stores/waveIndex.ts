/**
 * Compact Wave classification index: schema validation, local IndexedDB state
 * and merge rules.
 *
 * Two closely related formats exist, just like the CLAP index:
 *  - Player map (`format: "wave-index"`, version 1, key `wave-index-v1` in
 *    the local store): the compact shared JSON at
 *    `.fiio-disc-host/wave-index.json` on the TF card.
 *  - Local record (`format: "wave-store"`, version 1, IndexedDB key
 *    `wave-index-v1`): the last confirmed player snapshot + strong ETag,
 *    pending local results/lyric checks and temporary local errors.
 *
 * The shared map keeps only what My Wave needs and never stores lyric text,
 * audio bytes or raw vectors:
 *  - an adapter versions table (`adapters`: adapter id -> revision metadata);
 *  - per track path: audio signature, optional lyric check fingerprint/state
 *    and per adapter labels with quantized scores (0..10000), confidence and
 *    source (`audio` or `lyrics`).
 *
 * Missing adapter entry = no result; `state: "unknown"` = a completed unknown
 * result; a temporary error lives only in the local record and is returned by
 * `lookupWaveResult` as `"error"`. Unknown compatible blocks and unknown
 * adapters in a valid v1 map are preserved; a map with an unknown format or
 * version is rejected as a whole and must never be overwritten.
 */
import type { WaveConfidence } from '../domain/waveFeatures'
import {
  WAVE_ADAPTERS,
  WAVE_COMPACT_LABELS,
  type WaveClassifierAdapterId,
  type WaveModelDtype,
} from '../domain/waveClassifiers'

export const WAVE_INDEX_FORMAT = 'wave-index'
export const WAVE_INDEX_VERSION = 1
export const WAVE_STORE_FORMAT = 'wave-store'
export const WAVE_STORE_VERSION = 1
export const WAVE_STORE_KEY = 'wave-index-v1'
export const WAVE_LYRICS_KEY = 'lyrics'
export const WAVE_SCORE_SCALE = 10_000
export const WAVE_MAX_UNKNOWN_LABELS = 16

export type WaveResultState = 'ok' | 'unknown'
export type WaveResultSource = 'audio' | 'lyrics'
export type WaveLyricsState = 'absent' | 'ambiguous' | 'confident'

export type WaveLabelScore = [labelId: number, score: number]

export interface WaveAdapterVersion {
  adapterRevision: number
  modelRevision: string
  processorRevision: string
  dtype: WaveModelDtype
  labelCount: number
  extra?: Record<string, unknown>
}

export interface WaveAdapterResult {
  state: WaveResultState
  /** Label ids of the adapter and quantized scores (integer 0..10000, descending). */
  labels: WaveLabelScore[]
  confidence: WaveConfidence
  source: WaveResultSource
  at: number
  windows?: number
  extra?: Record<string, unknown>
}

export interface WaveLyricsCheck {
  /** Fingerprint of lyric text (never the text itself). */
  fp: string
  state: WaveLyricsState
  at: number
  extra?: Record<string, unknown>
}

export interface WaveTrackRecord {
  sig: string
  at: number
  lyrics?: WaveLyricsCheck
  results: Map<string, WaveAdapterResult>
  extra?: Record<string, unknown>
}

export interface WaveIndexSnapshot {
  adapters: Map<string, WaveAdapterVersion>
  tracks: Map<string, WaveTrackRecord>
  extra?: Record<string, unknown>
}

export interface WaveAdapterVersionWire {
  adapterRevision: number
  modelRevision: string
  processorRevision: string
  dtype: WaveModelDtype
  labelCount: number
  [key: string]: unknown
}

export interface WaveAdapterResultWire {
  state: WaveResultState
  labels: WaveLabelScore[]
  confidence: WaveConfidence
  source: WaveResultSource
  at: number
  windows?: number
  [key: string]: unknown
}

export interface WaveLyricsWire {
  fp: string
  state: WaveLyricsState
  at: number
  [key: string]: unknown
}

export interface WaveTrackWire {
  sig: string
  at: number
  lyrics?: WaveLyricsWire
  results?: Record<string, WaveAdapterResultWire>
  [key: string]: unknown
}

export interface WaveIndexMapV1 {
  format: typeof WAVE_INDEX_FORMAT
  version: typeof WAVE_INDEX_VERSION
  adapters: Record<string, WaveAdapterVersionWire>
  tracks: Record<string, WaveTrackWire>
  [key: string]: unknown
}

export type WaveDecodeResult<T> =
  | { ok: true; value: T }
  | {
      ok: false
      error: string
      /** A rejected snapshot must never be overwritten automatically. */
      preserve: true
    }

export interface WaveTemporaryError {
  code: string
  message: string
  at: number
}

export interface WavePendingResult extends WaveAdapterResult {
  /** Adapter version key used when the pending result was computed. */
  ver: string
}

export interface WavePendingTrack {
  sig: string
  at: number
  lyrics?: WaveLyricsCheck
  results: Map<string, WavePendingResult>
}

export interface WaveLocalState {
  card: {
    etag: string | null
    snapshot: WaveIndexSnapshot
  }
  pending: Map<string, WavePendingTrack>
  errors: Map<string, Map<string, WaveTemporaryError>>
}

export interface WavePendingResultWire extends WaveAdapterResultWire {
  ver: string
}

export interface WavePendingTrackWire {
  sig: string
  at: number
  lyrics?: WaveLyricsWire
  results?: Record<string, WavePendingResultWire>
}

export interface WaveLocalRecordWire {
  format: typeof WAVE_STORE_FORMAT
  version: typeof WAVE_STORE_VERSION
  cardEtag: string | null
  card: WaveIndexMapV1
  pending: Record<string, WavePendingTrackWire>
  errors?: Record<string, Record<string, WaveTemporaryError>>
}

export interface WaveLocalStoreIO {
  get(key: string): Promise<unknown>
  /** Resolves to `false` or rejects when the value was not reliably saved. */
  set(key: string, value: unknown): Promise<boolean>
  delete(key: string): Promise<unknown>
}

export interface WaveLoadResult {
  ok: boolean
  state?: WaveLocalState
  source?: 'store' | 'empty'
  error?: string
  preserve?: true
  ioError?: boolean
}

export interface WavePutPlan {
  snapshot: WaveIndexSnapshot
  body: string
  ifMatch: string | null
  ifNoneMatch: string | null
}

export interface WaveServerResponse {
  etag: string | null
  snapshot: WaveIndexSnapshot | null
}

export type WaveCurrentSignatures = ReadonlyMap<string, string> | Readonly<Record<string, string>>

export interface WaveMergeConflict {
  kind: 'signature' | 'adapter' | 'lyrics' | 'version'
  path: string
  adapter?: string
  reason?: 'sig-mismatch' | 'older' | 'tie' | 'server-newer' | 'stale-version' | 'lyrics-priority'
}

export interface WaveServerMergeResult {
  state: WaveLocalState
  working: WaveIndexSnapshot
  conflicts: WaveMergeConflict[]
  needsPut: boolean
}

export interface WaveLocalResultChange {
  path: string
  sig: string
  adapter: WaveClassifierAdapterId
  state: WaveResultState
  labels: readonly (readonly [number, number])[]
  confidence: WaveConfidence
  source: WaveResultSource
  at?: number
  windows?: number
  /** Version the result was computed with; defaults to the current adapter descriptor. */
  version?: WaveAdapterVersion
  now?: number
  /** Extra metadata stored with the result (for example vocal window indexes). */
  extra?: Record<string, unknown>
}

export interface WaveLocalLyricsChange {
  path: string
  sig: string
  fp: string
  state: WaveLyricsState
  at?: number
  now?: number
  /** Metadata about where the lyrics came from (never lyric text). */
  extra?: Record<string, unknown>
}

export interface WaveLocalErrorChange {
  path: string
  adapter?: WaveClassifierAdapterId
  key?: typeof WAVE_LYRICS_KEY
  code: string
  message: string
  at?: number
  now?: number
}

export type WaveLookupStatus = 'none' | 'ok' | 'unknown' | 'error'

export interface WaveLookupResult {
  status: WaveLookupStatus
  result?: WaveAdapterResult
  error?: WaveTemporaryError
  sig?: string
}

function failure<T>(error: string): WaveDecodeResult<T> {
  return { ok: false, error, preserve: true }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Track keys are absolute, non-empty library paths without traversal segments. */
export function isValidWavePathKey(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096) return false
  if (!path.startsWith('/') || hasControlChar(path) || path.includes('//')) return false
  const segments = path.split('/').slice(1)
  if (!segments.length) return false
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

/** Audio signature shared with the library: `durationMs:addedAt`. */
export function isValidWaveSignature(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 3 || value.length > 64) return false
  return /^\d{1,15}:\d{1,15}$/.test(value)
}

export function makeWaveFileSignature(
  durationMs: number | null | undefined,
  addedAt: number | null | undefined,
): string {
  const duration =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : 0
  const added = typeof addedAt === 'number' && Number.isFinite(addedAt) && addedAt > 0 ? Math.round(addedAt) : 0
  return `${duration}:${added}`
}

export function isValidWaveLyricsFingerprint(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128 && /^[A-Za-z0-9:_-]+$/.test(value)
}

function isValidEtag(value: unknown): value is string | null {
  if (value === null) return true
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !hasControlChar(value)
}

function isValidAdapterId(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false
  return /^[a-z0-9][a-z0-9-]*$/.test(value)
}

function isValidRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !hasControlChar(value) &&
    !value.includes('|')
  )
}

/** Deterministic 64-bit lyric fingerprint (two FNV-1a passes); never returns the text. */
export function waveLyricsFingerprint(text: string | null | undefined): string {
  const input = text === null || text === undefined ? '\u0000absent' : `\u0001${text}`
  const pass = (seed: number): number => {
    let hash = seed >>> 0
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    hash ^= hash >>> 16
    hash = Math.imul(hash, 0x85ebca6b) >>> 0
    hash ^= hash >>> 13
    hash = Math.imul(hash, 0xc2b2ae35) >>> 0
    hash ^= hash >>> 16
    return hash >>> 0
  }
  const high = pass(0x811c9dc5)
  const low = pass(0x9e3779b9)
  return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0')
}

export function quantizeWaveScore(score: number): number {
  if (!Number.isFinite(score)) throw new Error('Wave score must be finite')
  return Math.max(0, Math.min(WAVE_SCORE_SCALE, Math.round(score * WAVE_SCORE_SCALE)))
}

export function dequantizeWaveScore(score: number): number {
  if (!Number.isInteger(score) || score < 0 || score > WAVE_SCORE_SCALE) {
    throw new Error('Wave quantized score must be an integer in 0..10000')
  }
  return score / WAVE_SCORE_SCALE
}

export function compactWaveLabels(labels: readonly (readonly [number, number])[], limit?: number): WaveLabelScore[] {
  const list = labels.map(([id, score]) => [id, quantizeWaveScore(score)] as WaveLabelScore)
  list.sort((a, b) => b[1] - a[1] || a[0] - b[0])
  const adapterLimit = limit ?? Number.POSITIVE_INFINITY
  return list.slice(0, adapterLimit)
}

interface JsonValidation {
  ok: boolean
  value?: unknown
  error?: string
}

function cloneJsonValue(value: unknown, depth = 0): JsonValidation {
  if (depth > 32) return { ok: false, error: 'JSON block is too deep' }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return { ok: true, value }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false, error: 'JSON number must be finite' }
    return { ok: true, value }
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      const cloned = cloneJsonValue(item, depth + 1)
      if (!cloned.ok) return cloned
      out.push(cloned.value)
    }
    return { ok: true, value: out }
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value) as unknown
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, error: 'JSON block must contain plain objects' }
    }
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        return { ok: false, error: `Unsafe JSON field: ${key}` }
      }
      const cloned = cloneJsonValue(item, depth + 1)
      if (!cloned.ok) return cloned
      out[key] = cloned.value
    }
    return { ok: true, value: out }
  }
  return { ok: false, error: 'Value is not valid JSON' }
}

type ExtraResult = { extra?: Record<string, unknown> } | string

function readExtras(raw: Record<string, unknown>, known: readonly string[], label: string): ExtraResult {
  const extra: Record<string, unknown> = {}
  let any = false
  for (const key of Object.keys(raw)) {
    if (known.includes(key)) continue
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      return `${label} has an unsafe field: ${key}`
    }
    const cloned = cloneJsonValue(raw[key])
    if (!cloned.ok) return `${label} field ${key}: ${cloned.error ?? 'invalid JSON'}`
    extra[key] = cloned.value
    any = true
  }
  return any ? { extra } : {}
}

function writeExtras(
  extra: Record<string, unknown> | undefined,
  known: readonly string[],
  label: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!extra) return out
  for (const [key, value] of Object.entries(extra)) {
    if (known.includes(key)) throw new Error(`${label} extra field conflicts with a known field: ${key}`)
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      throw new Error(`${label} has an unsafe extra field: ${key}`)
    }
    const cloned = cloneJsonValue(value)
    if (!cloned.ok) throw new Error(`${label} has an invalid extra field ${key}: ${cloned.error ?? 'invalid JSON'}`)
    out[key] = cloned.value
  }
  return out
}

export function currentWaveAdapterVersions(): Map<string, WaveAdapterVersion> {
  const out = new Map<string, WaveAdapterVersion>()
  for (const descriptor of WAVE_ADAPTERS) {
    out.set(descriptor.id, {
      adapterRevision: descriptor.adapterRevision,
      modelRevision: descriptor.modelRevision,
      processorRevision: descriptor.processorRevision,
      dtype: descriptor.dtype,
      labelCount: descriptor.labelCount,
    })
  }
  return out
}

export function waveAdapterVersionKey(version: WaveAdapterVersion): string {
  return `${version.adapterRevision}|${version.dtype}|${version.labelCount}|${version.modelRevision}|${version.processorRevision}`
}

interface ParsedAdapterVersionKey {
  adapterRevision: number
  dtype: WaveModelDtype
  labelCount: number
  modelRevision: string
  processorRevision: string
}

function parseWaveAdapterVersionKey(value: unknown): ParsedAdapterVersionKey | null {
  if (typeof value !== 'string' || value.length > 512 || hasControlChar(value)) return null
  const parts = value.split('|')
  if (parts.length !== 5) return null
  const [revisionText, dtype, countText, modelRevision, processorRevision] = parts
  if (
    revisionText === undefined ||
    dtype === undefined ||
    countText === undefined ||
    modelRevision === undefined ||
    processorRevision === undefined
  ) {
    return null
  }
  if (!/^\d+$/.test(revisionText) || !/^\d+$/.test(countText)) return null
  const adapterRevision = Number(revisionText)
  const labelCount = Number(countText)
  if (!Number.isInteger(adapterRevision) || adapterRevision < 1 || adapterRevision > 1_000_000) return null
  if (!Number.isInteger(labelCount) || labelCount < 1 || labelCount > 10_000) return null
  if (dtype !== 'q8' && dtype !== 'fp32') return null
  if (!isValidRevision(modelRevision) || !isValidRevision(processorRevision)) return null
  return { adapterRevision, dtype, labelCount, modelRevision, processorRevision }
}

function currentDescriptorVersion(adapter: string): WaveAdapterVersion | null {
  const descriptor = WAVE_ADAPTERS.find((item) => item.id === adapter)
  if (!descriptor) return null
  return {
    adapterRevision: descriptor.adapterRevision,
    modelRevision: descriptor.modelRevision,
    processorRevision: descriptor.processorRevision,
    dtype: descriptor.dtype,
    labelCount: descriptor.labelCount,
  }
}

function compactLabelLimit(adapter: string): number {
  const known = (WAVE_COMPACT_LABELS as Readonly<Record<string, number>>)[adapter]
  return typeof known === 'number' && known > 0 ? known : WAVE_MAX_UNKNOWN_LABELS
}

function copyVersion(version: WaveAdapterVersion): WaveAdapterVersion {
  const out: WaveAdapterVersion = {
    adapterRevision: version.adapterRevision,
    modelRevision: version.modelRevision,
    processorRevision: version.processorRevision,
    dtype: version.dtype,
    labelCount: version.labelCount,
  }
  if (version.extra) out.extra = cloneExtra(version.extra)
  return out
}

function cloneExtra(extra: Record<string, unknown>): Record<string, unknown> {
  const cloned = cloneJsonValue(extra)
  if (!cloned.ok || !isRecord(cloned.value)) throw new Error('Invalid extra block')
  return cloned.value
}

function copyLabels(labels: readonly (readonly [number, number])[]): WaveLabelScore[] {
  return labels.map(([id, score]) => [id, score] as WaveLabelScore)
}

function copyResult(result: WaveAdapterResult): WaveAdapterResult {
  const out: WaveAdapterResult = {
    state: result.state,
    labels: copyLabels(result.labels),
    confidence: result.confidence,
    source: result.source,
    at: result.at,
  }
  if (result.windows !== undefined) out.windows = result.windows
  if (result.extra) out.extra = cloneExtra(result.extra)
  return out
}

function copyPendingResult(result: WavePendingResult): WavePendingResult {
  return { ...copyResult(result), ver: result.ver }
}

function copyLyrics(lyrics: WaveLyricsCheck): WaveLyricsCheck {
  const out: WaveLyricsCheck = { fp: lyrics.fp, state: lyrics.state, at: lyrics.at }
  if (lyrics.extra) out.extra = cloneExtra(lyrics.extra)
  return out
}

function copyTrack(track: WaveTrackRecord): WaveTrackRecord {
  const results = new Map<string, WaveAdapterResult>()
  for (const [adapter, result] of track.results) results.set(adapter, copyResult(result))
  const out: WaveTrackRecord = { sig: track.sig, at: track.at, results }
  if (track.lyrics) out.lyrics = copyLyrics(track.lyrics)
  if (track.extra) out.extra = cloneExtra(track.extra)
  return out
}

function copyPendingTrack(track: WavePendingTrack): WavePendingTrack {
  const results = new Map<string, WavePendingResult>()
  for (const [adapter, result] of track.results) results.set(adapter, copyPendingResult(result))
  const out: WavePendingTrack = { sig: track.sig, at: track.at, results }
  if (track.lyrics) out.lyrics = copyLyrics(track.lyrics)
  return out
}

export function cloneWaveSnapshot(snapshot: WaveIndexSnapshot): WaveIndexSnapshot {
  const adapters = new Map<string, WaveAdapterVersion>()
  for (const [id, version] of snapshot.adapters) adapters.set(id, copyVersion(version))
  const tracks = new Map<string, WaveTrackRecord>()
  for (const [path, track] of snapshot.tracks) tracks.set(path, copyTrack(track))
  const out: WaveIndexSnapshot = { adapters, tracks }
  if (snapshot.extra) out.extra = cloneExtra(snapshot.extra)
  return out
}

export function emptyWaveIndexSnapshot(): WaveIndexSnapshot {
  return { adapters: currentWaveAdapterVersions(), tracks: new Map() }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((item, index) => jsonEqual(item, b[index]))
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key], b[key]))
  }
  return false
}

function extrasEqual(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined) return false
  return jsonEqual(a, b)
}

function resultContentEqual(a: WaveAdapterResult, b: WaveAdapterResult): boolean {
  if (a.state !== b.state || a.confidence !== b.confidence || a.source !== b.source || a.at !== b.at) return false
  if ((a.windows ?? null) !== (b.windows ?? null)) return false
  if (a.labels.length !== b.labels.length) return false
  for (let i = 0; i < a.labels.length; i++) {
    const left = a.labels[i]
    const right = b.labels[i]
    if (!left || !right || left[0] !== right[0] || left[1] !== right[1]) return false
  }
  return true
}

function resultsEqual(a: WaveAdapterResult, b: WaveAdapterResult): boolean {
  return resultContentEqual(a, b) && extrasEqual(a.extra, b.extra)
}

function lyricsContentEqual(a: WaveLyricsCheck, b: WaveLyricsCheck): boolean {
  return a.fp === b.fp && a.state === b.state && a.at === b.at
}

function lyricsEqual(a: WaveLyricsCheck, b: WaveLyricsCheck): boolean {
  return lyricsContentEqual(a, b) && extrasEqual(a.extra, b.extra)
}

function versionEqual(a: WaveAdapterVersion, b: WaveAdapterVersion): boolean {
  return (
    a.adapterRevision === b.adapterRevision &&
    a.modelRevision === b.modelRevision &&
    a.processorRevision === b.processorRevision &&
    a.dtype === b.dtype &&
    a.labelCount === b.labelCount
  )
}

function versionsWireEqual(a: WaveAdapterVersion, b: WaveAdapterVersion): boolean {
  return versionEqual(a, b) && extrasEqual(a.extra, b.extra)
}

function resultLabelsValid(labels: unknown, labelCount: number, adapter: string): string | null {
  if (!Array.isArray(labels)) return 'labels is not an array'
  const limit = compactLabelLimit(adapter)
  if (labels.length > limit) return `too many labels for ${adapter} (max ${limit})`
  const seen = new Set<number>()
  let previous = WAVE_SCORE_SCALE
  for (const item of labels) {
    if (!Array.isArray(item) || item.length !== 2) return 'label entry is not a pair'
    const rawId: unknown = item[0]
    const rawScore: unknown = item[1]
    if (typeof rawId !== 'number' || !Number.isInteger(rawId) || rawId < 0 || rawId >= labelCount) {
      return `label id out of range: ${String(rawId)}`
    }
    const labelId = rawId
    if (typeof rawScore !== 'number' || !Number.isInteger(rawScore) || rawScore < 0 || rawScore > WAVE_SCORE_SCALE) {
      return `quantized score out of range: ${String(rawScore)}`
    }
    const score = rawScore
    if (seen.has(labelId)) return `duplicate label id: ${labelId}`
    if (score > previous) return 'labels are not sorted by descending score'
    seen.add(labelId)
    previous = score
  }
  return null
}

function resultValid(result: WaveAdapterResult, adapter: string, labelCount: number): string | null {
  const state: string = result.state
  const confidence: string = result.confidence
  const source: string = result.source
  if (state !== 'ok' && state !== 'unknown') return 'invalid result state'
  if (!isValidTimestamp(result.at)) return 'invalid result timestamp'
  if (confidence !== 'high' && confidence !== 'medium' && confidence !== 'low' && confidence !== 'unknown') {
    return 'invalid result confidence'
  }
  if (state === 'ok' && confidence === 'unknown') return 'ok result cannot have unknown confidence'
  if (state === 'unknown' && confidence !== 'unknown') return 'unknown result must have unknown confidence'
  if (source !== 'audio' && source !== 'lyrics') return 'invalid result source'
  if (state === 'ok' && result.labels.length === 0) return 'ok result must carry at least one label'
  if (
    result.windows !== undefined &&
    (!Number.isInteger(result.windows) || result.windows < 0 || result.windows > 100_000)
  ) {
    return 'invalid window count'
  }
  const labelsError = resultLabelsValid(result.labels, labelCount, adapter)
  if (labelsError) return labelsError
  if (result.extra !== undefined) {
    const cloned = cloneJsonValue(result.extra)
    if (!cloned.ok || !isRecord(cloned.value)) return `invalid result extra block: ${cloned.error ?? 'not an object'}`
  }
  return null
}

function lyricsValid(lyrics: WaveLyricsCheck): string | null {
  if (!isValidTimestamp(lyrics.at)) return 'invalid lyrics timestamp'
  if (!isValidWaveLyricsFingerprint(lyrics.fp)) return 'invalid lyrics fingerprint'
  const state: string = lyrics.state
  if (state !== 'absent' && state !== 'ambiguous' && state !== 'confident') {
    return 'invalid lyrics state'
  }
  if (lyrics.extra !== undefined) {
    const cloned = cloneJsonValue(lyrics.extra)
    if (!cloned.ok || !isRecord(cloned.value)) return `invalid lyrics extra block: ${cloned.error ?? 'not an object'}`
  }
  return null
}

function versionValid(version: WaveAdapterVersion): string | null {
  if (
    !Number.isInteger(version.adapterRevision) ||
    version.adapterRevision < 1 ||
    version.adapterRevision > 1_000_000
  ) {
    return 'invalid adapterRevision'
  }
  if (!isValidRevision(version.modelRevision)) return 'invalid modelRevision'
  if (!isValidRevision(version.processorRevision)) return 'invalid processorRevision'
  const dtype: string = version.dtype
  if (dtype !== 'q8' && dtype !== 'fp32') return 'invalid dtype'
  if (!Number.isInteger(version.labelCount) || version.labelCount < 1 || version.labelCount > 10_000) {
    return 'invalid labelCount'
  }
  if (version.extra !== undefined) {
    const cloned = cloneJsonValue(version.extra)
    if (!cloned.ok || !isRecord(cloned.value)) return `invalid version extra block: ${cloned.error ?? 'not an object'}`
  }
  return null
}

function decodeVersionWire(id: string, raw: unknown): WaveAdapterVersion | string {
  if (!isValidAdapterId(id)) return `Invalid wave adapter id: ${JSON.stringify(id)}`
  if (!isRecord(raw)) return `Invalid wave adapter version for ${id}`
  const extraResult = readExtras(
    raw,
    ['adapterRevision', 'modelRevision', 'processorRevision', 'dtype', 'labelCount'],
    `wave adapter version ${id}`,
  )
  if (typeof extraResult === 'string') return extraResult
  const version: WaveAdapterVersion = {
    adapterRevision: raw.adapterRevision as number,
    modelRevision: raw.modelRevision as string,
    processorRevision: raw.processorRevision as string,
    dtype: raw.dtype as WaveModelDtype,
    labelCount: raw.labelCount as number,
  }
  if (extraResult.extra) version.extra = extraResult.extra
  const error = versionValid(version)
  if (error) return `Invalid wave adapter version for ${id}: ${error}`
  return version
}

function decodeLyricsWire(raw: unknown, path: string): WaveLyricsCheck | string {
  if (!isRecord(raw)) return `Invalid wave lyrics check at ${path}`
  const extraResult = readExtras(raw, ['fp', 'state', 'at'], `wave lyrics check at ${path}`)
  if (typeof extraResult === 'string') return extraResult
  const lyrics: WaveLyricsCheck = {
    fp: raw.fp as string,
    state: raw.state as WaveLyricsState,
    at: raw.at as number,
  }
  if (extraResult.extra) lyrics.extra = extraResult.extra
  const error = lyricsValid(lyrics)
  if (error) return `Invalid wave lyrics check at ${path}: ${error}`
  return lyrics
}

function decodeResultWire(adapter: string, raw: unknown, labelCount: number, path: string): WaveAdapterResult | string {
  if (!isValidAdapterId(adapter)) return `Invalid wave adapter id at ${path}: ${JSON.stringify(adapter)}`
  if (!isRecord(raw)) return `Invalid wave result for ${adapter} at ${path}`
  const extraResult = readExtras(
    raw,
    ['state', 'labels', 'confidence', 'source', 'at', 'windows'],
    `wave result ${adapter} at ${path}`,
  )
  if (typeof extraResult === 'string') return extraResult
  if (!Array.isArray(raw.labels)) return `Invalid wave labels for ${adapter} at ${path}`
  const labels: WaveLabelScore[] = []
  for (const item of raw.labels) {
    if (!Array.isArray(item) || item.length !== 2) return `Invalid wave label entry for ${adapter} at ${path}`
    labels.push([item[0] as number, item[1] as number])
  }
  const result: WaveAdapterResult = {
    state: raw.state as WaveResultState,
    labels,
    confidence: raw.confidence as WaveConfidence,
    source: raw.source as WaveResultSource,
    at: raw.at as number,
  }
  if (raw.windows !== undefined) result.windows = raw.windows as number
  if (extraResult.extra) result.extra = extraResult.extra
  const error = resultValid(result, adapter, labelCount)
  if (error) return `Invalid wave result for ${adapter} at ${path}: ${error}`
  return result
}

function decodeTrackWire(
  path: string,
  raw: unknown,
  adapters: ReadonlyMap<string, WaveAdapterVersion>,
): WaveTrackRecord | string {
  if (!isRecord(raw)) return `Invalid wave track at ${path}`
  const extraResult = readExtras(raw, ['sig', 'at', 'lyrics', 'results'], `wave track at ${path}`)
  if (typeof extraResult === 'string') return extraResult
  if (!isValidWaveSignature(raw.sig)) return `Invalid wave audio signature at ${path}`
  if (!isValidTimestamp(raw.at)) return `Invalid wave track timestamp at ${path}`
  const track: WaveTrackRecord = {
    sig: raw.sig,
    at: raw.at,
    results: new Map<string, WaveAdapterResult>(),
  }
  if (raw.lyrics !== undefined) {
    const lyrics = decodeLyricsWire(raw.lyrics, path)
    if (typeof lyrics === 'string') return lyrics
    track.lyrics = lyrics
  }
  if (raw.results !== undefined) {
    if (!isRecord(raw.results)) return `Invalid wave results at ${path}`
    for (const [adapter, resultRaw] of Object.entries(raw.results)) {
      if (!isValidAdapterId(adapter)) return `Invalid wave adapter id at ${path}: ${JSON.stringify(adapter)}`
      const version = adapters.get(adapter)
      if (!version) return `Wave result at ${path} uses adapter ${adapter} missing from the versions table`
      const result = decodeResultWire(adapter, resultRaw, version.labelCount, path)
      if (typeof result === 'string') return result
      track.results.set(adapter, result)
    }
  }
  if (extraResult.extra) track.extra = extraResult.extra
  return track
}

function encodeVersionWire(version: WaveAdapterVersion, label: string): WaveAdapterVersionWire {
  const error = versionValid(version)
  if (error) throw new Error(`Invalid ${label}: ${error}`)
  const known: WaveAdapterVersionWire = {
    adapterRevision: version.adapterRevision,
    modelRevision: version.modelRevision,
    processorRevision: version.processorRevision,
    dtype: version.dtype,
    labelCount: version.labelCount,
  }
  const extras = writeExtras(
    version.extra,
    ['adapterRevision', 'modelRevision', 'processorRevision', 'dtype', 'labelCount'],
    label,
  )
  return { ...extras, ...known }
}

function encodeLyricsWire(lyrics: WaveLyricsCheck, label: string): WaveLyricsWire {
  const error = lyricsValid(lyrics)
  if (error) throw new Error(`Invalid ${label}: ${error}`)
  const known: WaveLyricsWire = { fp: lyrics.fp, state: lyrics.state, at: lyrics.at }
  const extras = writeExtras(lyrics.extra, ['fp', 'state', 'at'], label)
  return { ...extras, ...known }
}

function encodeResultWire(
  result: WaveAdapterResult,
  adapter: string,
  labelCount: number,
  label: string,
): WaveAdapterResultWire {
  const error = resultValid(result, adapter, labelCount)
  if (error) throw new Error(`Invalid ${label}: ${error}`)
  const known: WaveAdapterResultWire = {
    state: result.state,
    labels: copyLabels(result.labels),
    confidence: result.confidence,
    source: result.source,
    at: result.at,
  }
  if (result.windows !== undefined) known.windows = result.windows
  const extras = writeExtras(result.extra, ['state', 'labels', 'confidence', 'source', 'at', 'windows'], label)
  return { ...extras, ...known }
}

export function encodeWaveIndexMap(snapshot: WaveIndexSnapshot): WaveIndexMapV1 {
  const adapters: Record<string, WaveAdapterVersionWire> = {}
  for (const [id, version] of snapshot.adapters) {
    if (!isValidAdapterId(id)) throw new Error(`Invalid wave adapter id: ${JSON.stringify(id)}`)
    adapters[id] = encodeVersionWire(version, `wave adapter version ${id}`)
  }
  const tracks: Record<string, WaveTrackWire> = {}
  for (const [path, track] of snapshot.tracks) {
    if (!isValidWavePathKey(path)) throw new Error(`Invalid wave path key: ${JSON.stringify(path)}`)
    if (!isValidWaveSignature(track.sig)) throw new Error(`Invalid wave audio signature at ${path}`)
    if (!isValidTimestamp(track.at)) throw new Error(`Invalid wave track timestamp at ${path}`)
    const known: WaveTrackWire = { sig: track.sig, at: track.at }
    if (track.lyrics) known.lyrics = encodeLyricsWire(track.lyrics, `wave lyrics check at ${path}`)
    if (track.results.size > 0) {
      const results: Record<string, WaveAdapterResultWire> = {}
      for (const [adapter, result] of track.results) {
        if (!isValidAdapterId(adapter)) throw new Error(`Invalid wave adapter id at ${path}`)
        const version = snapshot.adapters.get(adapter)
        if (!version) throw new Error(`Wave result at ${path} uses adapter ${adapter} missing from the versions table`)
        results[adapter] = encodeResultWire(result, adapter, version.labelCount, `wave result ${adapter} at ${path}`)
      }
      known.results = results
    }
    const extras = writeExtras(track.extra, ['sig', 'at', 'lyrics', 'results'], `wave track at ${path}`)
    tracks[path] = { ...extras, ...known }
  }
  const knownTop: Record<string, unknown> = {
    format: WAVE_INDEX_FORMAT,
    version: WAVE_INDEX_VERSION,
    adapters,
    tracks,
  }
  const extras = writeExtras(snapshot.extra, ['format', 'version', 'adapters', 'tracks'], 'wave index')
  return { ...extras, ...knownTop } as unknown as WaveIndexMapV1
}

export function serializeWaveIndexMap(snapshot: WaveIndexSnapshot): string {
  return JSON.stringify(encodeWaveIndexMap(snapshot))
}

export function decodeWaveIndexMap(raw: unknown): WaveDecodeResult<WaveIndexSnapshot> {
  if (!isRecord(raw)) return failure('Wave index snapshot must be an object')
  if (raw.format !== WAVE_INDEX_FORMAT) {
    return failure(`Unknown wave index format: ${JSON.stringify(raw.format)}`)
  }
  if (raw.version !== WAVE_INDEX_VERSION) {
    return failure(`Unsupported wave index version: ${JSON.stringify(raw.version)}`)
  }
  const topExtra = readExtras(raw, ['format', 'version', 'adapters', 'tracks'], 'wave index')
  if (typeof topExtra === 'string') return failure(topExtra)
  if (!isRecord(raw.adapters)) return failure('Wave index adapters must be an object')
  if (!isRecord(raw.tracks)) return failure('Wave index tracks must be an object')
  const adapters = new Map<string, WaveAdapterVersion>()
  for (const [id, versionRaw] of Object.entries(raw.adapters)) {
    const version = decodeVersionWire(id, versionRaw)
    if (typeof version === 'string') return failure(version)
    adapters.set(id, version)
  }
  const tracks = new Map<string, WaveTrackRecord>()
  for (const [path, trackRaw] of Object.entries(raw.tracks)) {
    if (!isValidWavePathKey(path)) return failure(`Invalid wave track path: ${JSON.stringify(path)}`)
    const track = decodeTrackWire(path, trackRaw, adapters)
    if (typeof track === 'string') return failure(track)
    tracks.set(path, track)
  }
  const snapshot: WaveIndexSnapshot = { adapters, tracks }
  if (topExtra.extra) snapshot.extra = topExtra.extra
  return { ok: true, value: snapshot }
}

export function parseWaveIndexMap(text: string): WaveDecodeResult<WaveIndexSnapshot> {
  if (typeof text !== 'string') return failure('Wave index JSON must be a string')
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (err) {
    return failure(`Invalid wave index JSON: ${errorMessage(err)}`)
  }
  return decodeWaveIndexMap(parsed)
}

export function emptyWaveLocalState(): WaveLocalState {
  return {
    card: { etag: null, snapshot: emptyWaveIndexSnapshot() },
    pending: new Map(),
    errors: new Map(),
  }
}

function encodePendingTrackWire(track: WavePendingTrack): WavePendingTrackWire {
  if (!isValidWaveSignature(track.sig)) throw new Error('Invalid pending wave audio signature')
  if (!isValidTimestamp(track.at)) throw new Error('Invalid pending wave track timestamp')
  const known: WavePendingTrackWire = { sig: track.sig, at: track.at }
  if (track.lyrics) known.lyrics = encodeLyricsWire(track.lyrics, 'pending wave lyrics check')
  if (track.results.size > 0) {
    const results: Record<string, WavePendingResultWire> = {}
    for (const [adapter, pending] of track.results) {
      if (!isValidAdapterId(adapter)) throw new Error(`Invalid pending wave adapter id: ${JSON.stringify(adapter)}`)
      const parsedVersion = parseWaveAdapterVersionKey(pending.ver)
      if (!parsedVersion) throw new Error(`Invalid pending wave adapter version for ${adapter}`)
      const wire = encodeResultWire(pending, adapter, parsedVersion.labelCount, `pending wave result ${adapter}`)
      results[adapter] = { ...wire, ver: pending.ver }
    }
    known.results = results
  }
  return known
}

export function encodeWaveLocalRecord(state: WaveLocalState): WaveLocalRecordWire {
  if (!isValidEtag(state.card.etag)) throw new Error('Invalid wave card ETag')
  const card = encodeWaveIndexMap(state.card.snapshot)
  const pending: Record<string, WavePendingTrackWire> = {}
  for (const [path, track] of state.pending) {
    if (!isValidWavePathKey(path)) throw new Error(`Invalid pending wave path: ${JSON.stringify(path)}`)
    pending[path] = encodePendingTrackWire(track)
  }
  const errors: Record<string, Record<string, WaveTemporaryError>> = {}
  for (const [path, perPath] of state.errors) {
    if (!isValidWavePathKey(path)) throw new Error(`Invalid wave error path: ${JSON.stringify(path)}`)
    const out: Record<string, WaveTemporaryError> = {}
    for (const [key, value] of perPath) {
      if (!isValidAdapterId(key) && key !== WAVE_LYRICS_KEY) throw new Error(`Invalid wave error key: ${key}`)
      if (!isValidTemporaryError(value)) throw new Error(`Invalid wave temporary error at ${path}`)
      out[key] = { code: value.code, message: value.message, at: value.at }
    }
    if (Object.keys(out).length > 0) errors[path] = out
  }
  return {
    format: WAVE_STORE_FORMAT,
    version: WAVE_STORE_VERSION,
    cardEtag: state.card.etag,
    card,
    pending,
    ...(Object.keys(errors).length > 0 ? { errors } : {}),
  }
}

function isValidTemporaryError(value: unknown): value is WaveTemporaryError {
  if (!isRecord(value)) return false
  if (typeof value.code !== 'string' || value.code.length === 0 || value.code.length > 64) return false
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(value.code)) return false
  if (typeof value.message !== 'string' || value.message.length === 0 || value.message.length > 500) return false
  if (hasControlChar(value.message)) return false
  return isValidTimestamp(value.at)
}

function decodePendingTrackWire(raw: unknown, path: string): WavePendingTrack | string {
  if (!isRecord(raw)) return `Invalid pending wave track at ${path}`
  const extra = readExtras(raw, ['sig', 'at', 'lyrics', 'results'], `pending wave track at ${path}`)
  if (typeof extra === 'string') return extra
  if (!isValidWaveSignature(raw.sig)) return `Invalid pending wave audio signature at ${path}`
  if (!isValidTimestamp(raw.at)) return `Invalid pending wave track timestamp at ${path}`
  const track: WavePendingTrack = { sig: raw.sig, at: raw.at, results: new Map() }
  if (raw.lyrics !== undefined) {
    const lyrics = decodeLyricsWire(raw.lyrics, path)
    if (typeof lyrics === 'string') return lyrics
    track.lyrics = lyrics
  }
  if (raw.results !== undefined) {
    if (!isRecord(raw.results)) return `Invalid pending wave results at ${path}`
    for (const [adapter, resultRaw] of Object.entries(raw.results)) {
      if (!isValidAdapterId(adapter)) return `Invalid pending wave adapter id at ${path}`
      if (!isRecord(resultRaw)) return `Invalid pending wave result for ${adapter} at ${path}`
      const ver = resultRaw.ver
      const parsedVersion = parseWaveAdapterVersionKey(ver)
      if (!parsedVersion || typeof ver !== 'string') {
        return `Invalid pending wave adapter version for ${adapter} at ${path}`
      }
      const resultBody: Record<string, unknown> = { ...resultRaw }
      delete resultBody.ver
      const result = decodeResultWire(adapter, resultBody, parsedVersion.labelCount, path)
      if (typeof result === 'string') return result
      track.results.set(adapter, { ...result, ver })
    }
  }
  return track
}

export function decodeWaveLocalRecord(raw: unknown): WaveDecodeResult<WaveLocalState> {
  if (!isRecord(raw)) return failure('Wave local record must be an object')
  if (raw.format !== WAVE_STORE_FORMAT) {
    return failure(`Unknown wave local record format: ${JSON.stringify(raw.format)}`)
  }
  if (raw.version !== WAVE_STORE_VERSION) {
    return failure(`Unsupported wave local record version: ${JSON.stringify(raw.version)}`)
  }
  const extra = readExtras(raw, ['format', 'version', 'cardEtag', 'card', 'pending', 'errors'], 'wave local record')
  if (typeof extra === 'string') return failure(extra)
  if (!isValidEtag(raw.cardEtag)) return failure('Invalid wave local card ETag')
  const card = decodeWaveIndexMap(raw.card)
  if (!card.ok) return failure(`Invalid wave local card snapshot: ${card.error}`)
  if (!isRecord(raw.pending)) return failure('Wave local pending must be an object')
  const pending = new Map<string, WavePendingTrack>()
  for (const [path, trackRaw] of Object.entries(raw.pending)) {
    if (!isValidWavePathKey(path)) return failure(`Invalid pending wave path: ${JSON.stringify(path)}`)
    const track = decodePendingTrackWire(trackRaw, path)
    if (typeof track === 'string') return failure(track)
    pending.set(path, track)
  }
  const errors = new Map<string, Map<string, WaveTemporaryError>>()
  if (raw.errors !== undefined) {
    if (!isRecord(raw.errors)) return failure('Wave local errors must be an object')
    for (const [path, perPathRaw] of Object.entries(raw.errors)) {
      if (!isValidWavePathKey(path)) return failure(`Invalid wave error path: ${JSON.stringify(path)}`)
      if (!isRecord(perPathRaw)) return failure(`Invalid wave error entry at ${path}`)
      const perPath = new Map<string, WaveTemporaryError>()
      for (const [key, value] of Object.entries(perPathRaw)) {
        if (!isValidAdapterId(key) && key !== WAVE_LYRICS_KEY) {
          return failure(`Invalid wave error key at ${path}: ${key}`)
        }
        if (!isValidTemporaryError(value)) return failure(`Invalid wave temporary error at ${path}`)
        perPath.set(key, { code: value.code, message: value.message, at: value.at })
      }
      if (perPath.size > 0) errors.set(path, perPath)
    }
  }
  return {
    ok: true,
    value: {
      card: { etag: raw.cardEtag, snapshot: card.value },
      pending,
      errors,
    },
  }
}

/** Load the local record; a corrupt/unknown record is preserved, never overwritten. */
export async function loadWaveLocalState(io: WaveLocalStoreIO): Promise<WaveLoadResult> {
  let raw: unknown
  try {
    raw = await io.get(WAVE_STORE_KEY)
  } catch (err) {
    return {
      ok: false,
      error: `Cannot read wave local record: ${errorMessage(err)}`,
      preserve: true,
      ioError: true,
    }
  }
  if (raw === undefined) return { ok: true, state: emptyWaveLocalState(), source: 'empty' }
  const decoded = decodeWaveLocalRecord(raw)
  if (!decoded.ok) return { ok: false, error: decoded.error, preserve: true }
  return { ok: true, state: pruneInactivePending(decoded.value), source: 'store' }
}

export async function saveWaveLocalState(io: WaveLocalStoreIO, state: WaveLocalState): Promise<boolean> {
  let wire: WaveLocalRecordWire
  try {
    wire = encodeWaveLocalRecord(state)
  } catch {
    return false
  }
  try {
    return await io.set(WAVE_STORE_KEY, wire)
  } catch {
    return false
  }
}

function isServerNewerVersion(server: WaveAdapterVersion | undefined, local: WaveAdapterVersion): boolean {
  if (!server) return false
  return server.adapterRevision > local.adapterRevision
}

function pendingResultIsCurrent(adapter: string, pending: WavePendingResult): boolean {
  const current = currentDescriptorVersion(adapter)
  if (!current) return false
  return pending.ver === waveAdapterVersionKey(current)
}

function pendingResultIsActive(state: WaveLocalState, adapter: string, pending: WavePendingResult): boolean {
  if (!pendingResultIsCurrent(adapter, pending)) return false
  const current = currentDescriptorVersion(adapter)
  if (!current) return false
  const cardVersion = state.card.snapshot.adapters.get(adapter)
  if (isServerNewerVersion(cardVersion, current)) return false
  return true
}

function cardResultIsActive(state: WaveLocalState, adapter: string): boolean {
  const version = state.card.snapshot.adapters.get(adapter)
  const current = currentDescriptorVersion(adapter)
  if (!version || !current) return true
  return versionEqual(version, current)
}

function pruneInactivePending(state: WaveLocalState): WaveLocalState {
  const pending = new Map<string, WavePendingTrack>()
  for (const [path, track] of state.pending) {
    const results = new Map<string, WavePendingResult>()
    for (const [adapter, result] of track.results) {
      if (pendingResultIsActive(state, adapter, result)) results.set(adapter, copyPendingResult(result))
    }
    if (track.lyrics || results.size > 0) {
      const next: WavePendingTrack = { sig: track.sig, at: track.at, results }
      if (track.lyrics) next.lyrics = copyLyrics(track.lyrics)
      pending.set(path, next)
    }
  }
  return { card: state.card, pending, errors: state.errors }
}

function errorsFrom(state: WaveLocalState): Map<string, Map<string, WaveTemporaryError>> {
  const out = new Map<string, Map<string, WaveTemporaryError>>()
  for (const [path, perPath] of state.errors) out.set(path, new Map(perPath))
  return out
}

function clearErrorIn(errors: Map<string, Map<string, WaveTemporaryError>>, path: string, key: string): void {
  const perPath = errors.get(path)
  if (!perPath) return
  perPath.delete(key)
  if (perPath.size === 0) errors.delete(path)
}

function setErrorIn(
  errors: Map<string, Map<string, WaveTemporaryError>>,
  path: string,
  key: string,
  error: WaveTemporaryError,
): void {
  const perPath = errors.get(path) ?? new Map<string, WaveTemporaryError>()
  perPath.set(key, { code: error.code, message: error.message, at: error.at })
  errors.set(path, perPath)
}

function effectiveTrack(state: WaveLocalState, path: string): WaveTrackRecord | undefined {
  const pending = state.pending.get(path)
  const cardTrack = state.card.snapshot.tracks.get(path)
  if (pending && pending.sig !== cardTrack?.sig) {
    const results = new Map<string, WaveAdapterResult>()
    for (const [adapter, result] of pending.results) {
      if (pendingResultIsActive(state, adapter, result)) results.set(adapter, copyResult(result))
    }
    const track: WaveTrackRecord = { sig: pending.sig, at: pending.at, results }
    if (pending.lyrics) track.lyrics = copyLyrics(pending.lyrics)
    return track
  }
  if (!cardTrack && !pending) return undefined
  const track: WaveTrackRecord = cardTrack
    ? copyTrack(cardTrack)
    : { sig: pending?.sig ?? '0:0', at: pending?.at ?? 0, results: new Map() }
  if (cardTrack) {
    for (const adapter of track.results.keys()) {
      if (!cardResultIsActive(state, adapter)) track.results.delete(adapter)
    }
  }
  if (pending && pending.sig === track.sig) {
    track.at = Math.max(track.at, pending.at)
    if (pending.lyrics) track.lyrics = copyLyrics(pending.lyrics)
    for (const [adapter, result] of pending.results) {
      if (!pendingResultIsActive(state, adapter, result)) continue
      track.results.set(adapter, copyResult(result))
    }
  }
  return track
}

function clonePendingChange(base: WavePendingTrack | undefined, sig: string, now: number): WavePendingTrack {
  if (base && base.sig === sig) {
    const copy = copyPendingTrack(base)
    copy.at = Math.max(copy.at, now)
    return copy
  }
  return { sig, at: now, results: new Map() }
}

function findEffectiveResult(
  state: WaveLocalState,
  path: string,
  sig: string,
  adapter: string,
): WaveAdapterResult | undefined {
  const pending = state.pending.get(path)
  if (pending && pending.sig === sig) {
    const result = pending.results.get(adapter)
    if (result && pendingResultIsActive(state, adapter, result)) return result
  }
  const track = state.card.snapshot.tracks.get(path)
  if (track && track.sig === sig) {
    const version = state.card.snapshot.adapters.get(adapter)
    const current = currentDescriptorVersion(adapter)
    if (!version || !current || versionEqual(version, current)) return track.results.get(adapter)
  }
  return undefined
}

function findEffectiveLyrics(state: WaveLocalState, path: string, sig: string): WaveLyricsCheck | undefined {
  const pending = state.pending.get(path)
  if (pending && pending.sig === sig && pending.lyrics) return pending.lyrics
  const track = state.card.snapshot.tracks.get(path)
  if (track && track.sig === sig) return track.lyrics
  return undefined
}

function cleanupPendingTrack(pending: Map<string, WavePendingTrack>, path: string, track: WavePendingTrack): void {
  if (track.lyrics || track.results.size > 0) pending.set(path, track)
  else pending.delete(path)
}

/** Apply a completed adapter result locally as a pending change. */
export function applyWaveLocalResult(state: WaveLocalState, change: WaveLocalResultChange): WaveLocalState {
  if (!isValidWavePathKey(change.path)) throw new Error('Invalid wave path')
  if (!isValidWaveSignature(change.sig)) throw new Error('Invalid wave audio signature')
  const current = currentDescriptorVersion(change.adapter)
  if (!current) throw new Error(`Unknown wave adapter: ${change.adapter}`)
  const version = change.version ? copyVersion(change.version) : current
  const versionError = versionValid(version)
  if (versionError) throw new Error(`Invalid wave adapter version: ${versionError}`)
  const now = change.now ?? Date.now()
  const at = change.at ?? now
  const result: WaveAdapterResult = {
    state: change.state,
    labels: change.labels.map(([id, score]) => [id, score] as WaveLabelScore),
    confidence: change.confidence,
    source: change.source,
    at,
  }
  if (change.windows !== undefined) result.windows = change.windows
  if (change.extra) result.extra = cloneExtra(change.extra)
  const error = resultValid(result, change.adapter, version.labelCount)
  if (error) throw new Error(`Invalid wave result: ${error}`)
  const errors = errorsFrom(state)
  clearErrorIn(errors, change.path, change.adapter)
  const existing = findEffectiveResult(state, change.path, change.sig, change.adapter)
  const lyrics = findEffectiveLyrics(state, change.path, change.sig)
  if (existing?.source === 'lyrics' && result.source === 'audio' && lyrics?.state === 'confident') {
    // Lyrics stay authoritative over an old audio LID result for the same file.
    return { ...state, errors }
  }
  const pending = new Map(state.pending)
  const track = clonePendingChange(pending.get(change.path), change.sig, now)
  const previousPending = track.results.get(change.adapter)
  if (previousPending?.extra && !result.extra) result.extra = cloneExtra(previousPending.extra)
  const cardTrack = state.card.snapshot.tracks.get(change.path)
  const cardResult = cardTrack && cardTrack.sig === change.sig ? cardTrack.results.get(change.adapter) : undefined
  const cardVersion = state.card.snapshot.adapters.get(change.adapter)
  const cardMatchesCurrent = Boolean(cardVersion && versionEqual(cardVersion, version))
  if (cardResult && cardMatchesCurrent && resultsEqual(cardResult, result)) {
    track.results.delete(change.adapter)
    cleanupPendingTrack(pending, change.path, track)
    return { ...state, pending, errors }
  }
  if (cardResult?.extra && !result.extra) result.extra = cloneExtra(cardResult.extra)
  track.results.set(change.adapter, { ...result, ver: waveAdapterVersionKey(version) })
  cleanupPendingTrack(pending, change.path, track)
  return { ...state, pending, errors }
}

/** Record a lyric check fingerprint/state locally (never the lyric text). */
export function applyWaveLocalLyrics(state: WaveLocalState, change: WaveLocalLyricsChange): WaveLocalState {
  if (!isValidWavePathKey(change.path)) throw new Error('Invalid wave path')
  if (!isValidWaveSignature(change.sig)) throw new Error('Invalid wave audio signature')
  const now = change.now ?? Date.now()
  const lyrics: WaveLyricsCheck = { fp: change.fp, state: change.state, at: change.at ?? now }
  if (change.extra) lyrics.extra = cloneExtra(change.extra)
  const error = lyricsValid(lyrics)
  if (error) throw new Error(`Invalid wave lyrics check: ${error}`)
  const errors = errorsFrom(state)
  clearErrorIn(errors, change.path, WAVE_LYRICS_KEY)
  const pending = new Map(state.pending)
  const track = clonePendingChange(pending.get(change.path), change.sig, now)
  const cardTrack = state.card.snapshot.tracks.get(change.path)
  const cardLyrics = cardTrack && cardTrack.sig === change.sig ? cardTrack.lyrics : undefined
  if (lyrics.state !== 'confident') {
    for (const [adapter, result] of track.results) {
      if (result.source === 'lyrics') track.results.delete(adapter)
    }
  }
  if (cardLyrics && lyricsEqual(cardLyrics, lyrics)) track.lyrics = undefined
  else {
    if (cardLyrics?.extra && !lyrics.extra) lyrics.extra = cloneExtra(cardLyrics.extra)
    track.lyrics = lyrics
  }
  cleanupPendingTrack(pending, change.path, track)
  return { ...state, pending, errors }
}

function errorKeyOf(change: { adapter?: WaveClassifierAdapterId; key?: typeof WAVE_LYRICS_KEY }): string {
  if (change.adapter) return change.adapter
  if (change.key === WAVE_LYRICS_KEY) return WAVE_LYRICS_KEY
  throw new Error('Wave local error requires an adapter or the lyrics key')
}

/** Record a temporary local error. It is never sent to the player. */
export function setWaveLocalError(state: WaveLocalState, change: WaveLocalErrorChange): WaveLocalState {
  if (!isValidWavePathKey(change.path)) throw new Error('Invalid wave path')
  const key = errorKeyOf(change)
  if (!isValidAdapterId(key) && key !== WAVE_LYRICS_KEY) throw new Error('Invalid wave error key')
  const now = change.now ?? Date.now()
  const error: WaveTemporaryError = { code: change.code, message: change.message, at: change.at ?? now }
  if (!isValidTemporaryError(error)) throw new Error('Invalid wave temporary error')
  const errors = errorsFrom(state)
  setErrorIn(errors, change.path, key, error)
  return { ...state, errors }
}

export function clearWaveLocalError(
  state: WaveLocalState,
  change: { path: string; adapter?: WaveClassifierAdapterId; key?: typeof WAVE_LYRICS_KEY },
): WaveLocalState {
  const key = errorKeyOf(change)
  const errors = errorsFrom(state)
  clearErrorIn(errors, change.path, key)
  return { ...state, errors }
}

/**
 * Look up one adapter result: missing entry, completed `ok`, completed
 * `unknown`, or a temporary local `error` (never conflated with unknown).
 */
export function lookupWaveResult(
  state: WaveLocalState,
  path: string,
  adapter: WaveClassifierAdapterId,
  opts: { currentSig?: string } = {},
): WaveLookupResult {
  const track = effectiveTrack(state, path)
  if (track) {
    if (opts.currentSig && track.sig !== opts.currentSig) {
      return { status: 'none', sig: track.sig }
    }
    const result = track.results.get(adapter)
    if (result) {
      return { status: result.state, result: copyResult(result), sig: track.sig }
    }
  }
  const error = state.errors.get(path)?.get(adapter)
  if (error) return { status: 'error', error: { ...error }, ...(track ? { sig: track.sig } : {}) }
  return { status: 'none', ...(track ? { sig: track.sig } : {}) }
}

export interface WaveLyricsLookupResult {
  status: 'none' | 'ok' | 'error'
  check?: WaveLyricsCheck
  error?: WaveTemporaryError
  sig?: string
}

/**
 * Look up the lyric check fingerprint/state for one path: missing, a completed
 * check (`ok`), or a temporary local read error. A read error is never
 * returned as an absent check.
 */
export function lookupWaveLyrics(
  state: WaveLocalState,
  path: string,
  opts: { currentSig?: string } = {},
): WaveLyricsLookupResult {
  const track = effectiveTrack(state, path)
  if (track && opts.currentSig && track.sig !== opts.currentSig) {
    return { status: 'none', sig: track.sig }
  }
  const error = state.errors.get(path)?.get(WAVE_LYRICS_KEY)
  if (error) return { status: 'error', error: { ...error }, ...(track ? { sig: track.sig } : {}) }
  if (track?.lyrics) {
    return { status: 'ok', check: copyLyrics(track.lyrics), sig: track.sig }
  }
  return { status: 'none', ...(track ? { sig: track.sig } : {}) }
}

/** The effective MC-friendly view of a track (confirmed card + pending overlay). */
export function waveTrackForPath(state: WaveLocalState, path: string): WaveTrackRecord | undefined {
  const track = effectiveTrack(state, path)
  return track ? copyTrack(track) : undefined
}

function composeSnapshot(state: WaveLocalState): WaveIndexSnapshot {
  const snapshot = cloneWaveSnapshot(state.card.snapshot)
  const upgraded = new Set<string>()
  for (const [, pending] of state.pending) {
    for (const [adapter, result] of pending.results) {
      if (!pendingResultIsActive(state, adapter, result)) continue
      const current = currentDescriptorVersion(adapter)
      if (!current) continue
      const tableVersion = snapshot.adapters.get(adapter)
      if (!tableVersion || !versionEqual(tableVersion, current)) {
        snapshot.adapters.set(adapter, copyVersion(current))
        upgraded.add(adapter)
      }
    }
  }
  if (upgraded.size > 0) {
    for (const track of snapshot.tracks.values()) {
      for (const adapter of upgraded) track.results.delete(adapter)
    }
  }
  for (const [path, pending] of state.pending) {
    const cardTrack = snapshot.tracks.get(path)
    let track: WaveTrackRecord
    if (cardTrack && cardTrack.sig === pending.sig) {
      track = cardTrack
      if (pending.at > track.at) track.at = pending.at
    } else {
      track = { sig: pending.sig, at: pending.at, results: new Map() }
      snapshot.tracks.set(path, track)
    }
    if (pending.lyrics) {
      const lyrics = copyLyrics(pending.lyrics)
      if (track.lyrics?.extra && !lyrics.extra) lyrics.extra = cloneExtra(track.lyrics.extra)
      track.lyrics = lyrics
    }
    for (const [adapter, result] of pending.results) {
      if (!pendingResultIsActive(state, adapter, result)) continue
      const copy = copyResult(result)
      const existing = track.results.get(adapter)
      if (existing?.extra && !copy.extra) copy.extra = cloneExtra(existing.extra)
      track.results.set(adapter, copy)
    }
  }
  return snapshot
}

/** Confirmed card snapshot with pending changes overlaid (the local working view). */
export function composeWaveWorkingSnapshot(state: WaveLocalState): WaveIndexSnapshot {
  return composeSnapshot(state)
}

function hasActivePending(state: WaveLocalState): boolean {
  for (const track of state.pending.values()) {
    if (track.lyrics) return true
    for (const [adapter, result] of track.results) {
      if (pendingResultIsActive(state, adapter, result)) return true
    }
  }
  return false
}

export function waveLocalNeedsPut(state: WaveLocalState): boolean {
  return hasActivePending(state)
}

function snapshotsEqual(a: WaveIndexSnapshot, b: WaveIndexSnapshot): boolean {
  if (!extrasEqual(a.extra, b.extra)) return false
  if (a.adapters.size !== b.adapters.size || a.tracks.size !== b.tracks.size) return false
  for (const [id, versionA] of a.adapters) {
    const versionB = b.adapters.get(id)
    if (!versionB || !versionsWireEqual(versionA, versionB)) return false
  }
  for (const [path, trackA] of a.tracks) {
    const trackB = b.tracks.get(path)
    if (!trackB) return false
    if (trackA.sig !== trackB.sig || trackA.at !== trackB.at) return false
    if (!extrasEqual(trackA.extra, trackB.extra)) return false
    if ((trackA.lyrics === undefined) !== (trackB.lyrics === undefined)) return false
    if (trackA.lyrics && trackB.lyrics && !lyricsEqual(trackA.lyrics, trackB.lyrics)) return false
    if (trackA.results.size !== trackB.results.size) return false
    for (const [adapter, resultA] of trackA.results) {
      const resultB = trackB.results.get(adapter)
      if (!resultB || !resultsEqual(resultA, resultB)) return false
    }
  }
  return true
}

export function planWavePut(state: WaveLocalState): WavePutPlan {
  const snapshot = composeSnapshot(state)
  const body = JSON.stringify(encodeWaveIndexMap(snapshot))
  const ifMatch = state.card.etag
  return {
    snapshot,
    body,
    ifMatch,
    ifNoneMatch: ifMatch === null ? '*' : null,
  }
}

export function confirmWavePut(
  state: WaveLocalState,
  sent: WaveIndexSnapshot,
  newEtag: string,
  now = Date.now(),
): WaveLocalState {
  if (!isValidEtag(newEtag)) throw new Error('Invalid wave card ETag')
  const confirmed = cloneWaveSnapshot(sent)
  const pending = new Map<string, WavePendingTrack>()
  for (const [path, original] of state.pending) {
    const track = copyPendingTrack(original)
    const sentTrack = confirmed.tracks.get(path)
    if (!sentTrack || sentTrack.sig !== track.sig) {
      cleanupPendingTrack(pending, path, track)
      continue
    }
    track.at = Math.max(track.at, now)
    if (track.lyrics) {
      if (sentTrack.lyrics && lyricsEqual(track.lyrics, sentTrack.lyrics)) track.lyrics = undefined
    }
    for (const [adapter, result] of [...track.results]) {
      const current = currentDescriptorVersion(adapter)
      const sentVersion = confirmed.adapters.get(adapter)
      if (current && sentVersion && isServerNewerVersion(sentVersion, current)) {
        track.results.delete(adapter)
        continue
      }
      const sentResult = sentTrack.results.get(adapter)
      const sentVersionKey = sentVersion ? waveAdapterVersionKey(sentVersion) : null
      if (sentResult && resultsEqual(sentResult, result) && sentVersionKey === result.ver) {
        track.results.delete(adapter)
      }
    }
    if (track.lyrics || track.results.size > 0) pending.set(path, track)
  }
  const errors = errorsFrom(state)
  for (const [path, perPath] of [...errors]) {
    const sentTrack = confirmed.tracks.get(path)
    const effectiveSig = state.pending.get(path)?.sig
    if (!sentTrack) continue
    if (effectiveSig && sentTrack.sig !== effectiveSig) continue
    for (const key of [...perPath.keys()]) {
      if (key === WAVE_LYRICS_KEY) {
        if (sentTrack.lyrics) clearErrorIn(errors, path, key)
      } else if (sentTrack.results.has(key)) {
        clearErrorIn(errors, path, key)
      }
    }
  }
  return {
    card: { etag: newEtag, snapshot: confirmed },
    pending,
    errors,
  }
}

function lookupSignature(signatures: WaveCurrentSignatures | undefined, path: string): string | undefined {
  if (!signatures) return undefined
  if (signatures instanceof Map) {
    const value: unknown = signatures.get(path)
    return typeof value === 'string' ? value : undefined
  }
  if (!Object.prototype.hasOwnProperty.call(signatures, path)) return undefined
  const value: unknown = (signatures as Record<string, unknown>)[path]
  return typeof value === 'string' ? value : undefined
}

function chooseSignatureWinner(
  pending: WavePendingTrack,
  server: WaveTrackRecord,
  currentSig: string | undefined,
): 'pending' | 'server' | 'tie' {
  if (currentSig !== undefined) {
    const pendingCurrent = pending.sig === currentSig
    const serverCurrent = server.sig === currentSig
    if (pendingCurrent && !serverCurrent) return 'pending'
    if (serverCurrent && !pendingCurrent) return 'server'
  }
  if (pending.at > server.at) return 'pending'
  if (server.at > pending.at) return 'server'
  return 'tie'
}

function chooseAdapterWinner(pending: WaveAdapterResult, server: WaveAdapterResult): 'pending' | 'server' | 'tie' {
  if (pending.source !== server.source) {
    // A lyric-derived result wins over an old audio LID result for the same file.
    return pending.source === 'lyrics' ? 'pending' : 'server'
  }
  if (pending.at > server.at) return 'pending'
  if (server.at > pending.at) return 'server'
  return 'tie'
}

function chooseLyricsWinner(pending: WaveLyricsCheck, server: WaveLyricsCheck): 'pending' | 'server' | 'tie' {
  if (pending.at > server.at) return 'pending'
  if (server.at > pending.at) return 'server'
  return 'tie'
}

/**
 * Merge a fetched card snapshot into local state. Paths and adapters resolve
 * independently: unchanged card data accepts local pending work, competing
 * edits use the current file signature and adapter version, and results made
 * by another client for an independent adapter (or during our PUT) survive.
 */
export function applyWaveServerSnapshot(
  state: WaveLocalState,
  response: WaveServerResponse,
  opts: { now?: number; currentSignatures?: WaveCurrentSignatures } = {},
): WaveServerMergeResult {
  const baseSnapshot = state.card.snapshot
  const rawServer: WaveIndexSnapshot = response.snapshot
    ? cloneWaveSnapshot(response.snapshot)
    : emptyWaveIndexSnapshot()
  const server = cloneWaveSnapshot(rawServer)
  const conflicts: WaveMergeConflict[] = []

  // Local pending results computed by the current adapter build upgrade the
  // shared adapter versions table; stale server results for that adapter are
  // dropped, while independent adapters and unknown blocks are preserved.
  const blockedAdapters = new Set<string>()
  const upgradedAdapters = new Set<string>()
  for (const track of state.pending.values()) {
    for (const [adapter, result] of track.results) {
      if (!pendingResultIsCurrent(adapter, result)) continue
      const current = currentDescriptorVersion(adapter)
      if (!current) continue
      const tableVersion = server.adapters.get(adapter)
      if (isServerNewerVersion(tableVersion, current)) {
        blockedAdapters.add(adapter)
        continue
      }
      if (!tableVersion || !versionEqual(tableVersion, current)) {
        server.adapters.set(adapter, copyVersion(current))
        upgradedAdapters.add(adapter)
      }
    }
  }
  if (upgradedAdapters.size > 0) {
    for (const track of server.tracks.values()) {
      for (const adapter of upgradedAdapters) track.results.delete(adapter)
    }
  }

  const pending = new Map<string, WavePendingTrack>()
  const paths = new Set<string>([...baseSnapshot.tracks.keys(), ...server.tracks.keys(), ...state.pending.keys()])

  for (const path of paths) {
    const baseTrack = baseSnapshot.tracks.get(path)
    const serverTrack = server.tracks.get(path)
    const originalPending = state.pending.get(path)
    const pendingTrack = originalPending ? copyPendingTrack(originalPending) : undefined

    if (pendingTrack) {
      // Drop blocked or stale adapter results and note the version conflict.
      for (const [adapter, result] of [...pendingTrack.results]) {
        if (blockedAdapters.has(adapter)) {
          pendingTrack.results.delete(adapter)
          conflicts.push({ kind: 'version', path, adapter, reason: 'server-newer' })
        } else if (!pendingResultIsActive(state, adapter, result)) {
          pendingTrack.results.delete(adapter)
          conflicts.push({ kind: 'version', path, adapter, reason: 'stale-version' })
        }
      }
      if (!pendingTrack.lyrics && pendingTrack.results.size === 0) {
        // Nothing active remains for this path.
        continue
      }
    }

    if (!serverTrack) {
      // Card has no entry for this path (fresh card or removed file): pending
      // local work stays pending and will be included in the PUT.
      if (pendingTrack) pending.set(path, pendingTrack)
      continue
    }

    if (pendingTrack && pendingTrack.sig !== serverTrack.sig) {
      const currentSig = lookupSignature(opts.currentSignatures, path)
      const winner = chooseSignatureWinner(pendingTrack, serverTrack, currentSig)
      if (winner === 'pending') {
        // Local result belongs to the current file signature; the card holds
        // an old replacement and the working snapshot will replace it.
        pending.set(path, pendingTrack)
        continue
      }
      conflicts.push({
        kind: 'signature',
        path,
        reason: winner === 'tie' ? 'tie' : 'sig-mismatch',
      })
      // Server entry is for the newer/current file; stale pending is dropped.
      continue
    }

    if (!pendingTrack) continue

    // Same path and same audio signature: merge lyrics and each adapter result.
    const mergedPending: WavePendingTrack = { sig: pendingTrack.sig, at: pendingTrack.at, results: new Map() }
    if (pendingTrack.lyrics) {
      const pendingLyrics = pendingTrack.lyrics
      const serverLyrics = serverTrack.lyrics
      const baseLyrics = baseTrack && baseTrack.sig === pendingTrack.sig ? baseTrack.lyrics : undefined
      if (!serverLyrics) {
        mergedPending.lyrics = copyLyrics(pendingLyrics)
      } else if (lyricsEqual(pendingLyrics, serverLyrics)) {
        // Confirmed from the card; pending lyric check is cleared.
      } else if (baseLyrics && lyricsEqual(serverLyrics, baseLyrics)) {
        mergedPending.lyrics = copyLyrics(pendingLyrics)
      } else if (baseLyrics && lyricsEqual(pendingLyrics, baseLyrics)) {
        // Server changed the lyric check while local had the old confirmed one.
        conflicts.push({ kind: 'lyrics', path, reason: 'server-newer' })
      } else {
        const winner = chooseLyricsWinner(pendingLyrics, serverLyrics)
        if (winner === 'pending') mergedPending.lyrics = copyLyrics(pendingLyrics)
        else {
          conflicts.push({ kind: 'lyrics', path, reason: winner === 'tie' ? 'tie' : 'older' })
        }
      }
    }

    const adapters = new Set<string>([...pendingTrack.results.keys(), ...serverTrack.results.keys()])
    for (const adapter of adapters) {
      const pendingResult = pendingTrack.results.get(adapter)
      const serverResult = serverTrack.results.get(adapter)
      const baseResult = baseTrack && baseTrack.sig === pendingTrack.sig ? baseTrack.results.get(adapter) : undefined
      if (!pendingResult) continue
      if (!serverResult) {
        mergedPending.results.set(adapter, copyPendingResult(pendingResult))
        continue
      }
      if (resultContentEqual(serverResult, pendingResult)) {
        // Already on the card (for example after a lost PUT response).
        continue
      }
      const baseMatchesServer =
        baseResult !== undefined && baseTrack?.sig === pendingTrack.sig && resultContentEqual(baseResult, serverResult)
      if (baseMatchesServer) {
        mergedPending.results.set(adapter, copyPendingResult(pendingResult))
        continue
      }
      const baseMatchesPending =
        baseResult !== undefined && baseTrack?.sig === pendingTrack.sig && resultContentEqual(baseResult, pendingResult)
      if (baseMatchesPending) {
        conflicts.push({ kind: 'adapter', path, adapter, reason: 'server-newer' })
        continue
      }
      const winner = chooseAdapterWinner(pendingResult, serverResult)
      if (winner === 'pending') {
        mergedPending.results.set(adapter, copyPendingResult(pendingResult))
      } else {
        conflicts.push({
          kind: 'adapter',
          path,
          adapter,
          reason: winner === 'tie' ? 'tie' : pendingResult.source !== serverResult.source ? 'lyrics-priority' : 'older',
        })
      }
    }

    if (mergedPending.lyrics || mergedPending.results.size > 0) pending.set(path, mergedPending)
  }

  // Clear temporary errors when the card now holds a completed result.
  const errors = errorsFrom(state)
  for (const [path, perPath] of [...errors]) {
    const track = server.tracks.get(path)
    if (!track) continue
    const pendingSig = state.pending.get(path)?.sig
    const currentSig = pendingSig ?? lookupSignature(opts.currentSignatures, path)
    if (currentSig && track.sig !== currentSig) continue
    for (const key of [...perPath.keys()]) {
      if (key === WAVE_LYRICS_KEY) {
        if (track.lyrics) clearErrorIn(errors, path, key)
      } else if (track.results.has(key)) {
        clearErrorIn(errors, path, key)
      }
    }
  }

  const next: WaveLocalState = {
    card: { etag: response.etag, snapshot: rawServer },
    pending,
    errors,
  }
  return {
    state: next,
    working: composeSnapshot(next),
    conflicts,
    needsPut: hasActivePending(next),
  }
}

/** True when the confirmed card entry matches the library file signature. */
export function waveTrackMatchesSignature(state: WaveLocalState, path: string, currentSig: string): boolean {
  return effectiveTrack(state, path)?.sig === currentSig
}

/** Compare two working snapshots (useful for tests and no-op detection). */
export function waveSnapshotsEqual(a: WaveIndexSnapshot, b: WaveIndexSnapshot): boolean {
  return snapshotsEqual(a, b)
}

/** Whether a stored adapter version matches the current compiled descriptor. */
export function isCurrentWaveAdapterVersion(adapter: string, version: WaveAdapterVersion | undefined): boolean {
  const current = currentDescriptorVersion(adapter)
  if (!current || !version) return false
  return versionEqual(version, current)
}

/** Number of local temporary errors currently recorded. */
export function waveTemporaryErrorCount(state: WaveLocalState | null): number {
  if (!state) return 0
  let count = 0
  for (const perPath of state.errors.values()) count += perPath.size
  return count
}

export function isValidWaveAdapterVersion(value: unknown): value is WaveAdapterVersion {
  if (!isRecord(value)) return false
  return versionValid(value as unknown as WaveAdapterVersion) === null
}

export function dequantizeWaveLabels(labels: readonly WaveLabelScore[]): [number, number][] {
  return labels.map(([id, score]) => [id, dequantizeWaveScore(score)])
}

export function isValidWaveAdapterId(value: unknown): value is string {
  return typeof value === 'string' && isValidAdapterId(value)
}

// Re-exported for type-only callers that keep the adapter id close to results.
export type WaveAdapterId = WaveClassifierAdapterId
