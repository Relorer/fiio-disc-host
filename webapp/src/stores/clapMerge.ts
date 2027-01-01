/**
 * Pure local-store, migration and merge rules for CLAP indexes on the player.
 *
 * The browser keeps one `clap-index-v3` record in IndexedDB:
 *  - the last confirmed player snapshot and its strong ETag;
 *  - local pending entries per profile/path (not yet confirmed on the player);
 *  - the locally selected profile, failed paths and the completed-migration flag.
 *
 * Legacy `clap-index-v2` (or `clap-index-v1` with effective defaults) is read
 * once into pending "once" additions. The source keys are deleted only after
 * the v3 record was reliably saved. An existing v3 record, even an empty one,
 * always wins and prevents a second migration.
 *
 * Merge rules are deliberately per profile and per path:
 *  - a fresh card receives only pending entries;
 *  - migration only fills missing paths and never replaces existing card data;
 *  - unchanged card paths accept explicit local writes/imports;
 *  - competing changes prefer a known current file signature
 *    (`durationMs:addedAt`), then the larger `at` for equal signatures, and
 *    otherwise keep the card;
 *  - profiles are never chosen wholesale by `updatedAt`;
 *  - a changed generation cancels stale operations/results and reports a conflict.
 */
import { DEFAULT_CLAP_PROFILE, clapProfileKey, parseClapProfileKey, type ClapProfile } from '../domain/clap'
import {
  CLAP_DEFAULT_GENERATION,
  decodeClapCache,
  decodeClapIndexMap,
  decodeClapVectorF32le,
  decodeLegacyClapCacheV1,
  encodeClapIndexMap,
  encodeClapVectorF32le,
  isValidClapPathKey,
  isValidClapProfile,
  isValidClapProfileKey,
  type ClapBucketState,
  type ClapCacheState,
  type ClapDecodeResult,
  type ClapIndexEntryWire,
  type ClapIndexMapV1,
  type ClapIndexSnapshot,
  type ClapStoredEntry,
  type ClapUserFileState,
} from './clapStorage'

export const CLAP_STORE_FORMAT = 'clap-store'
export const CLAP_STORE_VERSION = 3
export const CLAP_STORE_KEY = 'clap-index-v3'
export const CLAP_LEGACY_V2_KEY = 'clap-index-v2'
export const CLAP_LEGACY_V1_KEY = 'clap-index-v1'

export interface ClapPendingEntry extends ClapStoredEntry {
  /**
   * One-time legacy migration addition: it only fills a path that is still
   * missing on the card and never replaces existing card data.
   */
  once?: boolean
}

export interface ClapLocalProfileState {
  profile: ClapProfile
  generation: string
  pending: Map<string, ClapPendingEntry>
  failed: Set<string>
  updatedAt: number
}

export interface ClapLocalState {
  migrationDone: boolean
  activeProfileKey: string
  card: {
    etag: string | null
    snapshot: ClapIndexSnapshot
  }
  profiles: Map<string, ClapLocalProfileState>
}

export interface ClapLocalPendingWire extends ClapIndexEntryWire {
  once?: boolean
}

export interface ClapLocalProfileWire {
  profile: ClapProfile
  generation: string
  updatedAt: number
  pending: Record<string, ClapLocalPendingWire>
  failed: string[]
}

export interface ClapLocalRecordWire {
  format: typeof CLAP_STORE_FORMAT
  version: typeof CLAP_STORE_VERSION
  migrationDone: boolean
  activeProfileKey: string
  cardEtag: string | null
  card: ClapIndexMapV1
  profiles: Record<string, ClapLocalProfileWire>
}

export type ClapCurrentSignatures = ReadonlyMap<string, string> | Readonly<Record<string, string>>

export interface ClapLocalEntryChange {
  profileKey: string
  path: string
  entry: ClapStoredEntry
  /** Expected profile generation; stale results from an older run are ignored. */
  generation?: string
  once?: boolean
  now?: number
}

export interface ClapLocalFailedChange {
  profileKey: string
  path: string
  failed: boolean
  generation?: string
  now?: number
}

export interface ClapClearLocalOptions {
  /** Explicit label for an idempotent Clear retry; omitted -> fresh unique label. */
  generation?: string
  now?: number
}

export interface ClapPutPlan {
  snapshot: ClapIndexSnapshot
  body: string
  ifMatch: string | null
  ifNoneMatch: string | null
}

export interface ClapServerResponse {
  etag: string | null
  snapshot: ClapIndexSnapshot | null
}

export interface ClapMergeConflict {
  kind: 'generation' | 'path'
  profileKey: string
  path?: string
  localGeneration?: string
  serverGeneration?: string
  reason?: 'tie' | 'sig-mismatch' | 'older' | 'server-newer'
}

export interface ClapServerMergeResult {
  state: ClapLocalState
  working: ClapIndexSnapshot
  conflicts: ClapMergeConflict[]
  needsPut: boolean
}

export interface ClapLocalStoreIO {
  get(key: string): Promise<unknown>
  /** Resolves to `false` or rejects when the value was not reliably saved. */
  set(key: string, value: unknown): Promise<boolean>
  delete(key: string): Promise<unknown>
}

export interface ClapLoadResult {
  ok: boolean
  state?: ClapLocalState
  source?: 'v3' | 'v2' | 'v1' | 'empty'
  error?: string
  preserve?: true
}

export interface ClapLocalMigrationInput {
  v3?: unknown
  v2?: unknown
  v1?: unknown
  activeProfileKey?: string
}

export type ClapLocalMigrationResult =
  | {
      ok: true
      state: ClapLocalState
      source: 'v3' | 'v2' | 'v1' | 'empty'
      legacyKeys: string[]
    }
  | { ok: false; error: string; preserve: true; source?: 'v3' }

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

function isValidGeneration(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !hasControlChar(value)
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isValidSig(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !hasControlChar(value)
}

function isValidEtag(value: unknown): value is string | null {
  if (value === null) return true
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !hasControlChar(value)
}

function copyProfile(profile: ClapProfile): ClapProfile {
  return { model: profile.model, dtype: profile.dtype, windows: profile.windows }
}

function cloneEntry(entry: ClapStoredEntry): ClapStoredEntry {
  return { sig: entry.sig, at: entry.at, vector: entry.vector.slice() }
}

function clonePending(entry: ClapPendingEntry): ClapPendingEntry {
  const out: ClapPendingEntry = { sig: entry.sig, at: entry.at, vector: entry.vector.slice() }
  if (entry.once) out.once = true
  return out
}

function cloneBucketEntries(entries: ReadonlyMap<string, ClapStoredEntry>): Map<string, ClapStoredEntry> {
  const out = new Map<string, ClapStoredEntry>()
  for (const [path, entry] of entries) out.set(path, cloneEntry(entry))
  return out
}

function cloneSnapshot(snapshot: ClapIndexSnapshot): ClapIndexSnapshot {
  const profiles = new Map<string, ClapBucketState>()
  for (const [key, bucket] of snapshot.profiles) {
    profiles.set(key, {
      profile: copyProfile(bucket.profile),
      generation: bucket.generation,
      updatedAt: bucket.updatedAt,
      entries: cloneBucketEntries(bucket.entries),
    })
  }
  return { activeProfileKey: snapshot.activeProfileKey, profiles }
}

function cloneLocalProfile(profile: ClapLocalProfileState): ClapLocalProfileState {
  const pending = new Map<string, ClapPendingEntry>()
  for (const [path, entry] of profile.pending) pending.set(path, clonePending(entry))
  return {
    profile: copyProfile(profile.profile),
    generation: profile.generation,
    pending,
    failed: new Set(profile.failed),
    updatedAt: profile.updatedAt,
  }
}

function sameVector(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function entriesEqual(a: ClapStoredEntry, b: ClapStoredEntry): boolean {
  return a.sig === b.sig && a.at === b.at && sameVector(a.vector, b.vector)
}

function lookupSignature(signatures: ClapCurrentSignatures | undefined, path: string): string | undefined {
  if (!signatures) return undefined
  if (signatures instanceof Map) {
    const value: unknown = signatures.get(path)
    return typeof value === 'string' ? value : undefined
  }
  if (!Object.prototype.hasOwnProperty.call(signatures, path)) return undefined
  const value: unknown = (signatures as Record<string, unknown>)[path]
  return typeof value === 'string' ? value : undefined
}

/** Format the file signature used by the library (`durationMs:addedAt`). */
export function makeClapFileSignature(
  durationMs: number | null | undefined,
  addedAt: number | null | undefined,
): string {
  return `${durationMs ?? 0}:${addedAt ?? 0}`
}

/**
 * Stable unique generation label that also works on plain HTTP. Uses
 * `crypto.getRandomValues` when available, never `crypto.subtle`.
 */
export function createClapGeneration(now = Date.now()): string {
  const bytes = new Uint8Array(8)
  const cryptoObj = (globalThis as unknown as { crypto?: Crypto }).crypto
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  let random = ''
  for (const byte of bytes) random += byte.toString(16).padStart(2, '0')
  return `clear-${Math.max(0, Math.floor(now)).toString(36)}-${random}`
}

export function emptyClapLocalState(opts: { activeProfileKey?: string; migrationDone?: boolean } = {}): ClapLocalState {
  const activeProfileKey = opts.activeProfileKey ?? clapProfileKey(DEFAULT_CLAP_PROFILE)
  if (!isValidClapProfileKey(activeProfileKey)) {
    throw new Error(`Invalid active CLAP profile key: ${activeProfileKey}`)
  }
  return {
    migrationDone: opts.migrationDone ?? true,
    activeProfileKey,
    card: {
      etag: null,
      snapshot: { activeProfileKey, profiles: new Map() },
    },
    profiles: new Map(),
  }
}

export function encodeClapLocalRecord(state: ClapLocalState): ClapLocalRecordWire {
  if (typeof state.migrationDone !== 'boolean') throw new Error('Invalid CLAP migration flag')
  if (!isValidClapProfileKey(state.activeProfileKey)) {
    throw new Error(`Invalid active CLAP profile key: ${state.activeProfileKey}`)
  }
  if (!isValidEtag(state.card.etag)) throw new Error('Invalid CLAP card ETag')
  const card = encodeClapIndexMap(state.card.snapshot)
  const profiles: Record<string, ClapLocalProfileWire> = {}
  for (const [key, local] of state.profiles) {
    if (!isValidClapProfileKey(key)) throw new Error(`Invalid CLAP local profile key: ${key}`)
    if (!isValidClapProfile(local.profile) || clapProfileKey(local.profile) !== key) {
      throw new Error(`CLAP local profile does not match its key: ${key}`)
    }
    if (!isValidGeneration(local.generation)) {
      throw new Error(`Invalid CLAP local generation for ${key}`)
    }
    if (!isValidTimestamp(local.updatedAt)) {
      throw new Error(`Invalid CLAP local updatedAt for ${key}`)
    }
    const pending: Record<string, ClapLocalPendingWire> = {}
    for (const [path, entry] of local.pending) {
      if (!isValidClapPathKey(path)) throw new Error('Invalid CLAP pending path')
      if (!isValidSig(entry.sig)) throw new Error(`Invalid CLAP pending signature at ${path}`)
      if (!isValidTimestamp(entry.at)) throw new Error(`Invalid CLAP pending timestamp at ${path}`)
      const wire: ClapLocalPendingWire = {
        sig: entry.sig,
        at: entry.at,
        f32le: encodeClapVectorF32le(entry.vector),
      }
      if (entry.once) wire.once = true
      pending[path] = wire
    }
    const failed: string[] = []
    for (const path of local.failed) {
      if (!isValidClapPathKey(path)) throw new Error('Invalid CLAP failed path')
      failed.push(path)
    }
    profiles[key] = {
      profile: copyProfile(local.profile),
      generation: local.generation,
      updatedAt: local.updatedAt,
      pending,
      failed,
    }
  }
  return {
    format: CLAP_STORE_FORMAT,
    version: CLAP_STORE_VERSION,
    migrationDone: state.migrationDone,
    activeProfileKey: state.activeProfileKey,
    cardEtag: state.card.etag,
    card,
    profiles,
  }
}

export function serializeClapLocalRecord(state: ClapLocalState): string {
  return JSON.stringify(encodeClapLocalRecord(state))
}

function failDecode<T>(error: string): ClapDecodeResult<T> {
  return { ok: false, error, preserve: true }
}

function decodeLocalPendingEntry(path: string, raw: unknown): ClapPendingEntry | string {
  if (!isValidClapPathKey(path)) return `Invalid CLAP pending path key: ${JSON.stringify(path)}`
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return `Invalid CLAP pending entry at ${path}`
  }
  const item = raw as Record<string, unknown>
  if (!isValidSig(item.sig)) return `Invalid CLAP pending signature at ${path}`
  if (!isValidTimestamp(item.at)) return `Invalid CLAP pending timestamp at ${path}`
  if (typeof item.f32le !== 'string') return `Invalid CLAP pending f32le at ${path}`
  let vector: Float32Array
  try {
    vector = decodeClapVectorF32le(item.f32le)
  } catch (err) {
    return `Invalid CLAP pending f32le at ${path}: ${errorMessage(err)}`
  }
  if (item.once !== undefined && typeof item.once !== 'boolean') {
    return `Invalid CLAP pending once flag at ${path}`
  }
  const out: ClapPendingEntry = { sig: item.sig, vector, at: item.at }
  if (item.once === true) out.once = true
  return out
}

export function decodeClapLocalRecord(raw: unknown): ClapDecodeResult<ClapLocalState> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return failDecode('CLAP local record must be an object')
  }
  const item = raw as Record<string, unknown>
  if (item.format !== CLAP_STORE_FORMAT) {
    return failDecode(`Unknown CLAP local record format: ${JSON.stringify(item.format)}`)
  }
  if (item.version !== CLAP_STORE_VERSION) {
    return failDecode(`Unsupported CLAP local record version: ${JSON.stringify(item.version)}`)
  }
  if (typeof item.migrationDone !== 'boolean') {
    return failDecode('Invalid CLAP local migration flag')
  }
  if (!isValidClapProfileKey(item.activeProfileKey)) {
    return failDecode('Invalid active CLAP profile key in local record')
  }
  if (!isValidEtag(item.cardEtag)) return failDecode('Invalid CLAP local card ETag')
  const cardDecoded = decodeClapIndexMap(item.card)
  if (!cardDecoded.ok) return failDecode(`Invalid CLAP local card snapshot: ${cardDecoded.error}`)
  if (typeof item.profiles !== 'object' || item.profiles === null || Array.isArray(item.profiles)) {
    return failDecode('CLAP local profiles must be an object')
  }
  const profiles = new Map<string, ClapLocalProfileState>()
  for (const [key, rawProfile] of Object.entries(item.profiles as Record<string, unknown>)) {
    if (!isValidClapProfileKey(key)) return failDecode(`Invalid CLAP local profile key: ${key}`)
    if (typeof rawProfile !== 'object' || rawProfile === null || Array.isArray(rawProfile)) {
      return failDecode(`Invalid CLAP local profile entry: ${key}`)
    }
    const profileRaw = rawProfile as Record<string, unknown>
    const profileCandidate = profileRaw.profile as ClapProfile | undefined
    if (!isValidClapProfile(profileCandidate)) {
      return failDecode(`Invalid CLAP local profile metadata for ${key}`)
    }
    if (clapProfileKey(profileCandidate) !== key) {
      return failDecode(`CLAP local profile does not match its key: ${key}`)
    }
    if (!isValidGeneration(profileRaw.generation)) {
      return failDecode(`Invalid CLAP local generation for ${key}`)
    }
    if (!isValidTimestamp(profileRaw.updatedAt)) {
      return failDecode(`Invalid CLAP local updatedAt for ${key}`)
    }
    if (typeof profileRaw.pending !== 'object' || profileRaw.pending === null || Array.isArray(profileRaw.pending)) {
      return failDecode(`Invalid CLAP local pending map for ${key}`)
    }
    if (!Array.isArray(profileRaw.failed)) return failDecode(`Invalid CLAP local failed list for ${key}`)
    const pending = new Map<string, ClapPendingEntry>()
    for (const [path, pendingRaw] of Object.entries(profileRaw.pending as Record<string, unknown>)) {
      const entry = decodeLocalPendingEntry(path, pendingRaw)
      if (typeof entry === 'string') return failDecode(entry)
      pending.set(path, entry)
    }
    const failed = new Set<string>()
    for (const path of profileRaw.failed) {
      if (!isValidClapPathKey(path)) return failDecode(`Invalid CLAP local failed path in ${key}`)
      failed.add(path)
    }
    profiles.set(key, {
      profile: copyProfile(profileCandidate),
      generation: profileRaw.generation,
      pending,
      failed,
      updatedAt: profileRaw.updatedAt,
    })
  }
  return {
    ok: true,
    value: {
      migrationDone: item.migrationDone,
      activeProfileKey: item.activeProfileKey as string,
      card: { etag: item.cardEtag, snapshot: cardDecoded.value },
      profiles,
    },
  }
}

export function parseClapLocalRecord(text: string): ClapDecodeResult<ClapLocalState> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (err) {
    return failDecode(`Invalid CLAP local JSON: ${errorMessage(err)}`)
  }
  return decodeClapLocalRecord(parsed)
}

function stateFromCache(value: ClapCacheState, now: number): ClapLocalState {
  const activeProfileKey = value.activeProfileKey
  const profiles = new Map<string, ClapLocalProfileState>()
  for (const [key, bucket] of value.profiles) {
    const pending = new Map<string, ClapPendingEntry>()
    for (const [path, entry] of bucket.entries) {
      pending.set(path, { ...cloneEntry(entry), once: true })
    }
    profiles.set(key, {
      profile: copyProfile(bucket.profile),
      generation: bucket.generation,
      pending,
      failed: new Set(bucket.failed),
      updatedAt: isValidTimestamp(bucket.updatedAt) ? bucket.updatedAt : now,
    })
  }
  return {
    migrationDone: true,
    activeProfileKey,
    card: {
      etag: null,
      snapshot: { activeProfileKey, profiles: new Map() },
    },
    profiles,
  }
}

/**
 * Decode v3, or migrate the legacy cache once. A corrupt v3 is preserved and
 * never overwritten by legacy data.
 */
export function migrateClapLocalState(input: ClapLocalMigrationInput, now = Date.now()): ClapLocalMigrationResult {
  if (input.v3 !== undefined) {
    const decoded = decodeClapLocalRecord(input.v3)
    if (!decoded.ok) return { ok: false, error: decoded.error, preserve: true, source: 'v3' }
    return { ok: true, state: decoded.value, source: 'v3', legacyKeys: [] }
  }

  const legacyKeys: string[] = []
  if (input.v2 !== undefined) legacyKeys.push(CLAP_LEGACY_V2_KEY)
  if (input.v1 !== undefined) legacyKeys.push(CLAP_LEGACY_V1_KEY)

  let state: ClapLocalState | null = null
  let source: 'v2' | 'v1' | 'empty' = 'empty'

  if (input.v2 !== undefined) {
    const decodedV2 = decodeClapCache(input.v2)
    if (decodedV2.ok) {
      state = stateFromCache(decodedV2.value, now)
      source = 'v2'
    }
  }
  if (!state && input.v1 !== undefined) {
    const decodedV1 = decodeLegacyClapCacheV1(input.v1)
    if (decodedV1.ok) {
      const value = decodedV1.value
      const profileKey = clapProfileKey(value.profile)
      if (isValidClapProfileKey(profileKey)) {
        const pending = new Map<string, ClapPendingEntry>()
        for (const [path, entry] of value.entries) {
          pending.set(path, { ...cloneEntry(entry), once: true })
        }
        state = {
          migrationDone: true,
          activeProfileKey: profileKey,
          card: {
            etag: null,
            snapshot: { activeProfileKey: profileKey, profiles: new Map() },
          },
          profiles: new Map([
            [
              profileKey,
              {
                profile: copyProfile(value.profile),
                generation: CLAP_DEFAULT_GENERATION,
                pending,
                failed: new Set(value.failed),
                updatedAt: isValidTimestamp(value.updatedAt) && value.updatedAt > 0 ? value.updatedAt : now,
              },
            ],
          ]),
        }
        source = 'v1'
      }
    }
  }

  if (!state) {
    const active = input.activeProfileKey
    if (active !== undefined && !isValidClapProfileKey(active)) {
      return { ok: false, error: 'Invalid fallback CLAP profile key', preserve: true }
    }
    state = emptyClapLocalState({ activeProfileKey: active, migrationDone: true })
  }
  state.migrationDone = true
  return { ok: true, state, source, legacyKeys }
}

async function writeLocalRecord(io: ClapLocalStoreIO, state: ClapLocalState): Promise<boolean> {
  const wire = encodeClapLocalRecord(state)
  try {
    return await io.set(CLAP_STORE_KEY, wire)
  } catch {
    return false
  }
}

/** Persist the whole local state as the single `clap-index-v3` record. */
export async function saveClapLocalState(io: ClapLocalStoreIO, state: ClapLocalState): Promise<boolean> {
  return writeLocalRecord(io, state)
}

/**
 * Load v3, or migrate v2/v1 once and save it as one v3 record. Legacy keys are
 * removed only after the v3 save succeeded, so a crash/failure retries safely.
 */
export async function loadClapLocalState(io: ClapLocalStoreIO, now = Date.now()): Promise<ClapLoadResult> {
  let rawV3: unknown
  try {
    rawV3 = await io.get(CLAP_STORE_KEY)
  } catch (err) {
    return { ok: false, error: `Cannot read CLAP local record: ${errorMessage(err)}`, preserve: true }
  }
  if (rawV3 !== undefined) {
    const decoded = decodeClapLocalRecord(rawV3)
    if (!decoded.ok) return { ok: false, error: decoded.error, preserve: true }
    return { ok: true, state: decoded.value, source: 'v3' }
  }

  let rawV2: unknown
  let rawV1: unknown
  try {
    rawV2 = await io.get(CLAP_LEGACY_V2_KEY)
    if (rawV2 === undefined) {
      rawV1 = await io.get(CLAP_LEGACY_V1_KEY)
    } else if (!decodeClapCache(rawV2).ok) {
      rawV1 = await io.get(CLAP_LEGACY_V1_KEY)
    }
  } catch (err) {
    return { ok: false, error: `Cannot read legacy CLAP cache: ${errorMessage(err)}`, preserve: true }
  }

  const migrated = migrateClapLocalState({ v2: rawV2, v1: rawV1 }, now)
  if (!migrated.ok) return { ok: false, error: migrated.error, preserve: true }

  const saved = await writeLocalRecord(io, migrated.state)
  if (!saved) {
    return { ok: false, error: 'Failed to reliably save CLAP local record', preserve: true }
  }
  for (const key of migrated.legacyKeys) {
    try {
      await io.delete(key)
    } catch {
      // v3 already exists, so a leftover legacy source cannot trigger migration again.
    }
  }
  return { ok: true, state: migrated.state, source: migrated.source }
}

export function selectClapLocalProfile(state: ClapLocalState, profileKey: string): ClapLocalState {
  if (!isValidClapProfileKey(profileKey)) throw new Error(`Invalid CLAP profile key: ${profileKey}`)
  if (state.activeProfileKey === profileKey) return state
  return { ...state, activeProfileKey: profileKey }
}

/** Current effective generation for a profile (used to reject stale late results). */
export function clapLocalGeneration(state: ClapLocalState, profileKey: string): string {
  const local = state.profiles.get(profileKey)
  if (local) return local.generation
  return state.card.snapshot.profiles.get(profileKey)?.generation ?? CLAP_DEFAULT_GENERATION
}

function ensureLocalProfile(
  state: ClapLocalState,
  profileKey: string,
  now: number,
): { state: ClapLocalState; profile: ClapLocalProfileState; profiles: Map<string, ClapLocalProfileState> } {
  const profiles = new Map(state.profiles)
  const existing = profiles.get(profileKey)
  if (existing) {
    const copy = cloneLocalProfile(existing)
    profiles.set(profileKey, copy)
    return { state: { ...state, profiles }, profile: copy, profiles }
  }
  const profile = parseClapProfileKey(profileKey)
  if (!profile) throw new Error(`Invalid CLAP profile key: ${profileKey}`)
  const generation = state.card.snapshot.profiles.get(profileKey)?.generation ?? CLAP_DEFAULT_GENERATION
  const created: ClapLocalProfileState = {
    profile: copyProfile(profile),
    generation,
    pending: new Map(),
    failed: new Set(),
    updatedAt: now,
  }
  profiles.set(profileKey, created)
  return { state: { ...state, profiles }, profile: created, profiles }
}

function validateStoredEntry(entry: ClapStoredEntry): void {
  if (!isValidSig(entry.sig)) throw new Error('Invalid CLAP entry signature')
  if (!isValidTimestamp(entry.at)) throw new Error('Invalid CLAP entry timestamp')
  if (!(entry.vector instanceof Float32Array) || entry.vector.length !== 512) {
    throw new Error('Invalid CLAP entry vector')
  }
  for (const value of entry.vector) {
    if (!Number.isFinite(value)) throw new Error('CLAP entry vector contains a non-finite value')
  }
}

/**
 * Record a normal write for one profile/path as pending. If `generation` is
 * supplied, results from an older (cleared/changed) generation are ignored.
 */
export function applyClapLocalEntry(state: ClapLocalState, change: ClapLocalEntryChange): ClapLocalState {
  if (!isValidClapProfileKey(change.profileKey)) {
    throw new Error(`Invalid CLAP profile key: ${change.profileKey}`)
  }
  if (!isValidClapPathKey(change.path)) throw new Error('Invalid CLAP path')
  validateStoredEntry(change.entry)
  if (change.generation !== undefined && change.generation !== clapLocalGeneration(state, change.profileKey)) {
    return state
  }
  const now = change.now ?? Date.now()
  const ensured = ensureLocalProfile(state, change.profileKey, now)
  const pending = new Map(ensured.profile.pending)
  const nextEntry: ClapPendingEntry = {
    sig: change.entry.sig,
    vector: change.entry.vector.slice(),
    at: change.entry.at,
  }
  if (change.once) nextEntry.once = true
  pending.set(change.path, nextEntry)
  ensured.profile.pending = pending
  ensured.profile.failed.delete(change.path)
  ensured.profile.updatedAt = now
  return ensured.state
}

/** Explicit import: applies every file entry to its own profileKey/path as pending. */
export function applyClapLocalImport(
  state: ClapLocalState,
  file: Pick<ClapUserFileState, 'profileKey' | 'entries'>,
  opts: { generation?: string; now?: number } = {},
): ClapLocalState {
  if (!isValidClapProfileKey(file.profileKey)) {
    throw new Error(`Invalid CLAP import profile key: ${file.profileKey}`)
  }
  if (opts.generation !== undefined && opts.generation !== clapLocalGeneration(state, file.profileKey)) {
    return state
  }
  if (!file.entries.size) return state
  const now = opts.now ?? Date.now()
  const ensured = ensureLocalProfile(state, file.profileKey, now)
  const pending = new Map(ensured.profile.pending)
  for (const [path, entry] of file.entries) {
    if (!isValidClapPathKey(path)) throw new Error('Invalid CLAP import path')
    validateStoredEntry(entry)
    pending.set(path, { sig: entry.sig, vector: entry.vector.slice(), at: entry.at })
    ensured.profile.failed.delete(path)
  }
  ensured.profile.pending = pending
  ensured.profile.updatedAt = now
  return ensured.state
}

export function setClapLocalFailed(state: ClapLocalState, change: ClapLocalFailedChange): ClapLocalState {
  if (!isValidClapProfileKey(change.profileKey)) {
    throw new Error(`Invalid CLAP profile key: ${change.profileKey}`)
  }
  if (!isValidClapPathKey(change.path)) throw new Error('Invalid CLAP path')
  if (change.generation !== undefined && change.generation !== clapLocalGeneration(state, change.profileKey)) {
    return state
  }
  const now = change.now ?? Date.now()
  const existing = state.profiles.get(change.profileKey)
  if (!change.failed && (!existing || !existing.failed.has(change.path))) return state
  if (change.failed && existing?.failed.has(change.path)) return state
  const ensured = ensureLocalProfile(state, change.profileKey, now)
  if (change.failed) ensured.profile.failed.add(change.path)
  else ensured.profile.failed.delete(change.path)
  ensured.profile.updatedAt = now
  return ensured.state
}

/**
 * Clear one profile: install a stable unique generation label, drop its
 * previous pending entries and errors. Repeating Clear with the already
 * accepted label is a no-op and never removes newer entries.
 */
export function clearClapLocalProfile(
  state: ClapLocalState,
  profileKey: string,
  opts: ClapClearLocalOptions = {},
): ClapLocalState {
  if (!isValidClapProfileKey(profileKey)) {
    throw new Error(`Invalid CLAP profile key: ${profileKey}`)
  }
  const now = opts.now ?? Date.now()
  const existing = state.profiles.get(profileKey)
  const cardGeneration = state.card.snapshot.profiles.get(profileKey)?.generation
  if (opts.generation !== undefined) {
    if (!isValidGeneration(opts.generation)) throw new Error('Invalid CLAP generation label')
    if (existing?.generation === opts.generation || (!existing && cardGeneration === opts.generation)) {
      return state
    }
  }
  let generation = opts.generation
  if (generation === undefined) {
    const avoid = new Set<string>()
    if (existing) avoid.add(existing.generation)
    if (cardGeneration) avoid.add(cardGeneration)
    do {
      generation = createClapGeneration(now)
    } while (avoid.has(generation))
  }
  const profile = existing?.profile ?? parseClapProfileKey(profileKey)
  if (!profile) throw new Error(`Invalid CLAP profile key: ${profileKey}`)
  const profiles = new Map(state.profiles)
  profiles.set(profileKey, {
    profile: copyProfile(profile),
    generation,
    pending: new Map(),
    failed: new Set(),
    updatedAt: now,
  })
  return { ...state, profiles }
}

/** Confirmed card state with pending clears/additions overlaid (local view). */
export function composeClapWorkingSnapshot(state: ClapLocalState): ClapIndexSnapshot {
  const profiles = new Map<string, ClapBucketState>()
  const keys = new Set<string>([...state.card.snapshot.profiles.keys(), ...state.profiles.keys()])
  for (const key of keys) {
    const cardBucket = state.card.snapshot.profiles.get(key)
    const local = state.profiles.get(key)
    const baseGen = cardBucket?.generation ?? CLAP_DEFAULT_GENERATION
    if (local && local.generation !== baseGen) {
      // Pending Clear: old confirmed entries are replaced by post-clear pending ones.
      const entries = new Map<string, ClapStoredEntry>()
      for (const [path, entry] of local.pending) {
        entries.set(path, { sig: entry.sig, vector: entry.vector.slice(), at: entry.at })
      }
      profiles.set(key, {
        profile: copyProfile(local.profile),
        generation: local.generation,
        updatedAt: Math.max(cardBucket?.updatedAt ?? 0, local.updatedAt),
        entries,
      })
      continue
    }
    const profile = cardBucket?.profile ?? local?.profile
    if (!profile) continue
    const entries = cardBucket ? cloneBucketEntries(cardBucket.entries) : new Map<string, ClapStoredEntry>()
    if (local) {
      for (const [path, entry] of local.pending) {
        entries.set(path, { sig: entry.sig, vector: entry.vector.slice(), at: entry.at })
      }
    }
    const generation = cardBucket?.generation ?? local?.generation ?? CLAP_DEFAULT_GENERATION
    const hasLocalChanges = Boolean(local && (local.pending.size > 0 || local.generation !== baseGen))
    if (!cardBucket && !hasLocalChanges) continue
    if (!cardBucket && entries.size === 0 && generation === CLAP_DEFAULT_GENERATION) continue
    profiles.set(key, {
      profile: copyProfile(profile),
      generation,
      updatedAt: Math.max(cardBucket?.updatedAt ?? 0, local?.updatedAt ?? 0),
      entries,
    })
  }
  return { activeProfileKey: state.activeProfileKey, profiles }
}

function stateNeedsPut(state: ClapLocalState): boolean {
  for (const [key, local] of state.profiles) {
    if (local.pending.size > 0) return true
    const cardGen = state.card.snapshot.profiles.get(key)?.generation ?? CLAP_DEFAULT_GENERATION
    if (local.generation !== cardGen) return true
  }
  if (state.card.snapshot.profiles.size > 0 && state.activeProfileKey !== state.card.snapshot.activeProfileKey) {
    return true
  }
  return false
}

/** Prepare the single conditional PUT for the player map. */
export function planClapPut(state: ClapLocalState): ClapPutPlan {
  const snapshot = composeClapWorkingSnapshot(state)
  const body = JSON.stringify(encodeClapIndexMap(snapshot))
  const ifMatch = state.card.etag
  return {
    snapshot,
    body,
    ifMatch,
    ifNoneMatch: ifMatch === null ? '*' : null,
  }
}

/**
 * Apply a successful PUT response: the sent snapshot becomes confirmed, while
 * pending entries changed after planning remain pending.
 */
export function confirmClapPut(
  state: ClapLocalState,
  sent: ClapIndexSnapshot,
  newEtag: string,
  now = Date.now(),
): ClapLocalState {
  if (!isValidEtag(newEtag)) throw new Error('Invalid CLAP card ETag')
  const confirmed = cloneSnapshot(sent)
  const profiles = new Map<string, ClapLocalProfileState>()
  for (const [key, local] of state.profiles) {
    const sentBucket = confirmed.profiles.get(key)
    if (!sentBucket || sentBucket.generation !== local.generation) {
      profiles.set(key, cloneLocalProfile(local))
      continue
    }
    const remaining = new Map<string, ClapPendingEntry>()
    for (const [path, pending] of local.pending) {
      const sentEntry = sentBucket.entries.get(path)
      if (sentEntry && entriesEqual(sentEntry, pending)) continue
      remaining.set(path, clonePending(pending))
    }
    const failed = new Set(local.failed)
    for (const path of failed) {
      if (sentBucket.entries.has(path)) failed.delete(path)
    }
    if (remaining.size === 0 && failed.size === 0 && local.generation === sentBucket.generation) {
      continue
    }
    profiles.set(key, {
      profile: copyProfile(local.profile),
      generation: local.generation,
      pending: remaining,
      failed,
      updatedAt: Math.max(local.updatedAt, now),
    })
  }
  return {
    migrationDone: state.migrationDone,
    activeProfileKey: state.activeProfileKey,
    card: { etag: newEtag, snapshot: confirmed },
    profiles,
  }
}

function hasLocalOps(profile: ClapLocalProfileState): boolean {
  return profile.pending.size > 0 || profile.failed.size > 0
}

function chooseCompetingEntry(
  pending: ClapPendingEntry,
  server: ClapStoredEntry,
  currentSig: string | undefined,
): { winner: 'pending' } | { winner: 'server'; reason: ClapMergeConflict['reason'] } {
  if (currentSig !== undefined) {
    const pendingMatches = pending.sig === currentSig
    const serverMatches = server.sig === currentSig
    if (pendingMatches && !serverMatches) return { winner: 'pending' }
    if (serverMatches && !pendingMatches) return { winner: 'server', reason: 'sig-mismatch' }
  }
  if (pending.sig === server.sig) {
    if (pending.at > server.at) return { winner: 'pending' }
    if (server.at > pending.at) return { winner: 'server', reason: 'older' }
    return { winner: 'server', reason: 'tie' }
  }
  return { winner: 'server', reason: 'sig-mismatch' }
}

/**
 * Merge a fetched card snapshot (strong ETag + decoded map) into local state.
 * Paths are compared against the previously confirmed snapshot so concurrent
 * edits resolve per path and never replace other profiles or foreign paths.
 */
export function applyClapServerSnapshot(
  state: ClapLocalState,
  response: ClapServerResponse,
  opts: { now?: number; currentSignatures?: ClapCurrentSignatures } = {},
): ClapServerMergeResult {
  const baseSnapshot = state.card.snapshot
  const serverSnapshot: ClapIndexSnapshot = response.snapshot
    ? cloneSnapshot(response.snapshot)
    : { activeProfileKey: state.activeProfileKey, profiles: new Map() }
  if (!response.snapshot) serverSnapshot.activeProfileKey = state.activeProfileKey
  if (!isValidClapProfileKey(serverSnapshot.activeProfileKey)) {
    throw new Error('Invalid active CLAP profile key in server snapshot')
  }

  const conflicts: ClapMergeConflict[] = []
  const profiles = new Map<string, ClapLocalProfileState>()
  const keys = new Set<string>([
    ...baseSnapshot.profiles.keys(),
    ...serverSnapshot.profiles.keys(),
    ...state.profiles.keys(),
  ])

  for (const key of keys) {
    const baseBucket = baseSnapshot.profiles.get(key)
    const serverBucket = serverSnapshot.profiles.get(key)
    const localProfile = state.profiles.get(key)
    const baseGen = baseBucket?.generation ?? CLAP_DEFAULT_GENERATION
    const serverGen = serverBucket?.generation ?? CLAP_DEFAULT_GENERATION
    const localGen = localProfile?.generation ?? baseGen
    const profile = serverBucket?.profile ?? baseBucket?.profile ?? localProfile?.profile
    if (!profile) continue

    let workingLocal = localProfile ? cloneLocalProfile(localProfile) : null
    const localClearPending = Boolean(localProfile && localProfile.generation !== baseGen)

    if (serverGen === localGen) {
      // Same generation, including a Clear accepted by the player before its
      // response reached us (same stable label -> keep newer pending entries).
    } else if (!localClearPending && localGen === baseGen && serverGen !== baseGen) {
      if (localProfile && hasLocalOps(localProfile)) {
        conflicts.push({
          kind: 'generation',
          profileKey: key,
          localGeneration: localGen,
          serverGeneration: serverGen,
        })
      }
      workingLocal = null
    } else if (localClearPending && serverGen === baseGen) {
      // Local Clear is not on the card yet; keep it pending on top of old card data.
      profiles.set(key, workingLocal as ClapLocalProfileState)
      continue
    } else {
      // Both sides changed to different generations: the card wins.
      conflicts.push({
        kind: 'generation',
        profileKey: key,
        localGeneration: localGen,
        serverGeneration: serverGen,
      })
      workingLocal = null
    }

    if (!workingLocal || workingLocal.generation !== serverGen) continue

    const pending = new Map<string, ClapPendingEntry>()
    const baseForPaths = baseGen === serverGen ? baseBucket : undefined
    for (const [path, pend] of workingLocal.pending) {
      const serverEntry = serverBucket?.entries.get(path)
      const baseEntry = baseForPaths?.entries.get(path)

      if (pend.once) {
        // Migration additions only fill paths still missing on the card.
        if (!serverEntry) pending.set(path, clonePending(pend))
        continue
      }
      if (!serverEntry) {
        pending.set(path, clonePending(pend))
        continue
      }
      if (entriesEqual(serverEntry, pend)) {
        // Already confirmed on the card (e.g. lost PUT response): clear pending.
        continue
      }
      const baseUnchanged =
        baseEntry !== undefined && baseEntry.sig === serverEntry.sig && baseEntry.at === serverEntry.at
      if (baseUnchanged) {
        pending.set(path, clonePending(pend))
        continue
      }
      const choice = chooseCompetingEntry(pend, serverEntry, lookupSignature(opts.currentSignatures, path))
      if (choice.winner === 'pending') {
        pending.set(path, clonePending(pend))
      } else {
        conflicts.push({
          kind: 'path',
          profileKey: key,
          path,
          reason: choice.reason,
        })
      }
    }

    const failed = new Set(workingLocal.failed)
    for (const path of failed) {
      if (pending.has(path) || serverBucket?.entries.has(path)) failed.delete(path)
    }
    if (pending.size === 0 && failed.size === 0 && workingLocal.generation === serverGen) {
      continue
    }
    profiles.set(key, {
      profile: copyProfile(profile),
      generation: workingLocal.generation,
      pending,
      failed,
      updatedAt: workingLocal.updatedAt,
    })
  }

  let active = state.activeProfileKey
  if (serverSnapshot.profiles.size === 0) {
    // Empty card keeps the local selection (migration transfers it there).
    active = state.activeProfileKey
  } else if (baseSnapshot.profiles.size === 0) {
    // Existing card data keeps its own selection.
    active = serverSnapshot.activeProfileKey
  } else if (state.activeProfileKey === baseSnapshot.activeProfileKey) {
    active = serverSnapshot.activeProfileKey
  }

  const next: ClapLocalState = {
    migrationDone: state.migrationDone,
    activeProfileKey: active,
    card: { etag: response.etag, snapshot: serverSnapshot },
    profiles,
  }
  return {
    state: next,
    working: composeClapWorkingSnapshot(next),
    conflicts,
    needsPut: stateNeedsPut(next),
  }
}

/** Whether the local state has changes that still need a PUT to the player. */
export function clapLocalNeedsPut(state: ClapLocalState): boolean {
  return stateNeedsPut(state)
}
