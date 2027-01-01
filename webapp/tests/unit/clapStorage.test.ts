import { describe, expect, it } from 'vitest'
import { CLAP_DIM, CLAP_MODEL_ID, DEFAULT_CLAP_PROFILE, clapProfileKey } from '../../src/domain/clap'
import {
  CLAP_CACHE_FORMAT,
  CLAP_CACHE_VERSION,
  CLAP_DEFAULT_GENERATION,
  CLAP_ENTRY_BASE64_LEN,
  CLAP_ENTRY_BYTES,
  CLAP_INDEX_FORMAT,
  CLAP_INDEX_VERSION,
  decodeClapCache,
  decodeClapIndexMap,
  decodeClapUserFile,
  decodeClapVectorF32le,
  decodeLegacyClapCacheV1,
  encodeClapCache,
  encodeClapIndexMap,
  encodeClapUserFileV2,
  encodeClapVectorF32le,
  isValidClapPathKey,
  isValidClapProfileKey,
  parseClapIndexMap,
  parseClapUserFile,
  serializeClapIndexMap,
  serializeClapUserFileV2,
  type ClapCacheState,
  type ClapIndexSnapshot,
  type ClapStoredEntry,
} from '../../src/stores/clapStorage'

const MODEL = CLAP_MODEL_ID
const KEY_Q8 = clapProfileKey({ model: MODEL, dtype: 'q8', windows: 3 })
const KEY_FP32 = clapProfileKey({ model: MODEL, dtype: 'fp32', windows: 5 })
const UNICODE_PATH = '/Music/Ünicode — 日本語 👩‍🎤.flac'

function makeVector(seed = 1): Float32Array {
  const out = new Float32Array(CLAP_DIM)
  let x = seed >>> 0
  for (let i = 0; i < CLAP_DIM; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    out[i] = x / 0x80000000 - 1
  }
  return out
}

function specialVector(): Float32Array {
  const out = makeVector(7)
  out[0] = 0
  out[1] = -0
  out[2] = 1
  out[3] = -1
  out[4] = 0.1
  out[5] = 1e-40
  out[6] = 3.4028235e38
  out[7] = -3.4028235e38
  return out
}

function vectorBytes(vector: Float32Array): number[] {
  return Array.from(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength))
}

function f32leWith(mutate: (view: DataView) => void): string {
  const bytes = new Uint8Array(CLAP_ENTRY_BYTES)
  mutate(new DataView(bytes.buffer))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function baseEntries(): Map<string, ClapStoredEntry> {
  return new Map([
    [
      UNICODE_PATH,
      {
        sig: '180000:1700000000000',
        vector: specialVector(),
        at: 1700000000001,
      },
    ],
    [
      '/Music/plain.mp3',
      {
        sig: '210000:1700000000000',
        vector: makeVector(42),
        at: 1700000000002,
      },
    ],
  ])
}

function baseMapState(): ClapIndexSnapshot {
  return {
    activeProfileKey: KEY_Q8,
    profiles: new Map([
      [
        KEY_Q8,
        {
          profile: { ...DEFAULT_CLAP_PROFILE },
          generation: CLAP_DEFAULT_GENERATION,
          updatedAt: 1700000000000,
          entries: baseEntries(),
        },
      ],
      [
        KEY_FP32,
        {
          profile: { model: MODEL, dtype: 'fp32', windows: 5 },
          generation: 'cleared-2',
          updatedAt: 1700000000500,
          entries: new Map(),
        },
      ],
    ]),
  }
}

interface LooseEntry {
  sig?: unknown
  at?: unknown
  f32le?: unknown
}

interface LooseProfile {
  profile: Record<string, unknown>
  generation?: unknown
  updatedAt?: unknown
  entries: Record<string, LooseEntry>
}

interface LooseMap {
  format?: unknown
  version?: unknown
  dim?: unknown
  activeProfileKey?: unknown
  profiles: Record<string, LooseProfile>
}

function freshMap(): LooseMap {
  return JSON.parse(serializeClapIndexMap(baseMapState())) as LooseMap
}

function userFileEntries(vector = makeVector(3)): Map<string, ClapStoredEntry> {
  return new Map([
    [
      UNICODE_PATH,
      {
        sig: '100:200',
        vector,
        at: 1700000000000,
      },
    ],
  ])
}

interface LooseUserEntry {
  sig?: unknown
  v?: unknown
  at?: unknown
}

interface LooseUserFile {
  version?: unknown
  profile?: Record<string, unknown>
  profileKey?: unknown
  model?: unknown
  dim?: unknown
  entries?: Record<string, LooseUserEntry>
}

function freshUserFile(): LooseUserFile {
  return JSON.parse(
    serializeClapUserFileV2({ model: MODEL, dtype: 'q8', windows: 3 }, userFileEntries()),
  ) as LooseUserFile
}

function baseCacheState(): ClapCacheState {
  const sameEntries = new Map<string, ClapStoredEntry>([
    [UNICODE_PATH, { sig: '180000:1700000000000', vector: specialVector(), at: 1700000000001 }],
  ])
  return {
    activeProfileKey: KEY_Q8,
    profiles: new Map([
      [
        KEY_Q8,
        {
          profile: { ...DEFAULT_CLAP_PROFILE },
          generation: CLAP_DEFAULT_GENERATION,
          updatedAt: 1700000000000,
          entries: sameEntries,
          failed: new Set(['/Music/failed.mp3']),
        },
      ],
      [
        KEY_FP32,
        {
          profile: { model: MODEL, dtype: 'fp32', windows: 5 },
          generation: 'cleared-3',
          updatedAt: 1700000000300,
          entries: new Map(),
          failed: new Set(),
        },
      ],
    ]),
  }
}

describe('CLAP map snapshot format', () => {
  it('round-trips multiple profiles, Unicode paths and Float32 values bit-for-bit', () => {
    const state = baseMapState()
    const wire = encodeClapIndexMap(state)
    expect(wire.format).toBe(CLAP_INDEX_FORMAT)
    expect(wire.version).toBe(CLAP_INDEX_VERSION)
    expect(wire.dim).toBe(CLAP_DIM)
    expect(wire.activeProfileKey).toBe(KEY_Q8)
    expect(wire.profiles[KEY_Q8]?.generation).toBe('0')
    expect(wire.profiles[KEY_FP32]?.generation).toBe('cleared-2')
    expect(wire.profiles[KEY_FP32]?.entries).toEqual({})

    const wireEntry = wire.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    expect(wireEntry).toBeDefined()
    expect(Object.keys(wireEntry ?? {}).sort()).toEqual(['at', 'f32le', 'sig'])
    expect(typeof wireEntry?.f32le).toBe('string')
    expect(wireEntry?.f32le.length).toBe(CLAP_ENTRY_BASE64_LEN)
    expect(CLAP_ENTRY_BASE64_LEN).toBe(2732)

    const json = JSON.stringify(wire)
    expect(json).not.toContain('"vector"')
    const decoded = parseClapIndexMap(json)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) throw new Error(decoded.error)

    expect(decoded.value.activeProfileKey).toBe(KEY_Q8)
    expect([...decoded.value.profiles.keys()]).toEqual([KEY_Q8, KEY_FP32])

    const q8 = decoded.value.profiles.get(KEY_Q8)
    expect(q8?.profile).toEqual(DEFAULT_CLAP_PROFILE)
    expect(q8?.generation).toBe('0')
    expect(q8?.updatedAt).toBe(1700000000000)
    expect(q8?.entries.size).toBe(2)

    for (const [path, expected] of state.profiles.get(KEY_Q8)?.entries ?? []) {
      const actual = decoded.value.profiles.get(KEY_Q8)?.entries.get(path)
      expect(actual?.sig).toBe(expected.sig)
      expect(actual?.at).toBe(expected.at)
      expect(actual?.vector).toBeInstanceOf(Float32Array)
      expect(vectorBytes(actual?.vector ?? new Float32Array())).toEqual(vectorBytes(expected.vector))
    }
    const unicodeVector = decoded.value.profiles.get(KEY_Q8)?.entries.get(UNICODE_PATH)?.vector
    expect(Object.is(unicodeVector?.[1], -0)).toBe(true)

    const cleared = decoded.value.profiles.get(KEY_FP32)
    expect(cleared?.profile).toEqual({ model: MODEL, dtype: 'fp32', windows: 5 })
    expect(cleared?.generation).toBe('cleared-2')
    expect(cleared?.entries.size).toBe(0)
  })

  it('drops untouched empty profiles but keeps empty profiles with a clearing marker', () => {
    const state = baseMapState()
    state.profiles.set(clapProfileKey({ model: MODEL, dtype: 'q8', windows: 1 }), {
      profile: { model: MODEL, dtype: 'q8', windows: 1 },
      generation: '0',
      updatedAt: 1,
      entries: new Map(),
    })
    const wire = encodeClapIndexMap(state)
    expect(wire.profiles[clapProfileKey({ model: MODEL, dtype: 'q8', windows: 1 })]).toBeUndefined()
    expect(wire.profiles[KEY_FP32]).toBeDefined()
    expect(wire.profiles[KEY_FP32]?.entries).toEqual({})
  })

  it('rejects unknown versions, formats, dimensions and corrupted JSON as a whole', () => {
    const cases: ((raw: LooseMap) => void)[] = [
      (raw) => delete raw.format,
      (raw) => {
        raw.format = 'something-else'
      },
      (raw) => {
        raw.version = 2
      },
      (raw) => {
        raw.version = '1'
      },
      (raw) => delete raw.version,
      (raw) => {
        raw.dim = 256
      },
      (raw) => {
        raw.dim = 1024
      },
      (raw) => {
        raw.profiles = null as unknown as LooseMap['profiles']
      },
      (raw) => {
        raw.activeProfileKey = 'bad-key'
      },
      (raw) => {
        raw.activeProfileKey = 'https://evil.example/model::q8::3x10s'
      },
    ]
    for (const mutate of cases) {
      const raw = freshMap()
      mutate(raw)
      const result = decodeClapIndexMap(raw)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.preserve).toBe(true)
    }
    const badJson = parseClapIndexMap('{not json')
    expect(badJson.ok).toBe(false)
    if (!badJson.ok) expect(badJson.preserve).toBe(true)
    const empty = parseClapIndexMap('')
    expect(empty.ok).toBe(false)
  })

  it('validates profile keys, profile fields and disallows arbitrary remote models', () => {
    const wrongKey = freshMap()
    const q8 = wrongKey.profiles[KEY_Q8]
    if (q8) q8.profile.windows = 1
    expect(decodeClapIndexMap(wrongKey).ok).toBe(false)

    const badKey = freshMap()
    badKey.profiles.bad = badKey.profiles[KEY_Q8] as LooseProfile
    expect(decodeClapIndexMap(badKey).ok).toBe(false)

    const remoteModel = freshMap()
    const remoteKey = 'https://evil.example/model::q8::3x10s'
    const remoteProfile = remoteModel.profiles[KEY_Q8] as LooseProfile
    remoteProfile.profile = { model: 'https://evil.example/model', dtype: 'q8', windows: 3 }
    remoteModel.profiles = { [remoteKey]: remoteProfile }
    expect(decodeClapIndexMap(remoteModel).ok).toBe(false)

    const otherModel = freshMap()
    const other = otherModel.profiles[KEY_Q8] as LooseProfile
    other.profile = { model: 'someone/other-model', dtype: 'q8', windows: 3 }
    expect(decodeClapIndexMap(otherModel).ok).toBe(false)

    const badDtype = freshMap()
    const dtypeProfile = badDtype.profiles[KEY_Q8] as LooseProfile
    dtypeProfile.profile = { model: MODEL, dtype: 'fp16', windows: 3 }
    expect(decodeClapIndexMap(badDtype).ok).toBe(false)

    const badWindows = freshMap()
    const windowsProfile = badWindows.profiles[KEY_Q8] as LooseProfile
    windowsProfile.profile = { model: MODEL, dtype: 'q8', windows: 2 }
    windowsProfile.generation = '0'
    expect(decodeClapIndexMap(badWindows).ok).toBe(false)

    const badGeneration = freshMap()
    const genProfile = badGeneration.profiles[KEY_Q8]
    if (genProfile) genProfile.generation = ''
    expect(decodeClapIndexMap(badGeneration).ok).toBe(false)

    const badUpdatedAt = freshMap()
    const timeProfile = badUpdatedAt.profiles[KEY_Q8]
    if (timeProfile) timeProfile.updatedAt = -1
    expect(decodeClapIndexMap(badUpdatedAt).ok).toBe(false)
  })

  it('rejects invalid path keys, timestamps, base64 and non-finite vectors', () => {
    const badPaths: ((entries: Record<string, LooseEntry>) => void)[] = [
      (entries) => {
        entries['Music/relative.mp3'] = entries[UNICODE_PATH] as LooseEntry
      },
      (entries) => {
        entries['/Music/../secret.mp3'] = entries[UNICODE_PATH] as LooseEntry
      },
      (entries) => {
        entries['/Music/\u0000.mp3'] = entries[UNICODE_PATH] as LooseEntry
      },
      (entries) => {
        entries['/Music//double.mp3'] = entries[UNICODE_PATH] as LooseEntry
      },
      (entries) => {
        entries['/Music/trailing/'] = entries[UNICODE_PATH] as LooseEntry
      },
    ]
    for (const mutate of badPaths) {
      const raw = freshMap()
      const profile = raw.profiles[KEY_Q8]
      if (!profile) throw new Error('missing profile')
      mutate(profile.entries)
      expect(decodeClapIndexMap(raw).ok).toBe(false)
    }

    const badTime = freshMap()
    const timeEntry = badTime.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (timeEntry) timeEntry.at = -5
    expect(decodeClapIndexMap(badTime).ok).toBe(false)

    const infiniteTime = freshMap()
    const infiniteEntry = infiniteTime.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (infiniteEntry) infiniteEntry.at = Number.POSITIVE_INFINITY
    expect(decodeClapIndexMap(infiniteTime).ok).toBe(false)

    const badSig = freshMap()
    const sigEntry = badSig.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (sigEntry) sigEntry.sig = 42
    expect(decodeClapIndexMap(badSig).ok).toBe(false)

    const invalidBase64 = freshMap()
    const b64Entry = invalidBase64.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (b64Entry && typeof b64Entry.f32le === 'string') {
      b64Entry.f32le = `!${b64Entry.f32le.slice(1)}`
    }
    expect(decodeClapIndexMap(invalidBase64).ok).toBe(false)

    const shortBase64 = freshMap()
    const shortEntry = shortBase64.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (shortEntry && typeof shortEntry.f32le === 'string') {
      shortEntry.f32le = shortEntry.f32le.slice(0, 512)
    }
    expect(decodeClapIndexMap(shortBase64).ok).toBe(false)

    const wrongSize = freshMap()
    const wrongSizeEntry = wrongSize.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (wrongSizeEntry) {
      const bytes = new Uint8Array(256)
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      wrongSizeEntry.f32le = btoa(binary)
    }
    expect(decodeClapIndexMap(wrongSize).ok).toBe(false)

    const nanVector = freshMap()
    const nanEntry = nanVector.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (nanEntry) {
      nanEntry.f32le = f32leWith((view) => view.setFloat32(0, Number.NaN, true))
    }
    expect(decodeClapIndexMap(nanVector).ok).toBe(false)

    const infVector = freshMap()
    const infEntry = infVector.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (infEntry) {
      infEntry.f32le = f32leWith((view) => view.setFloat32(4, Number.POSITIVE_INFINITY, true))
    }
    expect(decodeClapIndexMap(infVector).ok).toBe(false)

    const partial = freshMap()
    const partialEntry = partial.profiles[KEY_Q8]?.entries[UNICODE_PATH]
    if (partialEntry) partialEntry.f32le = 'broken'
    const partialResult = decodeClapIndexMap(partial)
    expect(partialResult.ok).toBe(false)
    if (!partialResult.ok) expect(partialResult.preserve).toBe(true)
  })

  it('refuses to encode invalid vectors, keys and sizes', () => {
    expect(() => encodeClapVectorF32le(new Float32Array(CLAP_DIM - 1))).toThrow()
    expect(() => encodeClapVectorF32le(new Float32Array(CLAP_DIM + 1))).toThrow()
    const nan = makeVector(5)
    nan[10] = Number.NaN
    expect(() => encodeClapVectorF32le(nan)).toThrow()
    const inf = makeVector(5)
    inf[10] = Number.POSITIVE_INFINITY
    expect(() => encodeClapVectorF32le(inf)).toThrow()

    const badState = baseMapState()
    const bucket = badState.profiles.get(KEY_Q8)
    if (!bucket) throw new Error('missing bucket')
    bucket.entries.set('/Music/bad.mp3', {
      sig: '1:1',
      vector: new Float32Array(CLAP_DIM - 1),
      at: 1,
    })
    expect(() => encodeClapIndexMap(badState)).toThrow()

    const badPathState = baseMapState()
    const pathBucket = badPathState.profiles.get(KEY_Q8)
    if (!pathBucket) throw new Error('missing bucket')
    pathBucket.entries.set('relative.mp3', {
      sig: '1:1',
      vector: makeVector(9),
      at: 1,
    })
    expect(() => encodeClapIndexMap(badPathState)).toThrow()
  })

  it('encodes Float32 little-endian bytes exactly', () => {
    const one = new Float32Array(CLAP_DIM)
    one[0] = 1
    one[1] = -2
    const encoded = encodeClapVectorF32le(one)
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
    expect(bytes.length).toBe(2048)
    expect([...bytes.slice(0, 8)]).toEqual([0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x00, 0xc0])
    const decoded = decodeClapVectorF32le(encoded)
    expect(decoded.length).toBe(CLAP_DIM)
    expect(decoded[0]).toBe(1)
    expect(decoded[1]).toBe(-2)
  })

  it('validates helper predicates', () => {
    expect(isValidClapProfileKey(KEY_Q8)).toBe(true)
    expect(isValidClapProfileKey('bad::key')).toBe(false)
    expect(isValidClapProfileKey('https://evil/model::q8::3x10s')).toBe(false)
    expect(isValidClapPathKey('/Music/Ünicode — 日本語.mp3')).toBe(true)
    expect(isValidClapPathKey('Music/a.mp3')).toBe(false)
    expect(isValidClapPathKey('/Music/../a.mp3')).toBe(false)
    expect(isValidClapPathKey('/Music/./a.mp3')).toBe(false)
    expect(isValidClapPathKey('')).toBe(false)
  })
})

describe('CLAP local cache format', () => {
  it('writes a distinct clap-cache marker and round-trips vectors and cleared profiles', () => {
    const wire = encodeClapCache(baseCacheState())
    expect(wire.format).toBe(CLAP_CACHE_FORMAT)
    expect(wire.version).toBe(CLAP_CACHE_VERSION)
    expect(wire.activeProfileKey).toBe(KEY_Q8)
    expect(wire.profiles[KEY_Q8]?.generation).toBe('0')
    expect(wire.profiles[KEY_FP32]?.entries).toEqual({})
    expect(wire.profiles[KEY_FP32]?.generation).toBe('cleared-3')

    const decoded = decodeClapCache(wire)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) throw new Error(decoded.error)
    const bucket = decoded.value.profiles.get(KEY_Q8)
    expect(bucket?.failed.has('/Music/failed.mp3')).toBe(true)
    const expected = baseCacheState().profiles.get(KEY_Q8)?.entries.get(UNICODE_PATH)
    const actual = bucket?.entries.get(UNICODE_PATH)
    expect(vectorBytes(actual?.vector ?? new Float32Array())).toEqual(
      vectorBytes(expected?.vector ?? new Float32Array()),
    )
    expect(decoded.value.profiles.get(KEY_FP32)?.generation).toBe('cleared-3')

    const raw = structuredClone(wire) as unknown as {
      format?: string
      version: number
      activeProfileKey: string
      profiles: Record<
        string,
        {
          profile: Record<string, unknown>
          generation?: string
          updatedAt: number
          entries: Record<string, { sig: string; at: number; vector: Float32Array | number[] }>
          failed?: string[]
        }
      >
    }
    for (const item of Object.values(raw.profiles)) {
      for (const entry of Object.values(item.entries)) {
        if (entry.vector instanceof Float32Array) entry.vector = Array.from(entry.vector)
      }
    }
    const arrayDecoded = decodeClapCache(raw)
    expect(arrayDecoded.ok).toBe(true)
    if (arrayDecoded.ok) {
      const arrayVector = arrayDecoded.value.profiles.get(KEY_Q8)?.entries.get(UNICODE_PATH)?.vector
      expect(vectorBytes(arrayVector ?? new Float32Array())).toEqual(
        vectorBytes(expected?.vector ?? new Float32Array()),
      )
    }
  })

  it('accepts legacy marker-less v2 cache but rejects wrong format, sizes and non-finite values', () => {
    const wire = encodeClapCache(baseCacheState())
    const legacy = structuredClone(wire) as unknown as Record<string, unknown>
    delete legacy.format
    const legacyProfiles = legacy.profiles as Record<
      string,
      { generation?: unknown; entries: Record<string, { vector: number[] }> }
    >
    for (const item of Object.values(legacyProfiles)) delete item.generation
    const decoded = decodeClapCache(legacy)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.value.profiles.get(KEY_Q8)?.generation).toBe('0')
    }

    expect(decodeClapCache(freshMap()).ok).toBe(false)
    expect(decodeClapCache(freshUserFile()).ok).toBe(false)

    const oldMap = freshMap()
    const oldMapResult = decodeClapCache(oldMap)
    expect(oldMapResult.ok).toBe(false)
    if (!oldMapResult.ok) expect(oldMapResult.preserve).toBe(true)

    const shortCache = structuredClone(wire) as unknown as {
      version: number
      activeProfileKey: string
      profiles: Record<
        string,
        {
          profile: Record<string, unknown>
          updatedAt: number
          entries: Record<string, { sig: string; at: number; vector: Float32Array | number[] }>
          failed?: string[]
        }
      >
    }
    const shortProfile = shortCache.profiles[KEY_Q8]
    if (!shortProfile) throw new Error('missing profile')
    shortProfile.entries['/Music/short.mp3'] = { sig: '1:1', at: 1, vector: new Float32Array(64) }
    expect(decodeClapCache(shortCache).ok).toBe(false)

    const nanCache = structuredClone(wire) as unknown as typeof shortCache
    const nanProfile = nanCache.profiles[KEY_Q8]
    if (!nanProfile) throw new Error('missing profile')
    const nan = makeVector(8)
    nan[3] = Number.NaN
    nanProfile.entries['/Music/nan.mp3'] = { sig: '1:1', at: 1, vector: nan }
    expect(decodeClapCache(nanCache).ok).toBe(false)

    const badFailed = baseCacheState()
    const failedBucket = badFailed.profiles.get(KEY_Q8)
    if (!failedBucket) throw new Error('missing bucket')
    failedBucket.failed.add('relative.mp3')
    expect(() => encodeClapCache(badFailed)).toThrow()

    const mismatched = encodeClapCache(baseCacheState()) as unknown as {
      version: number
      activeProfileKey: string
      profiles: Record<string, { profile: Record<string, unknown> }>
    }
    mismatched.profiles[KEY_Q8] = {
      ...mismatched.profiles[KEY_Q8],
      profile: { model: MODEL, dtype: 'fp32', windows: 1 },
    }
    expect(decodeClapCache(mismatched).ok).toBe(false)
  })

  it('decodes the legacy single-profile v1 cache strictly', () => {
    const legacy = {
      version: 1,
      model: MODEL,
      entries: {
        [UNICODE_PATH]: {
          sig: '10:20',
          vector: specialVector(),
          at: 123,
        },
      },
      failed: ['/Music/failed.mp3'],
    }
    const decoded = decodeLegacyClapCacheV1(legacy)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) throw new Error(decoded.error)
    expect(decoded.value.profile).toEqual(DEFAULT_CLAP_PROFILE)
    expect(vectorBytes(decoded.value.entries.get(UNICODE_PATH)?.vector ?? new Float32Array())).toEqual(
      vectorBytes(specialVector()),
    )
    expect(decoded.value.failed.has('/Music/failed.mp3')).toBe(true)

    const remote = { ...legacy, model: 'https://evil.example/model' }
    expect(decodeLegacyClapCacheV1(remote).ok).toBe(false)

    const short = {
      ...legacy,
      entries: { [UNICODE_PATH]: { sig: '1:1', vector: new Float32Array(32), at: 1 } },
    }
    expect(decodeLegacyClapCacheV1(short).ok).toBe(false)

    const nanVector = specialVector()
    nanVector[0] = Number.NaN
    const nan = {
      ...legacy,
      entries: {
        [UNICODE_PATH]: { sig: '1:1', vector: nanVector, at: 1 },
      },
    }
    expect(decodeLegacyClapCacheV1(nan).ok).toBe(false)
    expect(decodeLegacyClapCacheV1({ ...legacy, version: 2 }).ok).toBe(false)
  })
})

describe('CLAP user export/import files', () => {
  it('exports active profile v2 with v number[] and imports it back', () => {
    const vector = makeVector(11)
    const wire = encodeClapUserFileV2({ model: MODEL, dtype: 'q8', windows: 3 }, userFileEntries(vector))
    expect(wire.version).toBe(2)
    expect(wire.profileKey).toBe(KEY_Q8)
    expect(wire.model).toBe(MODEL)
    expect(wire.dim).toBe(CLAP_DIM)
    const exported = wire.entries[UNICODE_PATH]
    expect(exported).toBeDefined()
    expect(Array.isArray(exported?.v)).toBe(true)
    expect(exported?.v.length).toBe(CLAP_DIM)
    expect(exported?.v.every((n) => Number.isFinite(n))).toBe(true)
    expect(exported?.v[0]).toBe(Math.round((vector[0] ?? 0) * 10000) / 10000)

    const json = serializeClapUserFileV2({ model: MODEL, dtype: 'q8', windows: 3 }, userFileEntries(vector))
    const parsed = parseClapUserFile(json)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.error)
    expect(parsed.value.version).toBe(2)
    expect(parsed.value.profileKey).toBe(KEY_Q8)
    expect(parsed.value.profile).toEqual({ model: MODEL, dtype: 'q8', windows: 3 })
    const imported = parsed.value.entries.get(UNICODE_PATH)
    expect(imported?.sig).toBe('100:200')
    expect(imported?.at).toBe(1700000000000)
    expect(imported?.vector.length).toBe(CLAP_DIM)
    expect(imported?.vector.every(Number.isFinite)).toBe(true)
  })

  it('imports legacy v1 files with model metadata', () => {
    const raw = {
      version: 1,
      model: MODEL,
      dim: CLAP_DIM,
      entries: {
        [UNICODE_PATH]: {
          sig: '5:6',
          v: Array.from(makeVector(13)),
          at: 42,
        },
        '/Music/minimal.mp3': {
          v: Array.from(makeVector(14)),
        },
      },
    }
    const result = decodeClapUserFile(raw)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.value.version).toBe(1)
    expect(result.value.profile).toEqual(DEFAULT_CLAP_PROFILE)
    expect(result.value.profileKey).toBe(KEY_Q8)
    expect(result.value.entries.get(UNICODE_PATH)?.sig).toBe('5:6')
    expect(result.value.entries.get(UNICODE_PATH)?.at).toBe(42)
    expect(result.value.entries.get('/Music/minimal.mp3')?.sig).toBe('')
    expect(result.value.entries.get('/Music/minimal.mp3')?.at).toBe(0)
  })

  it('rejects unknown versions, mismatched profiles, remote models and invalid vectors', () => {
    const cases: ((raw: LooseUserFile) => void)[] = [
      (raw) => {
        raw.version = 3
      },
      (raw) => delete raw.version,
      (raw) => {
        raw.version = '2'
      },
      (raw) => {
        raw.dim = 256
      },
      (raw) => {
        raw.model = 'https://evil.example/model'
      },
      (raw) => {
        raw.profile = { model: 'https://evil.example/model', dtype: 'q8', windows: 3 }
        raw.profileKey = 'https://evil.example/model::q8::3x10s'
        raw.model = 'https://evil.example/model'
      },
      (raw) => {
        raw.profileKey = KEY_FP32
      },
      (raw) => {
        raw.model = MODEL
        if (raw.profile) raw.profile.model = 'other/model'
      },
      (raw) => {
        raw.profile = { model: MODEL, dtype: 'fp16', windows: 3 }
      },
      (raw) => {
        raw.profile = { model: MODEL, dtype: 'q8', windows: 2 }
      },
      (raw) => {
        raw.entries = null as unknown as LooseUserFile['entries']
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry) entry.v = Array.from(makeVector(1)).slice(0, 32)
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry) entry.v = Array.from(makeVector(1)).slice(0, 64)
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry) entry.v = Array.from(makeVector(1)).slice(0, CLAP_DIM - 1)
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry) entry.v = [...Array.from(makeVector(1)), 0]
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry && Array.isArray(entry.v)) entry.v[5] = Number.NaN
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry && Array.isArray(entry.v)) entry.v[5] = Number.POSITIVE_INFINITY
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry && Array.isArray(entry.v)) entry.v[5] = null
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry) delete entry.v
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry) entry.at = -10
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry) entry.sig = 7
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry && raw.entries) {
          raw.entries['relative.mp3'] = entry
        }
      },
      (raw) => {
        const entry = raw.entries?.[UNICODE_PATH]
        if (entry && raw.entries) {
          raw.entries['/Music/../evil.mp3'] = entry
        }
      },
    ]
    for (const [index, mutate] of cases.entries()) {
      const raw = freshUserFile()
      mutate(raw)
      const result = decodeClapUserFile(raw)
      expect(result.ok, `case ${index}`).toBe(false)
      if (!result.ok) expect(result.preserve).toBe(true)
    }

    const v1WithProfileKey = freshUserFile()
    v1WithProfileKey.version = 1
    expect(decodeClapUserFile(v1WithProfileKey).ok).toBe(false)

    expect(parseClapUserFile('not json').ok).toBe(false)
    expect(decodeClapUserFile(freshMap()).ok).toBe(false)
    expect(decodeClapUserFile(encodeClapCache(baseCacheState())).ok).toBe(false)
  })

  it('rejects non-finite Float32 overflow in exported values', () => {
    const vector = makeVector(3)
    const entries = new Map<string, ClapStoredEntry>([['/Music/a.mp3', { sig: '', vector, at: 1 }]])
    expect(() => encodeClapUserFileV2({ model: MODEL, dtype: 'q8', windows: 3 }, entries)).not.toThrow()
    const raw = freshUserFile()
    const entry = raw.entries?.[UNICODE_PATH]
    if (entry && Array.isArray(entry.v)) entry.v[0] = 1e300
    expect(decodeClapUserFile(raw).ok).toBe(false)
  })

  it('formats remain separated and reject each other', () => {
    const mapWire = encodeClapIndexMap(baseMapState())
    const cacheWire = encodeClapCache(baseCacheState())
    const userWire = encodeClapUserFileV2({ model: MODEL, dtype: 'q8', windows: 3 }, userFileEntries())

    expect(decodeClapIndexMap(cacheWire).ok).toBe(false)
    expect(decodeClapIndexMap(userWire).ok).toBe(false)
    expect(decodeClapCache(mapWire).ok).toBe(false)
    expect(decodeClapCache(userWire).ok).toBe(false)
    expect(decodeClapUserFile(mapWire).ok).toBe(false)
    expect(decodeClapUserFile(cacheWire).ok).toBe(false)
  })
})
