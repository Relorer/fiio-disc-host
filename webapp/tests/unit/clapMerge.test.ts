import { describe, expect, it } from 'vitest'
import { CLAP_DIM, CLAP_MODEL_ID, DEFAULT_CLAP_PROFILE, clapProfileKey, type ClapProfile } from '../../src/domain/clap'
import {
  CLAP_CACHE_FORMAT,
  CLAP_CACHE_VERSION,
  CLAP_DEFAULT_GENERATION,
  CLAP_INDEX_FORMAT,
  CLAP_INDEX_VERSION,
  decodeClapIndexMap,
  encodeClapCache,
  type ClapCacheState,
  type ClapIndexSnapshot,
  type ClapStoredEntry,
  type ClapUserFileState,
} from '../../src/stores/clapStorage'
import {
  CLAP_LEGACY_V1_KEY,
  CLAP_LEGACY_V2_KEY,
  CLAP_STORE_KEY,
  applyClapLocalEntry,
  applyClapLocalImport,
  applyClapServerSnapshot,
  clapLocalGeneration,
  clearClapLocalProfile,
  composeClapWorkingSnapshot,
  confirmClapPut,
  createClapGeneration,
  decodeClapLocalRecord,
  emptyClapLocalState,
  encodeClapLocalRecord,
  loadClapLocalState,
  makeClapFileSignature,
  migrateClapLocalState,
  parseClapLocalRecord,
  planClapPut,
  saveClapLocalState,
  selectClapLocalProfile,
  serializeClapLocalRecord,
  setClapLocalFailed,
  type ClapLocalState,
  type ClapLocalStoreIO,
} from '../../src/stores/clapMerge'

const MODEL = CLAP_MODEL_ID
const Q8_PROFILE = { ...DEFAULT_CLAP_PROFILE }
const FP32_PROFILE = { model: MODEL, dtype: 'fp32' as const, windows: 5 as const }
const KEY_Q8 = clapProfileKey(Q8_PROFILE)
const KEY_FP32 = clapProfileKey(FP32_PROFILE)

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

function snapshot(
  activeProfileKey: string,
  profiles: Record<
    string,
    {
      profile: ClapProfile
      generation?: string
      updatedAt?: number
      entries?: Record<string, ClapStoredEntry>
    }
  >,
): ClapIndexSnapshot {
  const map = new Map<
    string,
    { profile: ClapProfile; generation: string; updatedAt: number; entries: Map<string, ClapStoredEntry> }
  >()
  for (const [key, raw] of Object.entries(profiles)) {
    const entries = new Map<string, ClapStoredEntry>()
    for (const [path, value] of Object.entries(raw.entries ?? {})) entries.set(path, value)
    map.set(key, {
      profile: raw.profile,
      generation: raw.generation ?? CLAP_DEFAULT_GENERATION,
      updatedAt: raw.updatedAt ?? 1000,
      entries,
    })
  }
  return { activeProfileKey, profiles: map }
}

function legacyV2Cache(state: ClapCacheState): unknown {
  return structuredClone(encodeClapCache(state))
}

function v2WithTwoProfiles(): ClapCacheState {
  return {
    activeProfileKey: KEY_FP32,
    profiles: new Map([
      [
        KEY_Q8,
        {
          profile: Q8_PROFILE,
          generation: '0',
          updatedAt: 100,
          entries: new Map([
            ['/Music/q8-a.flac', entry('100:10', 11, 1)],
            ['/Music/q8-b.flac', entry('100:20', 21, 2)],
          ]),
          failed: new Set(['/Music/q8-failed.flac']),
        },
      ],
      [
        KEY_FP32,
        {
          profile: FP32_PROFILE,
          generation: '0',
          updatedAt: 50,
          entries: new Map([['/Music/fp32-a.flac', entry('200:30', 31, 3)]]),
          failed: new Set(),
        },
      ],
    ]),
  }
}

class FakeIO implements ClapLocalStoreIO {
  data = new Map<string, unknown>()
  events: string[] = []
  failSet = false
  setCount = 0

  get(key: string): Promise<unknown> {
    this.events.push(`get:${key}`)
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

function pathsIn(snap: ClapIndexSnapshot, key: string): string[] {
  return [...(snap.profiles.get(key)?.entries.keys() ?? [])].sort()
}

function serverStateWith(snapshotValue: ClapIndexSnapshot, etag = '"card-1"'): ClapLocalState {
  const empty = emptyClapLocalState({ activeProfileKey: snapshotValue.activeProfileKey })
  return applyClapServerSnapshot(empty, { etag, snapshot: snapshotValue }).state
}

describe('CLAP local record v3', () => {
  it('round-trips confirmed snapshot, ETag, pending, selection, failed and migration flag', () => {
    const base = snapshot(KEY_Q8, {
      [KEY_Q8]: { profile: Q8_PROFILE, entries: { '/Music/a.flac': entry('1:1', 5, 1) } },
      [KEY_FP32]: { profile: FP32_PROFILE, generation: 'cleared-2' },
    })
    let state = applyClapServerSnapshot(emptyClapLocalState({ activeProfileKey: KEY_Q8 }), {
      etag: '"etag-1"',
      snapshot: base,
    }).state
    state = applyClapLocalEntry(state, {
      profileKey: KEY_Q8,
      path: '/Music/Ünicode — 日本語.flac',
      entry: entry('2:2', 10, 2),
      now: 11,
    })
    state = applyClapLocalEntry(state, {
      profileKey: KEY_FP32,
      path: '/Music/fp32.flac',
      entry: entry('3:3', 20, 3),
      once: true,
      now: 21,
    })
    state = setClapLocalFailed(state, {
      profileKey: KEY_Q8,
      path: '/Music/failed.flac',
      failed: true,
      now: 22,
    })
    state = selectClapLocalProfile(state, KEY_FP32)

    const wire = encodeClapLocalRecord(state)
    expect(wire.format).toBe('clap-store')
    expect(wire.version).toBe(3)
    expect(wire.migrationDone).toBe(true)
    expect(wire.cardEtag).toBe('"etag-1"')
    expect(wire.card.format).toBe(CLAP_INDEX_FORMAT)
    expect(wire.card.version).toBe(CLAP_INDEX_VERSION)
    const pendingWire = wire.profiles[KEY_FP32]?.pending['/Music/fp32.flac']
    expect(pendingWire?.once).toBe(true)
    expect(typeof pendingWire?.f32le).toBe('string')

    const json = serializeClapLocalRecord(state)
    const parsed = parseClapLocalRecord(json)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.error)
    expect(parsed.value.card.etag).toBe('"etag-1"')
    expect(parsed.value.activeProfileKey).toBe(KEY_FP32)
    expect(parsed.value.profiles.get(KEY_Q8)?.failed.has('/Music/failed.flac')).toBe(true)
    expect(parsed.value.profiles.get(KEY_Q8)?.pending.get('/Music/Ünicode — 日本語.flac')?.sig).toBe('2:2')
    expect(parsed.value.profiles.get(KEY_FP32)?.pending.get('/Music/fp32.flac')?.once).toBe(true)
    expect(parsed.value.card.snapshot.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.sig).toBe('1:1')

    const encodedAgain = encodeClapLocalRecord(parsed.value)
    expect(encodedAgain).toEqual(wire)
  })

  it('rejects corrupt v3 records and never migrates over them', async () => {
    const io = new FakeIO()
    const v2 = legacyV2Cache(v2WithTwoProfiles())
    io.data.set(CLAP_LEGACY_V2_KEY, v2)
    const valid = encodeClapLocalRecord(emptyClapLocalState())
    io.data.set(CLAP_STORE_KEY, { ...valid, version: 2 })
    const loaded = await loadClapLocalState(io)
    expect(loaded.ok).toBe(false)
    expect(loaded.preserve).toBe(true)
    expect(io.events).toEqual([`get:${CLAP_STORE_KEY}`])
    expect(io.data.has(CLAP_LEGACY_V2_KEY)).toBe(true)

    const raw = structuredClone(valid) as unknown as Record<string, unknown>
    expect(decodeClapLocalRecord({ ...raw, format: 'other' }).ok).toBe(false)
    expect(decodeClapLocalRecord({ ...raw, migrationDone: 'yes' }).ok).toBe(false)
    expect(decodeClapLocalRecord({ ...raw, cardEtag: 4 }).ok).toBe(false)
    expect(decodeClapLocalRecord({ ...raw, activeProfileKey: 'bad' }).ok).toBe(false)
    expect(parseClapLocalRecord('not json').ok).toBe(false)
    expect(decodeClapLocalRecord(encodeClapCache(v2WithTwoProfiles())).ok).toBe(false)
  })
})

describe('CLAP migration v1/v2', () => {
  it('migrates v2 once into pending one-time additions and deletes sources only after a reliable save', async () => {
    const io = new FakeIO()
    const v2 = legacyV2Cache(v2WithTwoProfiles())
    const v1 = { version: 1, entries: { '/Music/old-v1.flac': entry('9:9', 9, 9) } }
    io.data.set(CLAP_LEGACY_V2_KEY, v2)
    io.data.set(CLAP_LEGACY_V1_KEY, v1)

    const first = await loadClapLocalState(io, 5000)
    expect(first.ok).toBe(true)
    expect(first.source).toBe('v2')
    if (!first.ok || !first.state) throw new Error(first.error)
    const state = first.state
    expect(state.migrationDone).toBe(true)
    expect(state.activeProfileKey).toBe(KEY_FP32)
    expect(state.card.etag).toBeNull()
    expect(state.card.snapshot.profiles.size).toBe(0)
    expect(clapLocalGeneration(state, KEY_Q8)).toBe('0')
    const q8Pending = state.profiles.get(KEY_Q8)?.pending
    expect(q8Pending?.get('/Music/q8-a.flac')?.once).toBe(true)
    expect(q8Pending?.get('/Music/q8-b.flac')?.sig).toBe('100:20')
    expect(state.profiles.get(KEY_Q8)?.failed.has('/Music/q8-failed.flac')).toBe(true)
    expect(state.profiles.get(KEY_FP32)?.pending.get('/Music/fp32-a.flac')?.once).toBe(true)

    expect(io.setCount).toBe(1)
    const setIndex = io.events.indexOf(`set:${CLAP_STORE_KEY}`)
    const deleteV2Index = io.events.indexOf(`delete:${CLAP_LEGACY_V2_KEY}`)
    expect(setIndex).toBeGreaterThanOrEqual(0)
    expect(deleteV2Index).toBeGreaterThan(setIndex)
    expect(io.events).not.toContain(`get:${CLAP_LEGACY_V1_KEY}`)
    expect(io.data.has(CLAP_LEGACY_V2_KEY)).toBe(false)
    // v1 was not read when v2 was valid, and remains harmless because v3 exists.
    expect(io.data.has(CLAP_LEGACY_V1_KEY)).toBe(true)

    // Second run reads only v3 and never repeats migration.
    io.events = []
    const second = await loadClapLocalState(io, 6000)
    expect(second.ok).toBe(true)
    expect(second.source).toBe('v3')
    expect(io.events).toEqual([`get:${CLAP_STORE_KEY}`])
    expect(io.setCount).toBe(1)
    if (second.ok && second.state) {
      expect(second.state.profiles.get(KEY_Q8)?.pending.get('/Music/q8-a.flac')?.once).toBe(true)
    }
  })

  it('migrates legacy v1 with effective defaults when v2 is absent', async () => {
    const io = new FakeIO()
    io.data.set(CLAP_LEGACY_V1_KEY, {
      version: 1,
      entries: {
        '/Music/v1-a.flac': entry('10:20', 123, 4),
      },
      failed: ['/Music/v1-failed.flac'],
    })
    const loaded = await loadClapLocalState(io, 7000)
    expect(loaded.ok).toBe(true)
    expect(loaded.source).toBe('v1')
    if (!loaded.ok || !loaded.state) throw new Error(loaded.error)
    expect(loaded.state.activeProfileKey).toBe(KEY_Q8)
    expect(loaded.state.profiles.get(KEY_Q8)?.profile).toEqual(Q8_PROFILE)
    expect(loaded.state.profiles.get(KEY_Q8)?.generation).toBe('0')
    expect(loaded.state.profiles.get(KEY_Q8)?.pending.get('/Music/v1-a.flac')?.once).toBe(true)
    expect(loaded.state.profiles.get(KEY_Q8)?.failed.has('/Music/v1-failed.flac')).toBe(true)
    expect(io.data.has(CLAP_LEGACY_V1_KEY)).toBe(false)
  })

  it('keeps legacy sources when saving v3 fails, then retries cleanly', async () => {
    const io = new FakeIO()
    io.data.set(CLAP_LEGACY_V2_KEY, legacyV2Cache(v2WithTwoProfiles()))
    io.failSet = true
    const failed = await loadClapLocalState(io)
    expect(failed.ok).toBe(false)
    expect(failed.preserve).toBe(true)
    expect(io.events.some((event) => event.startsWith('delete:'))).toBe(false)
    expect(io.data.has(CLAP_LEGACY_V2_KEY)).toBe(true)
    expect(io.data.has(CLAP_STORE_KEY)).toBe(false)

    io.failSet = false
    const retried = await loadClapLocalState(io)
    expect(retried.ok).toBe(true)
    expect(retried.source).toBe('v2')
    expect(io.data.has(CLAP_LEGACY_V2_KEY)).toBe(false)
  })

  it('treats an existing empty v3 record as migration already completed', async () => {
    const io = new FakeIO()
    io.data.set(CLAP_STORE_KEY, encodeClapLocalRecord(emptyClapLocalState({ migrationDone: true })))
    io.data.set(CLAP_LEGACY_V2_KEY, legacyV2Cache(v2WithTwoProfiles()))
    const loaded = await loadClapLocalState(io)
    expect(loaded.ok).toBe(true)
    expect(loaded.source).toBe('v3')
    if (!loaded.ok || !loaded.state) throw new Error(loaded.error)
    expect(loaded.state.migrationDone).toBe(true)
    expect(loaded.state.profiles.size).toBe(0)
    expect(io.data.has(CLAP_LEGACY_V2_KEY)).toBe(true)
    expect(io.events).toEqual([`get:${CLAP_STORE_KEY}`])
  })

  it('does not use a corrupt v2 blob as valid migration data', () => {
    const migrated = migrateClapLocalState({
      v2: { version: 2, activeProfileKey: KEY_Q8, profiles: 'broken' },
      v1: { version: 1, entries: { '/Music/v1.flac': entry('1:1', 1, 1) } },
    })
    expect(migrated.ok).toBe(true)
    if (!migrated.ok) throw new Error(migrated.error)
    expect(migrated.source).toBe('v1')
    expect(migrated.state.profiles.get(KEY_Q8)?.pending.has('/Music/v1.flac')).toBe(true)
  })

  it('saves the whole local state with a single v3 put', async () => {
    const io = new FakeIO()
    const state = applyClapLocalEntry(emptyClapLocalState(), {
      profileKey: KEY_Q8,
      path: '/Music/a.flac',
      entry: entry('1:1', 1, 1),
    })
    expect(await saveClapLocalState(io, state)).toBe(true)
    expect(io.events).toEqual([`set:${CLAP_STORE_KEY}`])
    const stored = io.data.get(CLAP_STORE_KEY)
    expect(decodeClapLocalRecord(stored).ok).toBe(true)
  })
})

describe('CLAP merge rules', () => {
  it('applies only pending additions to a fresh card and preserves card data and selection', () => {
    const migrated = migrateClapLocalState({ v2: legacyV2Cache(v2WithTwoProfiles()) }, 100)
    if (!migrated.ok) throw new Error(migrated.error)
    // Local legacy selection is FP32; card already has profiles and selects Q8.
    const server = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 2000,
        entries: {
          '/Music/q8-a.flac': entry('100:10', 999, 50),
          '/Music/from-card.flac': entry('300:30', 300, 51),
        },
      },
      [KEY_FP32]: {
        profile: FP32_PROFILE,
        updatedAt: 100,
        entries: { '/Music/card-fp32.flac': entry('400:40', 400, 52) },
      },
    })
    const merged = applyClapServerSnapshot(migrated.state, { etag: '"fresh-1"', snapshot: server }, { now: 300 })
    expect(merged.state.activeProfileKey).toBe(KEY_Q8)
    // Existing card path keeps its own vector: one-time migration never overwrites it.
    expect(merged.working.profiles.get(KEY_Q8)?.entries.get('/Music/q8-a.flac')?.sig).toBe('100:10')
    expect(merged.working.profiles.get(KEY_Q8)?.entries.get('/Music/q8-a.flac')?.at).toBe(999)
    // Missing paths are filled by migration; all card paths from other profiles stay.
    expect(pathsIn(merged.working, KEY_Q8)).toEqual(['/Music/from-card.flac', '/Music/q8-a.flac', '/Music/q8-b.flac'])
    expect(pathsIn(merged.working, KEY_FP32)).toEqual(['/Music/card-fp32.flac', '/Music/fp32-a.flac'])
    // Confirmed card snapshot itself stays exactly what the player returned.
    expect(pathsIn(merged.state.card.snapshot, KEY_Q8)).toEqual(['/Music/from-card.flac', '/Music/q8-a.flac'])
    expect(merged.state.profiles.get(KEY_Q8)?.pending.has('/Music/q8-a.flac')).toBe(false)
    expect(merged.state.profiles.get(KEY_Q8)?.pending.has('/Music/q8-b.flac')).toBe(true)
    expect(merged.needsPut).toBe(true)
  })

  it('transfers the local selection to an empty card and builds a conditional PUT', () => {
    const migrated = migrateClapLocalState({ v2: legacyV2Cache(v2WithTwoProfiles()) })
    if (!migrated.ok) throw new Error(migrated.error)
    const merged = applyClapServerSnapshot(migrated.state, { etag: null, snapshot: null })
    expect(merged.state.activeProfileKey).toBe(KEY_FP32)
    expect(merged.state.card.etag).toBeNull()
    expect(merged.needsPut).toBe(true)

    const plan = planClapPut(merged.state)
    expect(plan.ifMatch).toBeNull()
    expect(plan.ifNoneMatch).toBe('*')
    const body = JSON.parse(plan.body) as unknown
    const decoded = decodeClapIndexMap(body)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) throw new Error(decoded.error)
    expect(decoded.value.activeProfileKey).toBe(KEY_FP32)
    expect(pathsIn(decoded.value, KEY_Q8)).toEqual(['/Music/q8-a.flac', '/Music/q8-b.flac'])
    expect(pathsIn(decoded.value, KEY_FP32)).toEqual(['/Music/fp32-a.flac'])

    const confirmed = confirmClapPut(merged.state, plan.snapshot, '"created-1"')
    expect(confirmed.card.etag).toBe('"created-1"')
    for (const local of confirmed.profiles.values()) expect(local.pending.size).toBe(0)
    expect(confirmed.card.snapshot.profiles.size).toBe(2)
    expect(renderNeedPut(confirmed)).toBe(false)
  })

  it('applies explicit writes and imports to their own profile/path when the card path is unchanged', () => {
    const initial = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 100,
        entries: {
          '/Music/a.flac': entry('100:1', 10, 1),
          '/Music/b.flac': entry('100:2', 20, 2),
        },
      },
      [KEY_FP32]: {
        profile: FP32_PROFILE,
        updatedAt: 50,
        entries: { '/Music/fp32-a.flac': entry('200:1', 30, 3) },
      },
    })
    let state = serverStateWith(initial, '"e1"')
    state = applyClapLocalEntry(state, {
      profileKey: KEY_Q8,
      path: '/Music/a.flac',
      entry: entry('150:1', 40, 10),
      now: 50,
    })
    const importFile: Pick<ClapUserFileState, 'profileKey' | 'entries'> = {
      profileKey: KEY_FP32,
      entries: new Map([['/Music/fp32-a.flac', entry('250:1', 60, 11)]]),
    }
    state = applyClapLocalImport(state, importFile, { now: 70 })

    const merged = applyClapServerSnapshot(state, { etag: '"e2"', snapshot: initial }, { now: 80 })
    expect(merged.conflicts).toEqual([])
    expect(merged.working.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.sig).toBe('150:1')
    expect(merged.working.profiles.get(KEY_Q8)?.entries.get('/Music/b.flac')?.sig).toBe('100:2')
    expect(merged.working.profiles.get(KEY_FP32)?.entries.get('/Music/fp32-a.flac')?.sig).toBe('250:1')
    expect(merged.state.profiles.get(KEY_Q8)?.pending.get('/Music/a.flac')?.once).toBeUndefined()
    expect(merged.state.profiles.get(KEY_FP32)?.pending.get('/Music/fp32-a.flac')?.sig).toBe('250:1')
    expect(merged.needsPut).toBe(true)

    const plan = planClapPut(merged.state)
    expect(plan.ifMatch).toBe('"e2"')
    expect(plan.ifNoneMatch).toBeNull()
    const confirmed = confirmClapPut(merged.state, plan.snapshot, '"e3"')
    expect(confirmed.profiles.size).toBe(0)
    expect(confirmed.card.snapshot.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.sig).toBe('150:1')
  })

  it('merges two clients with different paths without deleting foreign or partial-library paths', () => {
    // Client A starts from an empty card and indexes two paths.
    let clientA = emptyClapLocalState()
    clientA = applyClapLocalEntry(clientA, {
      profileKey: KEY_Q8,
      path: '/Music/a1.flac',
      entry: entry('100:1', 1, 1),
      now: 10,
    })
    clientA = applyClapLocalEntry(clientA, {
      profileKey: KEY_Q8,
      path: '/Music/a2.flac',
      entry: entry('100:2', 2, 2),
      now: 11,
    })
    const planA = planClapPut(clientA)
    clientA = confirmClapPut(clientA, planA.snapshot, '"e1"')

    // Client B had only a partial local library and indexed one new path.
    let clientB = emptyClapLocalState({ migrationDone: true })
    clientB = applyClapLocalEntry(clientB, {
      profileKey: KEY_Q8,
      path: '/Music/b1.flac',
      entry: entry('100:3', 3, 3),
      now: 12,
    })
    const mergedB = applyClapServerSnapshot(clientB, {
      etag: '"e1"',
      snapshot: clientA.card.snapshot,
    })
    expect(mergedB.state.card.snapshot.activeProfileKey).toBe(KEY_Q8)
    expect(pathsIn(mergedB.working, KEY_Q8)).toEqual(['/Music/a1.flac', '/Music/a2.flac', '/Music/b1.flac'])
    expect(mergedB.conflicts).toEqual([])
    const planB = planClapPut(mergedB.state)
    expect(planB.ifMatch).toBe('"e1"')
    const confirmedB = confirmClapPut(mergedB.state, planB.snapshot, '"e2"')
    expect(pathsIn(confirmedB.card.snapshot, KEY_Q8)).toEqual(['/Music/a1.flac', '/Music/a2.flac', '/Music/b1.flac'])
  })

  it('resolves competing same-path changes by current file signature, then larger at, else keeps the card', () => {
    const baseSnapshot = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 100,
        entries: { '/Music/a.flac': entry('100:1', 10, 1) },
      },
    })
    const base = serverStateWith(baseSnapshot, '"e1"')
    const pendingEntry = entry('120:5', 50, 2)

    // Another client changed the path on the card.
    const changedOnCard = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 300,
        entries: { '/Music/a.flac': entry('110:2', 30, 3) },
      },
    })
    const local = applyClapLocalEntry(base, {
      profileKey: KEY_Q8,
      path: '/Music/a.flac',
      entry: pendingEntry,
      now: 60,
    })

    // Known current file signature matches local pending -> local wins.
    const currentSig = makeClapFileSignature(120, 5)
    const localWins = applyClapServerSnapshot(
      local,
      { etag: '"e2"', snapshot: changedOnCard },
      { currentSignatures: new Map([['/Music/a.flac', currentSig]]) },
    )
    expect(localWins.conflicts).toEqual([])
    expect(localWins.working.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.sig).toBe('120:5')
    expect(localWins.state.profiles.get(KEY_Q8)?.pending.has('/Music/a.flac')).toBe(true)

    // Known current file signature matches card -> card wins, pending dropped.
    const cardSig = makeClapFileSignature(110, 2)
    const cardWins = applyClapServerSnapshot(
      local,
      { etag: '"e2"', snapshot: changedOnCard },
      { currentSignatures: { '/Music/a.flac': cardSig } },
    )
    expect(cardWins.working.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.sig).toBe('110:2')
    expect(cardWins.state.profiles.get(KEY_Q8)?.pending.has('/Music/a.flac') ?? false).toBe(false)
    expect(cardWins.conflicts.some((c) => c.kind === 'path')).toBe(true)

    // Unknown current signature and different sig -> unresolvable, keep card.
    const unknown = applyClapServerSnapshot(local, { etag: '"e2"', snapshot: changedOnCard })
    expect(unknown.working.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.sig).toBe('110:2')
    expect(unknown.state.profiles.get(KEY_Q8)?.pending.has('/Music/a.flac') ?? false).toBe(false)
    expect(unknown.conflicts[0]?.reason).toBe('sig-mismatch')

    // Equal signatures: larger at wins; equal at keeps the card.
    const sameSigNewerCard = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 400,
        entries: { '/Music/a.flac': entry('120:5', 70, 4) },
      },
    })
    const olderLocal = applyClapLocalEntry(base, {
      profileKey: KEY_Q8,
      path: '/Music/a.flac',
      entry: entry('120:5', 60, 5),
      now: 61,
    })
    const cardWinsAt = applyClapServerSnapshot(olderLocal, { etag: '"e2"', snapshot: sameSigNewerCard })
    expect(cardWinsAt.working.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.at).toBe(70)
    expect(cardWinsAt.state.profiles.get(KEY_Q8)?.pending.has('/Music/a.flac') ?? false).toBe(false)

    const sameAt = applyClapLocalEntry(base, {
      profileKey: KEY_Q8,
      path: '/Music/a.flac',
      entry: entry('120:5', 70, 6),
      now: 71,
    })
    const tie = applyClapServerSnapshot(sameAt, { etag: '"e2"', snapshot: sameSigNewerCard })
    expect(tie.working.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.at).toBe(70)
    // Same sig/at with a different vector still counts as equal/tie and keeps the card.
    expect(tie.working.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.vector[0]).toBe(
      sameSigNewerCard.profiles.get(KEY_Q8)?.entries.get('/Music/a.flac')?.vector[0],
    )
    expect(tie.state.profiles.get(KEY_Q8)?.pending.has('/Music/a.flac') ?? false).toBe(false)
    expect(tie.conflicts[0]?.reason).toBe('tie')

    // Local pending equal to the card entry (lost PUT response) is confirmed and cleared.
    const sameAsCard = applyClapServerSnapshot(
      applyClapLocalEntry(base, {
        profileKey: KEY_Q8,
        path: '/Music/a.flac',
        entry: entry('110:2', 30, 3),
        now: 31,
      }),
      { etag: '"e2"', snapshot: changedOnCard },
    )
    expect(sameAsCard.state.profiles.get(KEY_Q8)?.pending.has('/Music/a.flac') ?? false).toBe(false)
    expect(sameAsCard.needsPut).toBe(false)
  })

  it('merges per path/profile instead of choosing a whole snapshot by updatedAt', () => {
    const initial = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 100,
        entries: { '/Music/q8.flac': entry('1:1', 5, 1) },
      },
      [KEY_FP32]: {
        profile: FP32_PROFILE,
        updatedAt: 50,
        entries: { '/Music/fp32.flac': entry('2:2', 6, 2) },
      },
    })
    let state = serverStateWith(initial, '"e1"')
    state = applyClapLocalEntry(state, {
      profileKey: KEY_FP32,
      path: '/Music/fp32-new.flac',
      entry: entry('3:3', 7, 3),
      now: 70,
    })
    const server = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 99999,
        entries: { '/Music/q8.flac': entry('1:1', 5, 1) },
      },
      [KEY_FP32]: {
        profile: FP32_PROFILE,
        updatedAt: 40,
        entries: { '/Music/fp32.flac': entry('2:2', 6, 2) },
      },
    })
    const merged = applyClapServerSnapshot(state, { etag: '"e2"', snapshot: server }, { now: 80 })
    expect(pathsIn(merged.working, KEY_Q8)).toEqual(['/Music/q8.flac'])
    expect(pathsIn(merged.working, KEY_FP32)).toEqual(['/Music/fp32-new.flac', '/Music/fp32.flac'])
    expect(merged.state.profiles.get(KEY_FP32)?.pending.has('/Music/fp32-new.flac')).toBe(true)
  })
})

describe('CLAP Clear generation protection', () => {
  it('clears only one profile, removes its pending/failed and keeps other profiles', () => {
    let state = emptyClapLocalState()
    state = applyClapLocalEntry(state, {
      profileKey: KEY_Q8,
      path: '/Music/a.flac',
      entry: entry('1:1', 1, 1),
      now: 10,
    })
    state = applyClapLocalEntry(state, {
      profileKey: KEY_FP32,
      path: '/Music/fp32.flac',
      entry: entry('2:2', 2, 2),
      now: 11,
    })
    state = setClapLocalFailed(state, {
      profileKey: KEY_Q8,
      path: '/Music/failed.flac',
      failed: true,
      now: 12,
    })
    state = setClapLocalFailed(state, {
      profileKey: KEY_FP32,
      path: '/Music/failed-fp32.flac',
      failed: true,
      now: 13,
    })
    const cleared = clearClapLocalProfile(state, KEY_Q8, { now: 100 })
    const generation = cleared.profiles.get(KEY_Q8)?.generation ?? ''
    expect(generation).not.toBe(CLAP_DEFAULT_GENERATION)
    expect(clapLocalGeneration(cleared, KEY_Q8)).toBe(generation)
    expect(cleared.profiles.get(KEY_Q8)?.pending.size).toBe(0)
    expect(cleared.profiles.get(KEY_Q8)?.failed.size).toBe(0)
    expect(cleared.profiles.get(KEY_FP32)?.pending.has('/Music/fp32.flac')).toBe(true)
    expect(cleared.profiles.get(KEY_FP32)?.failed.has('/Music/failed-fp32.flac')).toBe(true)

    // New entries after Clear belong to the new generation; late results from the old run are ignored.
    const newEntry = entry('3:3', 3, 3)
    const afterIndex = applyClapLocalEntry(cleared, {
      profileKey: KEY_Q8,
      path: '/Music/new.flac',
      entry: newEntry,
      generation,
      now: 110,
    })
    expect(afterIndex.profiles.get(KEY_Q8)?.pending.has('/Music/new.flac')).toBe(true)
    const lateOld = applyClapLocalEntry(afterIndex, {
      profileKey: KEY_Q8,
      path: '/Music/late.flac',
      entry: entry('4:4', 4, 4),
      generation: '0',
      now: 111,
    })
    expect(lateOld).toBe(afterIndex)
    const lateFailed = setClapLocalFailed(afterIndex, {
      profileKey: KEY_Q8,
      path: '/Music/late-failed.flac',
      failed: true,
      generation: '0',
      now: 112,
    })
    expect(lateFailed).toBe(afterIndex)
  })

  it('repeating an already accepted Clear label never deletes newer entries', () => {
    let state = emptyClapLocalState()
    state = applyClapLocalEntry(state, {
      profileKey: KEY_Q8,
      path: '/Music/old.flac',
      entry: entry('1:1', 1, 1),
      now: 10,
    })
    const cleared = clearClapLocalProfile(state, KEY_Q8, { now: 100 })
    const label = clapLocalGeneration(cleared, KEY_Q8)
    let newer = applyClapLocalEntry(cleared, {
      profileKey: KEY_Q8,
      path: '/Music/new.flac',
      entry: entry('2:2', 2, 2),
      generation: label,
      now: 110,
    })
    const repeatedPending = clearClapLocalProfile(newer, KEY_Q8, { generation: label, now: 120 })
    expect(repeatedPending).toBe(newer)
    expect(repeatedPending.profiles.get(KEY_Q8)?.pending.has('/Music/new.flac')).toBe(true)

    // Even after confirmation the same label is a no-op and preserves newer server entries.
    const plan = planClapPut(newer)
    newer = confirmClapPut(newer, plan.snapshot, '"clear-ok"')
    const card = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        generation: label,
        updatedAt: 200,
        entries: { '/Music/newer-client.flac': entry('5:5', 5, 5) },
      },
    })
    const synced = applyClapServerSnapshot(newer, { etag: '"clear-2"', snapshot: card }).state
    const repeatedConfirmed = clearClapLocalProfile(synced, KEY_Q8, { generation: label, now: 300 })
    expect(repeatedConfirmed).toBe(synced)
    const planAfter = planClapPut(repeatedConfirmed)
    expect(pathsIn(planAfter.snapshot, KEY_Q8)).toEqual(['/Music/newer-client.flac'])
  })

  it('cancels stale pending and reports a conflict when reading a changed generation (old v2 client)', () => {
    const clearLabel = 'clear-from-other-client'
    const server = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        generation: clearLabel,
        updatedAt: 500,
        entries: { '/Music/post-clear.flac': entry('9:9', 9, 9) },
      },
      [KEY_FP32]: {
        profile: FP32_PROFILE,
        updatedAt: 50,
        entries: { '/Music/fp32.flac': entry('2:2', 2, 2) },
      },
    })

    // Offline v3 client with a base snapshot at generation 0 and pending old vectors.
    const oldBase = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 100,
        entries: { '/Music/deleted.flac': entry('1:1', 1, 1) },
      },
    })
    let offline = serverStateWith(oldBase, '"e-old"')
    offline = applyClapLocalEntry(offline, {
      profileKey: KEY_Q8,
      path: '/Music/stale.flac',
      entry: entry('3:3', 3, 3),
      now: 150,
    })
    offline = setClapLocalFailed(offline, {
      profileKey: KEY_Q8,
      path: '/Music/failed.flac',
      failed: true,
      now: 151,
    })
    const mergedOld = applyClapServerSnapshot(offline, { etag: '"e-new"', snapshot: server })
    expect(mergedOld.conflicts).toContainEqual(expect.objectContaining({ kind: 'generation', profileKey: KEY_Q8 }))
    expect(pathsIn(mergedOld.working, KEY_Q8)).toEqual(['/Music/post-clear.flac'])
    expect(pathsIn(mergedOld.working, KEY_FP32)).toEqual(['/Music/fp32.flac'])
    expect(mergedOld.state.profiles.get(KEY_Q8)).toBeUndefined()
    expect(clapLocalGeneration(mergedOld.state, KEY_Q8)).toBe(clearLabel)

    // Old v2 client migrating after the Clear must not resurrect deleted vectors.
    const migratedV2 = migrateClapLocalState({ v2: legacyV2Cache(v2WithTwoProfiles()) })
    if (!migratedV2.ok) throw new Error(migratedV2.error)
    const mergedV2 = applyClapServerSnapshot(migratedV2.state, { etag: '"e-new"', snapshot: server })
    expect(mergedV2.conflicts.some((c) => c.kind === 'generation')).toBe(true)
    expect(pathsIn(mergedV2.working, KEY_Q8)).toEqual(['/Music/post-clear.flac'])
    // FP32 was not cleared, so its migrated one-time paths still fill missing slots.
    expect(pathsIn(mergedV2.working, KEY_FP32)).toEqual(['/Music/fp32-a.flac', '/Music/fp32.flac'])
    const planV2 = planClapPut(mergedV2.state)
    expect(pathsIn(planV2.snapshot, KEY_Q8)).toEqual(['/Music/post-clear.flac'])
    expect(pathsIn(planV2.snapshot, KEY_FP32)).toEqual(['/Music/fp32-a.flac', '/Music/fp32.flac'])
  })

  it('handles a lost Clear response followed by re-indexing without resurrecting old vectors', () => {
    const oldCard = snapshot(KEY_Q8, {
      [KEY_Q8]: {
        profile: Q8_PROFILE,
        updatedAt: 100,
        entries: {
          '/Music/old-1.flac': entry('1:1', 1, 1),
          '/Music/old-2.flac': entry('1:2', 2, 2),
        },
      },
      [KEY_FP32]: {
        profile: FP32_PROFILE,
        updatedAt: 50,
        entries: { '/Music/fp32.flac': entry('2:2', 2, 2) },
      },
    })
    let state = serverStateWith(oldCard, '"e-old"')
    const cleared = clearClapLocalProfile(state, KEY_Q8, { now: 200 })
    const label = clapLocalGeneration(cleared, KEY_Q8)
    state = applyClapLocalEntry(cleared, {
      profileKey: KEY_Q8,
      path: '/Music/new.flac',
      entry: entry('9:9', 9, 9),
      generation: label,
      now: 210,
    })

    // Server accepted the Clear (new generation, empty entries) but the PUT response was lost.
    const accepted = snapshot(KEY_FP32, {
      [KEY_Q8]: { profile: Q8_PROFILE, generation: label, updatedAt: 200 },
      [KEY_FP32]: {
        profile: FP32_PROFILE,
        updatedAt: 50,
        entries: { '/Music/fp32.flac': entry('2:2', 2, 2) },
      },
    })
    const merged = applyClapServerSnapshot(state, { etag: '"e-clear"', snapshot: accepted })
    expect(merged.conflicts).toEqual([])
    expect(clapLocalGeneration(merged.state, KEY_Q8)).toBe(label)
    expect(pathsIn(merged.working, KEY_Q8)).toEqual(['/Music/new.flac'])
    expect(merged.working.profiles.get(KEY_Q8)?.generation).toBe(label)
    expect(pathsIn(merged.working, KEY_FP32)).toEqual(['/Music/fp32.flac'])
    expect(merged.needsPut).toBe(true)

    const plan = planClapPut(merged.state)
    expect(plan.ifMatch).toBe('"e-clear"')
    const confirmed = confirmClapPut(merged.state, plan.snapshot, '"e-after"')
    expect(pathsIn(confirmed.card.snapshot, KEY_Q8)).toEqual(['/Music/new.flac'])
    expect(confirmed.card.snapshot.profiles.get(KEY_Q8)?.generation).toBe(label)
    expect(pathsIn(confirmed.card.snapshot, KEY_FP32)).toEqual(['/Music/fp32.flac'])
  })

  it('generates unique generation labels with crypto.getRandomValues on plain HTTP', () => {
    const first = createClapGeneration(1700000000000)
    const second = createClapGeneration(1700000000000)
    expect(first).not.toBe(second)
    expect(first).toMatch(/^clear-[0-9a-z]+-[0-9a-f]{16}$/)
    expect(first.length).toBeLessThanOrEqual(128)
  })
})

function renderNeedPut(state: ClapLocalState): boolean {
  // After confirmation only profiles with pending/failed/generation work remain.
  for (const [key, local] of state.profiles) {
    if (local.pending.size > 0) return true
    const cardGen = state.card.snapshot.profiles.get(key)?.generation ?? CLAP_DEFAULT_GENERATION
    if (local.generation !== cardGen) return true
  }
  return state.card.snapshot.profiles.size > 0 && state.activeProfileKey !== state.card.snapshot.activeProfileKey
}

describe('CLAP local compose helpers', () => {
  it('keeps confirmed data in compose after selection changes and produces schema markers', () => {
    let state = emptyClapLocalState()
    state = selectClapLocalProfile(state, KEY_FP32)
    expect(state.activeProfileKey).toBe(KEY_FP32)
    const working = composeClapWorkingSnapshot(state)
    expect(working.activeProfileKey).toBe(KEY_FP32)
    expect(working.profiles.size).toBe(0)
    const wire = encodeClapLocalRecord(state)
    expect(wire.card.format).toBe(CLAP_INDEX_FORMAT)
    expect(wire.card.version).toBe(CLAP_INDEX_VERSION)
    expect(wire.card.activeProfileKey).toBe(KEY_Q8)
    expect(CLAP_CACHE_FORMAT).toBe('clap-cache')
    expect(CLAP_CACHE_VERSION).toBe(2)
  })

  it('keeps ETag case and reports no pending changes on a confirmed empty state', () => {
    const state = emptyClapLocalState()
    const plan = planClapPut(state)
    expect(plan.ifMatch).toBeNull()
    expect(plan.ifNoneMatch).toBe('*')
    expect(plan.snapshot.profiles.size).toBe(0)
    expect(renderNeedPut(state)).toBe(false)
  })
})
