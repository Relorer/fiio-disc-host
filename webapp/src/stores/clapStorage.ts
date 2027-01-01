/**
 * Pure serialization and validation for CLAP index data.
 *
 * Separate formats exist so data never gets mistaken for another kind:
 *  - Player map (`format: "clap-index"`, version 1): compact JSON snapshot on
 *    the player card (contract in docs/cardmode-spec.md). Each Float32 vector
 *    is base64 of 512 little-endian Float32 values (2048 bytes); Float32Array
 *    is never serialized directly.
 *  - Local IndexedDB record (`clap-store`, version 3, in clapMerge.ts):
 *    confirmed snapshot + ETag and pending changes.
 *  - Legacy local browser cache (`format: "clap-cache"`, version 2, decode
 *    only; migrated once into `clap-index-v3`): structured-clone blob kept
 *    alongside legacy v1 cache blobs.
 *  - User file (version 1 or 2): import/export JSON with plain `v: number[]`.
 *
 * Decoders are strict: a corrupt or unknown snapshot is rejected as a whole
 * and callers must keep the original bytes instead of overwriting them.
 */
import {
  CLAP_DIM,
  CLAP_MODEL_ID,
  CLAP_WINDOW_COUNTS,
  DEFAULT_CLAP_PROFILE,
  clapProfileKey,
  l2Normalize,
  parseClapProfileKey,
  type ClapProfile,
  type ClapWindowCount,
} from '../domain/clap'

export const CLAP_INDEX_FORMAT = 'clap-index'
export const CLAP_INDEX_VERSION = 1
export const CLAP_CACHE_FORMAT = 'clap-cache'
export const CLAP_CACHE_VERSION = 2
export const CLAP_USER_FILE_VERSION = 2
/** Generation of a profile that has never been cleared. */
export const CLAP_DEFAULT_GENERATION = '0'
export const CLAP_ENTRY_BYTES = CLAP_DIM * 4
export const CLAP_ENTRY_BASE64_LEN = Math.ceil(CLAP_ENTRY_BYTES / 3) * 4
/** Only these model ids may ever be passed to transformers `from_pretrained`. */
export const CLAP_ALLOWED_MODELS: readonly string[] = [CLAP_MODEL_ID]

export interface ClapStoredEntry {
  sig: string
  vector: Float32Array
  at: number
}

export interface ClapBucketState {
  profile: ClapProfile
  generation: string
  updatedAt: number
  entries: Map<string, ClapStoredEntry>
}

export interface ClapIndexSnapshot {
  activeProfileKey: string
  profiles: Map<string, ClapBucketState>
}

export interface ClapCacheBucketState extends ClapBucketState {
  failed: Set<string>
}

export interface ClapCacheState {
  activeProfileKey: string
  profiles: Map<string, ClapCacheBucketState>
}

export interface ClapUserFileState {
  version: 1 | 2
  profile: ClapProfile
  profileKey: string
  entries: Map<string, ClapStoredEntry>
}

export type ClapDecodeResult<T> =
  | { ok: true; value: T }
  | {
      ok: false
      error: string
      /** A rejected snapshot must never be overwritten automatically. */
      preserve: true
    }

export interface ClapIndexEntryWire {
  sig: string
  at: number
  /** Base64 of 2048 bytes: 512 little-endian Float32 values. */
  f32le: string
}

export interface ClapIndexProfileWire {
  profile: ClapProfile
  generation: string
  updatedAt: number
  entries: Record<string, ClapIndexEntryWire>
}

export interface ClapIndexMapV1 {
  format: typeof CLAP_INDEX_FORMAT
  version: typeof CLAP_INDEX_VERSION
  dim: typeof CLAP_DIM
  activeProfileKey: string
  profiles: Record<string, ClapIndexProfileWire>
}

export interface ClapCacheEntryWire {
  sig: string
  at: number
  vector: Float32Array | number[]
}

export interface ClapCacheProfileWire {
  profile: ClapProfile
  generation?: string
  updatedAt: number
  entries: Record<string, ClapCacheEntryWire>
  failed?: string[]
}

export interface ClapCacheBlobV2 {
  format: typeof CLAP_CACHE_FORMAT
  version: typeof CLAP_CACHE_VERSION
  activeProfileKey: string
  profiles: Record<string, ClapCacheProfileWire>
}

export interface ClapUserFileEntryV2 {
  sig: string
  v: number[]
  at: number
}

export interface ClapUserFileV2 {
  version: typeof CLAP_USER_FILE_VERSION
  profile: ClapProfile
  profileKey: string
  model: string
  dim: typeof CLAP_DIM
  entries: Record<string, ClapUserFileEntryV2>
}

export interface LegacyClapCacheV1State {
  profile: ClapProfile
  entries: Map<string, ClapStoredEntry>
  failed: Set<string>
  updatedAt: number
}

function failure<T>(error: string): ClapDecodeResult<T> {
  return { ok: false, error, preserve: true }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function isAllowedClapModel(model: unknown): model is string {
  return typeof model === 'string' && CLAP_ALLOWED_MODELS.includes(model)
}

function readClapProfile(value: unknown): ClapProfile | null {
  if (!isRecord(value)) return null
  if (!isAllowedClapModel(value.model)) return null
  if (value.dtype !== 'q8' && value.dtype !== 'fp32') return null
  const windows = value.windows
  if (typeof windows !== 'number' || !CLAP_WINDOW_COUNTS.includes(windows as ClapWindowCount)) return null
  return { model: value.model, dtype: value.dtype, windows: windows as ClapWindowCount }
}

export function isValidClapProfile(value: unknown): value is ClapProfile {
  return readClapProfile(value) !== null
}

/** A profile key must be canonical and use an allowed model id. */
export function isValidClapProfileKey(key: unknown): boolean {
  if (typeof key !== 'string') return false
  const parsed = parseClapProfileKey(key)
  if (!parsed || !isAllowedClapModel(parsed.model)) return false
  return clapProfileKey(parsed) === key
}

/** Track keys are absolute, non-empty library paths without traversal segments. */
export function isValidClapPathKey(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096) return false
  if (!path.startsWith('/') || hasControlChar(path) || path.includes('//')) return false
  const segments = path.split('/').slice(1)
  if (!segments.length) return false
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isValidGeneration(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !hasControlChar(value)
}

function isValidSig(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !hasControlChar(value)
}

function isMap(value: unknown): boolean {
  return value instanceof Map
}

function isSet(value: unknown): boolean {
  return value instanceof Set
}

/** Encode a 512-d Float32 vector as base64 of 2048 little-endian bytes. */
export function encodeClapVectorF32le(vector: Float32Array): string {
  if (!(vector instanceof Float32Array)) throw new Error('CLAP vector must be a Float32Array')
  if (vector.length !== CLAP_DIM) {
    throw new Error(`CLAP vector must have ${CLAP_DIM} values, got ${vector.length}`)
  }
  const bytes = new Uint8Array(CLAP_ENTRY_BYTES)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < CLAP_DIM; i++) {
    const value = vector[i]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`CLAP vector contains a non-finite value at index ${i}`)
    }
    view.setFloat32(i * 4, value, true)
  }
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

/** Decode base64 little-endian Float32 bytes, rejecting wrong sizes and non-finite values. */
export function decodeClapVectorF32le(encoded: unknown): Float32Array {
  if (typeof encoded !== 'string' || encoded.length !== CLAP_ENTRY_BASE64_LEN) {
    throw new Error(`CLAP f32le must be a base64 string of ${CLAP_ENTRY_BYTES} bytes`)
  }
  if (!BASE64_RE.test(encoded)) throw new Error('CLAP f32le contains invalid base64')
  let binary: string
  try {
    binary = atob(encoded)
  } catch {
    throw new Error('CLAP f32le contains invalid base64')
  }
  if (binary.length !== CLAP_ENTRY_BYTES) {
    throw new Error(`CLAP f32le must decode to ${CLAP_ENTRY_BYTES} bytes, got ${binary.length}`)
  }
  const bytes = new Uint8Array(CLAP_ENTRY_BYTES)
  for (let i = 0; i < CLAP_ENTRY_BYTES; i++) bytes[i] = binary.charCodeAt(i)
  const view = new DataView(bytes.buffer)
  const out = new Float32Array(CLAP_DIM)
  for (let i = 0; i < CLAP_DIM; i++) {
    const value = view.getFloat32(i * 4, true)
    if (!Number.isFinite(value)) throw new Error(`CLAP vector contains a non-finite value at index ${i}`)
    out[i] = value
  }
  return out
}

/** Read a vector from a typed array or JSON array, requiring exactly CLAP_DIM finite values. */
function readClapVector(value: unknown): Float32Array | null {
  if (value instanceof Float32Array) {
    if (value.length !== CLAP_DIM) return null
    const out = new Float32Array(CLAP_DIM)
    for (let i = 0; i < CLAP_DIM; i++) {
      const n = value[i]
      if (typeof n !== 'number' || !Number.isFinite(n)) return null
      out[i] = n
    }
    return out
  }
  if (!Array.isArray(value)) return null
  const list = value as unknown[]
  if (list.length !== CLAP_DIM) return null
  const out = new Float32Array(CLAP_DIM)
  for (let i = 0; i < CLAP_DIM; i++) {
    const n = list[i]
    if (typeof n !== 'number' || !Number.isFinite(n)) return null
    const narrowed = Math.fround(n)
    if (!Number.isFinite(narrowed)) return null
    out[i] = n
  }
  return out
}

function readFiniteVectorNumbers(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null
  const list = value as unknown[]
  if (list.length !== CLAP_DIM) return null
  const out = new Array<number>(CLAP_DIM).fill(0)
  for (let i = 0; i < CLAP_DIM; i++) {
    const n = list[i]
    if (typeof n !== 'number' || !Number.isFinite(n)) return null
    if (!Number.isFinite(Math.fround(n))) return null
    out[i] = n
  }
  return out
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof text !== 'string') return { ok: false, error: 'CLAP JSON must be a string' }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (err) {
    return { ok: false, error: `Invalid CLAP JSON: ${errorMessage(err)}` }
  }
}

function profileStateValid(profile: ClapProfile, key: string): boolean {
  return isValidClapProfile(profile) && isValidClapProfileKey(key) && clapProfileKey(profile) === key
}

/** Serialize the player map snapshot without dropping empty cleared profiles. */
export function encodeClapIndexMap(state: ClapIndexSnapshot): ClapIndexMapV1 {
  if (!isValidClapProfileKey(state.activeProfileKey)) {
    throw new Error(`Invalid active CLAP profile key: ${state.activeProfileKey}`)
  }
  const profiles: Record<string, ClapIndexProfileWire> = {}
  for (const [key, bucket] of state.profiles) {
    if (!profileStateValid(bucket.profile, key)) {
      throw new Error(`CLAP profile does not match its key: ${key}`)
    }
    if (!isValidGeneration(bucket.generation)) throw new Error(`Invalid CLAP generation for ${key}`)
    if (!isValidTimestamp(bucket.updatedAt)) throw new Error(`Invalid CLAP updatedAt for ${key}`)
    if (!isMap(bucket.entries)) throw new Error(`Invalid CLAP entries for ${key}`)
    // An untouched empty profile carries no information; a cleared profile does.
    if (bucket.entries.size === 0 && bucket.generation === CLAP_DEFAULT_GENERATION) continue
    const entries: Record<string, ClapIndexEntryWire> = {}
    for (const [path, entry] of bucket.entries) {
      if (!isValidClapPathKey(path)) throw new Error(`Invalid CLAP path key: ${String(path)}`)
      if (!isValidSig(entry.sig)) throw new Error(`Invalid CLAP signature at ${path}`)
      if (!isValidTimestamp(entry.at)) throw new Error(`Invalid CLAP timestamp at ${path}`)
      entries[path] = {
        sig: entry.sig,
        at: entry.at,
        f32le: encodeClapVectorF32le(entry.vector),
      }
    }
    profiles[key] = {
      profile: { model: bucket.profile.model, dtype: bucket.profile.dtype, windows: bucket.profile.windows },
      generation: bucket.generation,
      updatedAt: bucket.updatedAt,
      entries,
    }
  }
  return {
    format: CLAP_INDEX_FORMAT,
    version: CLAP_INDEX_VERSION,
    dim: CLAP_DIM,
    activeProfileKey: state.activeProfileKey,
    profiles,
  }
}

export function serializeClapIndexMap(state: ClapIndexSnapshot): string {
  return JSON.stringify(encodeClapIndexMap(state))
}

function decodeIndexEntry(path: string, raw: unknown): ClapStoredEntry | string {
  if (!isValidClapPathKey(path)) return `Invalid CLAP path key: ${JSON.stringify(path)}`
  if (!isRecord(raw)) return `Invalid CLAP entry at ${path}`
  if (!isValidSig(raw.sig)) return `Invalid CLAP signature at ${path}`
  if (!isValidTimestamp(raw.at)) return `Invalid CLAP timestamp at ${path}`
  if (typeof raw.f32le !== 'string') return `Invalid CLAP f32le at ${path}`
  let vector: Float32Array
  try {
    vector = decodeClapVectorF32le(raw.f32le)
  } catch (err) {
    return `Invalid CLAP f32le at ${path}: ${errorMessage(err)}`
  }
  return { sig: raw.sig, vector, at: raw.at }
}

export function decodeClapIndexMap(raw: unknown): ClapDecodeResult<ClapIndexSnapshot> {
  if (!isRecord(raw)) return failure('CLAP map snapshot must be an object')
  if (raw.format !== CLAP_INDEX_FORMAT) {
    return failure(`Unknown CLAP map format: ${JSON.stringify(raw.format)}`)
  }
  if (raw.version !== CLAP_INDEX_VERSION) {
    return failure(`Unsupported CLAP map version: ${JSON.stringify(raw.version)}`)
  }
  if (raw.dim !== CLAP_DIM) {
    return failure(`Unsupported CLAP map dimension: ${JSON.stringify(raw.dim)}`)
  }
  const activeProfileKey = raw.activeProfileKey
  if (typeof activeProfileKey !== 'string' || !isValidClapProfileKey(activeProfileKey)) {
    return failure('Invalid active CLAP profile key in map snapshot')
  }
  if (!isRecord(raw.profiles)) return failure('CLAP map profiles must be an object')
  const profiles = new Map<string, ClapBucketState>()
  for (const [key, item] of Object.entries(raw.profiles)) {
    if (!isValidClapProfileKey(key)) return failure(`Invalid CLAP profile key: ${key}`)
    if (!isRecord(item)) return failure(`Invalid CLAP profile entry: ${key}`)
    const profile = readClapProfile(item.profile)
    if (!profile) return failure(`Invalid CLAP profile for key: ${key}`)
    if (clapProfileKey(profile) !== key) return failure(`CLAP profile does not match its key: ${key}`)
    if (!isValidGeneration(item.generation)) return failure(`Invalid CLAP generation for key: ${key}`)
    if (!isValidTimestamp(item.updatedAt)) return failure(`Invalid CLAP updatedAt for key: ${key}`)
    if (!isRecord(item.entries)) return failure(`Invalid CLAP entries for key: ${key}`)
    const entries = new Map<string, ClapStoredEntry>()
    for (const [path, entryRaw] of Object.entries(item.entries)) {
      const entry = decodeIndexEntry(path, entryRaw)
      if (typeof entry === 'string') return failure(entry)
      entries.set(path, entry)
    }
    profiles.set(key, { profile, generation: item.generation, updatedAt: item.updatedAt, entries })
  }
  return { ok: true, value: { activeProfileKey, profiles } }
}

export function parseClapIndexMap(text: string): ClapDecodeResult<ClapIndexSnapshot> {
  const parsed = parseJson(text)
  if (!parsed.ok) return failure(parsed.error)
  return decodeClapIndexMap(parsed.value)
}

/** Serialize the local IndexedDB cache blob (structured clone keeps typed arrays). */
export function encodeClapCache(state: ClapCacheState): ClapCacheBlobV2 {
  if (!isValidClapProfileKey(state.activeProfileKey)) {
    throw new Error(`Invalid active CLAP profile key: ${state.activeProfileKey}`)
  }
  const profiles: Record<string, ClapCacheProfileWire> = {}
  for (const [key, bucket] of state.profiles) {
    if (!profileStateValid(bucket.profile, key)) {
      throw new Error(`CLAP profile does not match its key: ${key}`)
    }
    if (!isValidGeneration(bucket.generation)) throw new Error(`Invalid CLAP generation for ${key}`)
    if (!isValidTimestamp(bucket.updatedAt)) throw new Error(`Invalid CLAP updatedAt for ${key}`)
    if (!isMap(bucket.entries)) throw new Error(`Invalid CLAP entries for ${key}`)
    if (!isSet(bucket.failed)) throw new Error(`Invalid CLAP failed set for ${key}`)
    if (bucket.entries.size === 0 && bucket.failed.size === 0 && bucket.generation === CLAP_DEFAULT_GENERATION) {
      continue
    }
    const entries: Record<string, ClapCacheEntryWire> = {}
    for (const [path, entry] of bucket.entries) {
      if (!isValidClapPathKey(path)) throw new Error(`Invalid CLAP path key: ${String(path)}`)
      if (!isValidSig(entry.sig)) throw new Error(`Invalid CLAP signature at ${path}`)
      if (!isValidTimestamp(entry.at)) throw new Error(`Invalid CLAP timestamp at ${path}`)
      const vector = readClapVector(entry.vector)
      if (!vector) throw new Error(`Invalid CLAP vector at ${path}`)
      entries[path] = { sig: entry.sig, at: entry.at, vector }
    }
    const failed: string[] = []
    for (const path of bucket.failed) {
      if (!isValidClapPathKey(path)) throw new Error(`Invalid CLAP failed path: ${String(path)}`)
      failed.push(path)
    }
    profiles[key] = {
      profile: { model: bucket.profile.model, dtype: bucket.profile.dtype, windows: bucket.profile.windows },
      generation: bucket.generation,
      updatedAt: bucket.updatedAt,
      entries,
      failed,
    }
  }
  return {
    format: CLAP_CACHE_FORMAT,
    version: CLAP_CACHE_VERSION,
    activeProfileKey: state.activeProfileKey,
    profiles,
  }
}

function decodeCacheEntry(path: string, raw: unknown): ClapStoredEntry | string {
  if (!isValidClapPathKey(path)) return `Invalid CLAP path key: ${JSON.stringify(path)}`
  if (!isRecord(raw)) return `Invalid CLAP cache entry at ${path}`
  if (!isValidSig(raw.sig)) return `Invalid CLAP signature at ${path}`
  if (!isValidTimestamp(raw.at)) return `Invalid CLAP timestamp at ${path}`
  const vector = readClapVector(raw.vector)
  if (!vector) return `Invalid CLAP vector at ${path}`
  return { sig: raw.sig, vector, at: raw.at }
}

function decodeFailedPaths(raw: unknown, key: string): Set<string> | string {
  if (raw === undefined) return new Set()
  if (!Array.isArray(raw)) return `Invalid CLAP failed list for key: ${key}`
  const failed = new Set<string>()
  for (const path of raw) {
    if (!isValidClapPathKey(path)) return `Invalid CLAP failed path in key: ${key}`
    failed.add(path)
  }
  return failed
}

/**
 * Decode a local cache blob. Accepts the new `clap-cache` marker and the
 * previous marker-less v2 IndexedDB shape; rejects map and user file shapes.
 */
export function decodeClapCache(raw: unknown): ClapDecodeResult<ClapCacheState> {
  if (!isRecord(raw)) return failure('CLAP cache must be an object')
  if (raw.format !== undefined && raw.format !== CLAP_CACHE_FORMAT) {
    return failure(`Unknown CLAP cache format: ${JSON.stringify(raw.format)}`)
  }
  if (raw.version !== CLAP_CACHE_VERSION) {
    return failure(`Unsupported CLAP cache version: ${JSON.stringify(raw.version)}`)
  }
  const activeProfileKey = raw.activeProfileKey
  if (typeof activeProfileKey !== 'string' || !isValidClapProfileKey(activeProfileKey)) {
    return failure('Invalid active CLAP profile key in cache')
  }
  if (!isRecord(raw.profiles)) return failure('CLAP cache profiles must be an object')
  const profiles = new Map<string, ClapCacheBucketState>()
  for (const [key, item] of Object.entries(raw.profiles)) {
    if (!isValidClapProfileKey(key)) return failure(`Invalid CLAP profile key: ${key}`)
    if (!isRecord(item)) return failure(`Invalid CLAP cache profile entry: ${key}`)
    const profile = item.profile === undefined ? parseClapProfileKey(key) : readClapProfile(item.profile)
    if (!profile) return failure(`Invalid CLAP profile for key: ${key}`)
    if (clapProfileKey(profile) !== key) return failure(`CLAP profile does not match its key: ${key}`)
    const generation = item.generation === undefined ? CLAP_DEFAULT_GENERATION : item.generation
    if (!isValidGeneration(generation)) return failure(`Invalid CLAP generation for key: ${key}`)
    if (!isValidTimestamp(item.updatedAt)) return failure(`Invalid CLAP updatedAt for key: ${key}`)
    if (!isRecord(item.entries)) return failure(`Invalid CLAP cache entries for key: ${key}`)
    const entries = new Map<string, ClapStoredEntry>()
    for (const [path, entryRaw] of Object.entries(item.entries)) {
      const entry = decodeCacheEntry(path, entryRaw)
      if (typeof entry === 'string') return failure(entry)
      entries.set(path, entry)
    }
    const failed = decodeFailedPaths(item.failed, key)
    if (typeof failed === 'string') return failure(failed)
    profiles.set(key, { profile, generation, updatedAt: item.updatedAt, entries, failed })
  }
  return { ok: true, value: { activeProfileKey, profiles } }
}

/** Decode the legacy single-profile v1 cache blob (migrated once on load). */
export function decodeLegacyClapCacheV1(raw: unknown): ClapDecodeResult<LegacyClapCacheV1State> {
  if (!isRecord(raw)) return failure('Legacy CLAP cache must be an object')
  if (raw.version !== 1) return failure('Unsupported legacy CLAP cache version')
  let model: string = CLAP_MODEL_ID
  if (raw.model !== undefined) {
    if (!isAllowedClapModel(raw.model)) return failure('Invalid legacy CLAP cache model')
    model = raw.model
  }
  if (!isRecord(raw.entries)) return failure('Invalid legacy CLAP cache entries')
  const entries = new Map<string, ClapStoredEntry>()
  for (const [path, entryRaw] of Object.entries(raw.entries)) {
    const entry = decodeCacheEntry(path, entryRaw)
    if (typeof entry === 'string') return failure(entry)
    entries.set(path, entry)
  }
  const failed = decodeFailedPaths(raw.failed, 'legacy')
  if (typeof failed === 'string') return failure(failed)
  return {
    ok: true,
    value: {
      profile: {
        model,
        dtype: DEFAULT_CLAP_PROFILE.dtype,
        windows: DEFAULT_CLAP_PROFILE.windows,
      },
      entries,
      failed,
      updatedAt: 0,
    },
  }
}

/** Export one profile as user file v2 with plain `v: number[]` (rounded for size). */
export function encodeClapUserFileV2(
  profile: ClapProfile,
  entries: ReadonlyMap<string, ClapStoredEntry>,
): ClapUserFileV2 {
  if (!isValidClapProfile(profile)) throw new Error('Invalid CLAP profile')
  const profileKey = clapProfileKey(profile)
  if (!isValidClapProfileKey(profileKey)) throw new Error('Invalid CLAP profile key')
  if (!isMap(entries)) throw new Error('CLAP entries must be a Map')
  const out: Record<string, ClapUserFileEntryV2> = {}
  for (const [path, entry] of entries) {
    if (!isValidClapPathKey(path)) throw new Error(`Invalid CLAP path key: ${String(path)}`)
    if (!isValidSig(entry.sig)) throw new Error(`Invalid CLAP signature at ${path}`)
    if (!isValidTimestamp(entry.at)) throw new Error(`Invalid CLAP timestamp at ${path}`)
    const vector = readClapVector(entry.vector)
    if (!vector) throw new Error(`Invalid CLAP vector at ${path}`)
    out[path] = {
      sig: entry.sig,
      v: Array.from(vector, (n) => Math.round(n * 10000) / 10000),
      at: entry.at,
    }
  }
  return {
    version: CLAP_USER_FILE_VERSION,
    profile: { model: profile.model, dtype: profile.dtype, windows: profile.windows },
    profileKey,
    model: profile.model,
    dim: CLAP_DIM,
    entries: out,
  }
}

export function serializeClapUserFileV2(profile: ClapProfile, entries: ReadonlyMap<string, ClapStoredEntry>): string {
  return JSON.stringify(encodeClapUserFileV2(profile, entries))
}

function decodeUserProfile(raw: Record<string, unknown>, version: 1 | 2): ClapProfile | string {
  if (version === 1) {
    if (raw.profile !== undefined || raw.profileKey !== undefined) {
      return 'Legacy v1 CLAP user file cannot contain profile metadata'
    }
    if (raw.model !== undefined && !isAllowedClapModel(raw.model)) {
      return 'Invalid CLAP model in user file'
    }
    const model = raw.model === undefined ? CLAP_MODEL_ID : raw.model
    if (!isAllowedClapModel(model)) return 'Invalid CLAP model in user file'
    return { model, dtype: DEFAULT_CLAP_PROFILE.dtype, windows: DEFAULT_CLAP_PROFILE.windows }
  }

  let profile: ClapProfile | null = null
  if (raw.profile !== undefined) {
    profile = readClapProfile(raw.profile)
    if (!profile) return 'Invalid CLAP profile in user file'
  }
  if (raw.profileKey !== undefined) {
    if (typeof raw.profileKey !== 'string' || !isValidClapProfileKey(raw.profileKey)) {
      return 'Invalid CLAP profile key in user file'
    }
    const fromKey = parseClapProfileKey(raw.profileKey)
    if (!fromKey) return 'Invalid CLAP profile key in user file'
    if (profile && clapProfileKey(profile) !== raw.profileKey) {
      return 'CLAP profile key does not match profile in user file'
    }
    profile = profile ?? fromKey
  }
  if (raw.model !== undefined && !isAllowedClapModel(raw.model)) {
    return 'Invalid CLAP model in user file'
  }
  if (!profile) {
    if (!isAllowedClapModel(raw.model)) return 'CLAP user file is missing a valid model'
    profile = { model: raw.model, dtype: DEFAULT_CLAP_PROFILE.dtype, windows: DEFAULT_CLAP_PROFILE.windows }
  }
  if (raw.model !== undefined && raw.model !== profile.model) {
    return 'CLAP model does not match profile in user file'
  }
  if (!isValidClapProfileKey(clapProfileKey(profile))) return 'Invalid CLAP profile in user file'
  return profile
}

/** Decode a v1 or v2 user export file. Invalid entries reject the whole file. */
export function decodeClapUserFile(raw: unknown): ClapDecodeResult<ClapUserFileState> {
  if (!isRecord(raw)) return failure('CLAP user file must be an object')
  const version = raw.version
  if (version !== 1 && version !== 2) {
    return failure(`Unsupported CLAP user file version: ${JSON.stringify(version)}`)
  }
  if (raw.dim !== undefined && raw.dim !== CLAP_DIM) {
    return failure(`Unsupported CLAP user file dimension: ${JSON.stringify(raw.dim)}`)
  }
  const profile = decodeUserProfile(raw, version)
  if (typeof profile === 'string') return failure(profile)
  if (!isRecord(raw.entries)) return failure('CLAP user file entries must be an object')
  const entries = new Map<string, ClapStoredEntry>()
  for (const [path, item] of Object.entries(raw.entries)) {
    if (!isValidClapPathKey(path)) return failure(`Invalid CLAP path key: ${JSON.stringify(path)}`)
    if (!isRecord(item)) return failure(`Invalid CLAP entry at ${path}`)
    const numbers = readFiniteVectorNumbers(item.v)
    if (!numbers) return failure(`Invalid CLAP vector at ${path}`)
    let sig = ''
    if (item.sig !== undefined) {
      if (!isValidSig(item.sig)) return failure(`Invalid CLAP signature at ${path}`)
      sig = item.sig
    }
    let at = 0
    if (item.at !== undefined) {
      if (!isValidTimestamp(item.at)) return failure(`Invalid CLAP timestamp at ${path}`)
      at = item.at
    }
    entries.set(path, { sig, vector: l2Normalize(numbers), at })
  }
  return {
    ok: true,
    value: {
      version,
      profile,
      profileKey: clapProfileKey(profile),
      entries,
    },
  }
}

export function parseClapUserFile(text: string): ClapDecodeResult<ClapUserFileState> {
  const parsed = parseJson(text)
  if (!parsed.ok) return failure(parsed.error)
  return decodeClapUserFile(parsed.value)
}
