import { describe, expect, it } from 'vitest'
import {
  WAVE_INDEX_FORMAT,
  WAVE_INDEX_VERSION,
  WAVE_SCORE_SCALE,
  WAVE_STORE_FORMAT,
  WAVE_STORE_KEY,
  WAVE_STORE_VERSION,
  applyWaveLocalLyrics,
  applyWaveLocalResult,
  applyWaveServerSnapshot,
  clearWaveLocalError,
  composeWaveWorkingSnapshot,
  confirmWavePut,
  currentWaveAdapterVersions,
  decodeWaveIndexMap,
  decodeWaveLocalRecord,
  dequantizeWaveScore,
  emptyWaveIndexSnapshot,
  emptyWaveLocalState,
  encodeWaveIndexMap,
  encodeWaveLocalRecord,
  loadWaveLocalState,
  lookupWaveResult,
  parseWaveIndexMap,
  planWavePut,
  quantizeWaveScore,
  saveWaveLocalState,
  serializeWaveIndexMap,
  setWaveLocalError,
  waveLocalNeedsPut,
  waveLyricsFingerprint,
  waveSnapshotsEqual,
  waveTrackForPath,
  type WaveAdapterResult,
  type WaveAdapterVersion,
  type WaveIndexSnapshot,
  type WaveLocalState,
  type WaveLocalStoreIO,
  type WaveTrackRecord,
} from '../../src/stores/waveIndex'

const PATH_A = '/Music/Artist/a.flac'
const PATH_B = '/Music/Artist/b.flac'
const SIG_A = '180000:1700000000000'
const SIG_A2 = '190000:1700000005000'
const SIG_B = '210000:1700000000000'

function version(adapter: string): WaveAdapterVersion {
  const found = currentWaveAdapterVersions().get(adapter)
  if (!found) throw new Error(`missing adapter ${adapter}`)
  return found
}

function astResult(overrides: Partial<WaveAdapterResult> = {}): WaveAdapterResult {
  return {
    state: 'ok',
    labels: [
      [276, 8999],
      [137, 7500],
    ],
    confidence: 'high',
    source: 'audio',
    at: 1000,
    windows: 3,
    ...overrides,
  }
}

function lidResult(adapter = 'mms-lid', overrides: Partial<WaveAdapterResult> = {}): WaveAdapterResult {
  const labelId = adapter === 'mms-lid' ? 26 : 77
  return {
    state: 'ok',
    labels: [[labelId, 9500]],
    confidence: 'high',
    source: 'audio',
    at: 1200,
    ...overrides,
  }
}

function trackWith(
  sig: string,
  results: Record<string, WaveAdapterResult>,
  extra: Partial<WaveTrackRecord> = {},
): WaveTrackRecord {
  return {
    sig,
    at: 2000,
    results: new Map(Object.entries(results)),
    ...extra,
  }
}

function snapshotWith(tracks: Record<string, WaveTrackRecord>): WaveIndexSnapshot {
  return { adapters: currentWaveAdapterVersions(), tracks: new Map(Object.entries(tracks)) }
}

function stateWithCard(snapshot: WaveIndexSnapshot, etag: string | null = '"v1"'): WaveLocalState {
  return { card: { etag, snapshot }, pending: new Map(), errors: new Map() }
}

function withAst(state: WaveLocalState, path = PATH_A, sig = SIG_A, at = 5000): WaveLocalState {
  return applyWaveLocalResult(state, {
    path,
    sig,
    adapter: 'ast-audioset',
    state: 'ok',
    labels: [[276, 8999]],
    confidence: 'high',
    source: 'audio',
    at,
    windows: 2,
    now: at,
  })
}

function withLid(
  state: WaveLocalState,
  adapter: 'mms-lid' | 'voxlingua-lid' = 'mms-lid',
  path = PATH_A,
  sig = SIG_A,
  at = 6000,
): WaveLocalState {
  return applyWaveLocalResult(state, {
    path,
    sig,
    adapter,
    state: 'ok',
    labels: [[adapter === 'mms-lid' ? 26 : 77, 9500]],
    confidence: 'high',
    source: 'audio',
    at,
    now: at,
  })
}

class FakeCache implements WaveLocalStoreIO {
  data = new Map<string, unknown>()
  failGet = false
  failSet = false
  setCount = 0

  get(key: string): Promise<unknown> {
    if (this.failGet) return Promise.reject(new Error('IDB read failed'))
    return Promise.resolve(this.data.get(key))
  }

  set(key: string, value: unknown): Promise<boolean> {
    if (this.failSet) return Promise.resolve(false)
    this.setCount++
    this.data.set(key, structuredClone(value))
    return Promise.resolve(true)
  }

  delete(key: string): Promise<void> {
    this.data.delete(key)
    return Promise.resolve()
  }
}

describe('wave index schema, ranges and versions', () => {
  it('round-trips v1 compact results, quantized scores, lyric fingerprint and adapter versions', () => {
    const fingerprint = waveLyricsFingerprint('Музыка нас связала\nСлова: anonymous')
    const snapshot = snapshotWith({
      [PATH_A]: trackWith(
        SIG_A,
        {
          'ast-audioset': astResult(),
          'mms-lid': { state: 'unknown', labels: [], confidence: 'unknown', source: 'audio', at: 1500 },
        },
        { lyrics: { fp: fingerprint, state: 'confident', at: 1400 } },
      ),
    })
    const serialized = serializeWaveIndexMap(snapshot)
    const json = JSON.parse(serialized) as Record<string, unknown>
    expect(json.format).toBe(WAVE_INDEX_FORMAT)
    expect(json.version).toBe(WAVE_INDEX_VERSION)
    expect(serialized).not.toContain('Музыка нас связала')
    expect(serialized).not.toContain('Слова: anonymous')
    expect(serialized).not.toContain('vector')
    expect(serialized).not.toContain('audioBytes')
    expect(serialized).not.toContain('lyricsText')
    expect(JSON.stringify(json)).not.toContain('Музыка')

    const decoded = parseWaveIndexMap(serialized)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    const track = decoded.value.tracks.get(PATH_A)
    expect(track?.sig).toBe(SIG_A)
    expect(track?.lyrics?.fp).toBe(fingerprint)
    expect(track?.lyrics?.state).toBe('confident')
    const ast = track?.results.get('ast-audioset')
    expect(ast?.labels).toEqual([
      [276, 8999],
      [137, 7500],
    ])
    expect(ast?.windows).toBe(3)
    expect(track?.results.get('mms-lid')).toMatchObject({ state: 'unknown', labels: [], confidence: 'unknown' })
    expect(waveSnapshotsEqual(snapshot, decoded.value)).toBe(true)
  })

  it('quantizes scores to integer 0..10000 and fingerprints lyric text without exposing it', () => {
    expect(quantizeWaveScore(0.123456)).toBe(1235)
    expect(quantizeWaveScore(1.5)).toBe(WAVE_SCORE_SCALE)
    expect(quantizeWaveScore(-1)).toBe(0)
    expect(dequantizeWaveScore(9500)).toBe(0.95)
    expect(() => dequantizeWaveScore(9500.5)).toThrow()
    expect(() => quantizeWaveScore(Number.NaN)).toThrow()
    const first = waveLyricsFingerprint('some lyric text')
    const second = waveLyricsFingerprint('some lyric text')
    const other = waveLyricsFingerprint('another lyric text')
    const absent = waveLyricsFingerprint(null)
    expect(first).toBe(second)
    expect(first).not.toBe(other)
    expect(first).not.toBe(absent)
    expect(first).toMatch(/^[0-9a-f]{16}$/)
    expect(first).not.toContain('lyric')
  })

  it('rejects unknown format/version as a whole and marks preserve', () => {
    const index = encodeWaveIndexMap(emptyWaveIndexSnapshot())
    const wrongFormat = decodeWaveIndexMap({ ...index, format: 'clap-index' })
    expect(wrongFormat.ok).toBe(false)
    if (!wrongFormat.ok) expect(wrongFormat.preserve).toBe(true)
    const wrongVersion = decodeWaveIndexMap({ ...index, version: WAVE_INDEX_VERSION + 1 })
    expect(wrongVersion.ok).toBe(false)
    if (!wrongVersion.ok) expect(wrongVersion.preserve).toBe(true)
    expect(parseWaveIndexMap('{broken').ok).toBe(false)
  })

  it('validates paths, signatures, adapters, label ranges/order, timestamps and versions', () => {
    const base = encodeWaveIndexMap(snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult() }) }))
    interface LooseWire {
      adapters: Record<string, Record<string, unknown>>
      tracks: Record<string, Record<string, unknown>>
      [key: string]: unknown
    }
    const mutate = (change: (draft: LooseWire) => void): boolean => {
      const draft = structuredClone(base) as unknown as LooseWire
      change(draft)
      return decodeWaveIndexMap(draft).ok
    }
    const trackOf = (
      draft: LooseWire,
    ): Record<string, unknown> & {
      results: Record<string, Record<string, unknown>>
    } =>
      draft.tracks[PATH_A] as Record<string, unknown> & {
        results: Record<string, Record<string, unknown>>
      }

    expect(mutate(() => {})).toBe(true)
    expect(
      mutate((draft) => {
        draft.tracks['/Music/../bad.flac'] = trackOf(draft)
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).sig = 'not-a-signature'
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          labels: [[527, 5000]],
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          labels: [[276, 5000.5]],
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          labels: [[276, 10001]],
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          labels: [
            [137, 5000],
            [276, 7000],
          ],
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          labels: [
            [276, 5000],
            [276, 4000],
          ],
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          state: 'unknown',
          confidence: 'high',
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          state: 'ok',
          labels: [],
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['ast-audioset'] = {
          ...trackOf(draft).results['ast-audioset'],
          source: 'lyrics-raw',
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).results['missing-adapter'] = trackOf(draft).results['ast-audioset'] ?? {}
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        draft.adapters['ast-audioset'] = {
          ...(draft.adapters['ast-audioset'] as Record<string, unknown>),
          adapterRevision: 0,
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        draft.adapters['ast-audioset'] = {
          ...(draft.adapters['ast-audioset'] as Record<string, unknown>),
          dtype: 'fp16',
        }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).lyrics = { fp: 'not hex!', state: 'confident', at: 10 }
      }),
    ).toBe(false)
    expect(
      mutate((draft) => {
        trackOf(draft).lyrics = { fp: waveLyricsFingerprint('x'), state: 'guessed', at: 10 }
      }),
    ).toBe(false)
  })

  it('preserves unknown compatible blocks and unknown adapters across encode/decode', () => {
    const futureSnapshot = snapshotWith({
      [PATH_A]: trackWith(
        SIG_A,
        {
          'ast-audioset': { ...astResult(), extra: { detector: { note: 'future-field' } } },
          'future-emotion-v2': {
            state: 'ok',
            labels: [[3, 4200]],
            confidence: 'medium',
            source: 'audio',
            at: 1700,
            extra: { kept: 1 },
          },
        },
        { lyrics: { fp: waveLyricsFingerprint('x'), state: 'absent', at: 100, extra: { lrc: { cached: true } } } },
      ),
    })
    futureSnapshot.adapters.set('future-emotion-v2', {
      adapterRevision: 2,
      modelRevision: 'rev-a',
      processorRevision: 'rev-b',
      dtype: 'fp32',
      labelCount: 16,
      extra: { license: { id: 'MIT' } },
    })
    const raw = encodeWaveIndexMap(futureSnapshot) as unknown as Record<string, unknown>
    raw['futureBlock'] = { version: 7, entries: [{ a: 1 }] }
    const tracks = raw.tracks as Record<string, Record<string, unknown>>
    tracks[PATH_A] = { ...tracks[PATH_A], futureTrackField: ['keep', 1] }
    const decoded = decodeWaveIndexMap(raw)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(decoded.value.extra?.futureBlock).toEqual({ version: 7, entries: [{ a: 1 }] })
    const reencoded = encodeWaveIndexMap(decoded.value) as unknown as Record<string, unknown>
    expect(reencoded.futureBlock).toEqual({ version: 7, entries: [{ a: 1 }] })
    const encodedTracks = reencoded.tracks as Record<string, Record<string, unknown>>
    expect(encodedTracks[PATH_A]?.futureTrackField).toEqual(['keep', 1])
    const encodedResults = (encodedTracks[PATH_A]?.results ?? {}) as Record<string, Record<string, unknown>>
    expect(encodedResults['future-emotion-v2']).toMatchObject({ labels: [[3, 4200]], confidence: 'medium' })
    const encodedLyrics = encodedTracks[PATH_A]?.lyrics as Record<string, unknown>
    expect(encodedLyrics.lrc).toEqual({ cached: true })
    const versionExtra = (reencoded.adapters as Record<string, Record<string, unknown>>)['future-emotion-v2']
    expect(versionExtra?.license).toEqual({ id: 'MIT' })
  })

  it('rejects encode of invalid internal results so bad data never reaches the player', () => {
    const snapshot = snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult() }) })
    const result = snapshot.tracks.get(PATH_A)?.results.get('ast-audioset')
    if (!result) throw new Error('missing result')
    result.labels = [[9999, 5000]]
    expect(() => serializeWaveIndexMap(snapshot)).toThrow()
  })
})

describe('wave result states: none, completed unknown and temporary error', () => {
  it('distinguishes missing, completed unknown, ok and temporary error; errors stay local', () => {
    let state = emptyWaveLocalState()
    expect(lookupWaveResult(state, PATH_A, 'ast-audioset').status).toBe('none')

    state = applyWaveLocalResult(state, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'mms-lid',
      state: 'unknown',
      labels: [],
      confidence: 'unknown',
      source: 'audio',
      at: 100,
      now: 100,
    })
    expect(lookupWaveResult(state, PATH_A, 'mms-lid').status).toBe('unknown')
    expect(lookupWaveResult(state, PATH_A, 'ast-audioset').status).toBe('none')

    state = setWaveLocalError(state, {
      path: PATH_A,
      adapter: 'ast-audioset',
      code: 'model-timeout',
      message: 'AST backend timed out',
      at: 200,
      now: 200,
    })
    const errorLookup = lookupWaveResult(state, PATH_A, 'ast-audioset')
    expect(errorLookup.status).toBe('error')
    expect(errorLookup.error?.code).toBe('model-timeout')
    // A temporary error does not become a completed unknown result.
    expect(lookupWaveResult(state, PATH_A, 'mms-lid').status).toBe('unknown')
    expect(timeErrors(state)).toBe(1)

    const recorded = encodeWaveLocalRecord(state)
    expect(recorded.errors?.[PATH_A]?.['ast-audioset']?.code).toBe('model-timeout')
    const planned = planWavePut(state)
    const body = JSON.parse(planned.body) as Record<string, unknown>
    expect(JSON.stringify(body)).not.toContain('model-timeout')
    expect(JSON.stringify(body)).not.toContain('AST backend timed out')
    const rawTrack = (body.tracks as Record<string, Record<string, unknown>>)[PATH_A]
    expect(Object.keys((rawTrack?.results ?? {}) as Record<string, unknown>)).toEqual(['mms-lid'])

    state = withAst(state, PATH_A, SIG_A, 300)
    expect(lookupWaveResult(state, PATH_A, 'ast-audioset').status).toBe('ok')
    expect(timeErrors(state)).toBe(0)
    state = clearWaveLocalError(state, { path: PATH_B, adapter: 'mms-lid' })
    expect(timeErrors(state)).toBe(0)
  })

  it('treats a stale file signature as no result for lookup', () => {
    const state = withAst(emptyWaveLocalState(), PATH_A, SIG_A)
    expect(lookupWaveResult(state, PATH_A, 'ast-audioset', { currentSig: SIG_A }).status).toBe('ok')
    expect(lookupWaveResult(state, PATH_A, 'ast-audioset', { currentSig: SIG_A2 }).status).toBe('none')
  })
})

function timeErrors(state: WaveLocalState): number {
  let count = 0
  for (const perPath of state.errors.values()) count += perPath.size
  return count
}

describe('local store, pending plan and confirmation', () => {
  it('round-trips the local wave-index-v1 record and rejects corrupt records without overwriting', async () => {
    let state = withAst(emptyWaveLocalState())
    state = withLid(state)
    state = applyWaveLocalLyrics(state, {
      path: PATH_A,
      sig: SIG_A,
      fp: waveLyricsFingerprint('lyrics'),
      state: 'confident',
      at: 7000,
      now: 7000,
    })
    state = setWaveLocalError(state, {
      path: PATH_B,
      adapter: 'mms-lid',
      code: 'decode-failed',
      message: 'Could not decode audio',
      at: 8000,
      now: 8000,
    })
    const wire = encodeWaveLocalRecord(state)
    expect(wire.format).toBe(WAVE_STORE_FORMAT)
    expect(wire.version).toBe(WAVE_STORE_VERSION)
    const decoded = decodeWaveLocalRecord(structuredClone(wire))
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(waveSnapshotsEqual(composeWaveWorkingSnapshot(state), composeWaveWorkingSnapshot(decoded.value))).toBe(true)
    expect(decoded.value.pending.get(PATH_A)?.lyrics?.state).toBe('confident')
    expect(decoded.value.errors.get(PATH_B)?.get('mms-lid')?.code).toBe('decode-failed')

    const cache = new FakeCache()
    expect(await saveWaveLocalState(cache, state)).toBe(true)
    expect(cache.data.has(WAVE_STORE_KEY)).toBe(true)
    const loaded = await loadWaveLocalState(cache)
    expect(loaded.ok).toBe(true)
    expect(loaded.source).toBe('store')

    const corrupt = new FakeCache()
    corrupt.data.set(WAVE_STORE_KEY, { format: 'wave-store', version: 99, card: {} })
    const failed = await loadWaveLocalState(corrupt)
    expect(failed.ok).toBe(false)
    expect(failed.preserve).toBe(true)
    const stillCorrupt = corrupt.data.get(WAVE_STORE_KEY) as Record<string, unknown>
    expect(stillCorrupt.version).toBe(99)

    const unable = new FakeCache()
    unable.failGet = true
    const ioFailed = await loadWaveLocalState(unable)
    expect(ioFailed.ok).toBe(false)
    expect(ioFailed.ioError).toBe(true)
  })

  it('prunes pending results computed with an obsolete adapter version on load', async () => {
    const cache = new FakeCache()
    let state = withAst(emptyWaveLocalState())
    const oldVersion: WaveAdapterVersion = { ...version('ast-audioset'), modelRevision: 'old-ast-revision' }
    state = applyWaveLocalResult(state, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'ast-audioset',
      state: 'ok',
      labels: [[276, 8999]],
      confidence: 'high',
      source: 'audio',
      at: 5000,
      version: oldVersion,
      now: 5000,
    })
    const wire = encodeWaveLocalRecord(state)
    cache.data.set(WAVE_STORE_KEY, structuredClone(wire))
    const loaded = await loadWaveLocalState(cache)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok || !loaded.state) return
    expect(loaded.state.pending.size).toBe(0)
    expect(waveLocalNeedsPut(loaded.state)).toBe(false)
  })

  it('plans a conditional PUT and confirms only the sent changes', () => {
    let state = emptyWaveLocalState()
    state = withAst(state)
    const firstPlan = planWavePut(state)
    expect(firstPlan.ifMatch).toBeNull()
    expect(firstPlan.ifNoneMatch).toBe('*')
    expect(firstPlan.body).toContain(WAVE_INDEX_FORMAT)
    const sent = JSON.parse(firstPlan.body) as Record<string, unknown>
    expect((sent.adapters as Record<string, unknown>)['ast-audioset']).toBeDefined()

    // Another change arrives while the PUT is in flight.
    state = withLid(state, 'mms-lid', PATH_A, SIG_A, 6500)
    const confirmed = confirmWavePut(state, firstPlan.snapshot, '"v2"', 9000)
    expect(confirmed.card.etag).toBe('"v2"')
    expect(confirmed.pending.get(PATH_A)?.results.has('ast-audioset')).toBe(false)
    expect(confirmed.pending.get(PATH_A)?.results.has('mms-lid')).toBe(true)
    expect(waveLocalNeedsPut(confirmed)).toBe(true)

    const secondPlan = planWavePut(confirmed)
    expect(secondPlan.ifMatch).toBe('"v2"')
    expect(secondPlan.ifNoneMatch).toBeNull()
    const body = JSON.parse(secondPlan.body) as {
      tracks: Record<string, { results: Record<string, unknown> }>
    }
    expect(Object.keys(body.tracks[PATH_A]?.results ?? {}).sort()).toEqual(['ast-audioset', 'mms-lid'])

    const finalState = confirmWavePut(confirmed, secondPlan.snapshot, '"v3"', 9100)
    expect(finalState.pending.size).toBe(0)
    expect(waveLocalNeedsPut(finalState)).toBe(false)
  })

  it('clears pending when the card already has the same result and ignores lyric-derived overwrite by audio', () => {
    let state = applyWaveLocalLyrics(emptyWaveLocalState(), {
      path: PATH_A,
      sig: SIG_A,
      fp: waveLyricsFingerprint('Russian lyrics'),
      state: 'confident',
      at: 100,
      now: 100,
    })
    state = applyWaveLocalResult(state, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'mms-lid',
      state: 'ok',
      labels: [[26, 10000]],
      confidence: 'high',
      source: 'lyrics',
      at: 200,
      now: 200,
    })
    state = applyWaveLocalResult(state, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'mms-lid',
      state: 'ok',
      labels: [[2, 9000]],
      confidence: 'high',
      source: 'audio',
      at: 900,
      now: 900,
    })
    const result = lookupWaveResult(state, PATH_A, 'mms-lid')
    expect(result.status).toBe('ok')
    expect(result.result?.source).toBe('lyrics')
    expect(result.result?.labels).toEqual([[26, 10000]])

    // When lyrics stop being confident, a fresh audio result may replace it.
    state = applyWaveLocalLyrics(state, {
      path: PATH_A,
      sig: SIG_A,
      fp: waveLyricsFingerprint(null),
      state: 'absent',
      at: 1000,
      now: 1000,
    })
    state = applyWaveLocalResult(state, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'mms-lid',
      state: 'ok',
      labels: [[2, 9000]],
      confidence: 'high',
      source: 'audio',
      at: 1100,
      now: 1100,
    })
    expect(lookupWaveResult(state, PATH_A, 'mms-lid').result?.source).toBe('audio')

    const card = snapshotWith({
      [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult({ labels: [[276, 8999]] }) }),
    })
    let same = stateWithCard(card)
    same = applyWaveLocalResult(same, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'ast-audioset',
      state: 'ok',
      labels: [[276, 8999]],
      confidence: 'high',
      source: 'audio',
      at: 1000,
      windows: 3,
      now: 5000,
    })
    expect(waveLocalNeedsPut(same)).toBe(false)
  })
})

describe('merging two clients, conflicts, file replacement and partial adapter versions', () => {
  it('keeps independent adapter results from both clients and deduplicates confirmed work', () => {
    const empty = emptyWaveLocalState()
    const clientA = withAst(empty, PATH_A, SIG_A, 3000)
    const planA = planWavePut(clientA)
    const confirmedA = confirmWavePut(clientA, planA.snapshot, '"a1"', 4000)

    // Client B started from an empty card and adds the LID result.
    let clientB = withLid(empty, 'mms-lid', PATH_A, SIG_A, 3500)
    const mergedB = applyWaveServerSnapshot(clientB, { etag: '"a1"', snapshot: planA.snapshot }, { now: 5000 })
    clientB = mergedB.state
    expect(mergedB.needsPut).toBe(true)
    expect(mergedB.conflicts).toEqual([])
    const workingB = mergedB.working.tracks.get(PATH_A)
    expect([...(workingB?.results.keys() ?? [])].sort()).toEqual(['ast-audioset', 'mms-lid'])

    const planB = planWavePut(clientB)
    const body = JSON.parse(planB.body) as {
      tracks: Record<string, { results: Record<string, unknown> }>
    }
    expect(Object.keys(body.tracks[PATH_A]?.results ?? {}).sort()).toEqual(['ast-audioset', 'mms-lid'])
    expect(planB.ifMatch).toBe('"a1"')
    const confirmedB = confirmWavePut(clientB, planB.snapshot, '"b2"', 6000)
    expect(waveLocalNeedsPut(confirmedB)).toBe(false)

    // Client A fetches B's snapshot; nothing pending remains and both survive.
    const mergedA = applyWaveServerSnapshot(confirmedA, { etag: '"b2"', snapshot: planB.snapshot }, { now: 7000 })
    expect(mergedA.needsPut).toBe(false)
    expect(mergedA.conflicts).toEqual([])
    expect([...(mergedA.state.card.snapshot.tracks.get(PATH_A)?.results.keys() ?? [])].sort()).toEqual([
      'ast-audioset',
      'mms-lid',
    ])
  })

  it('resolves conflicting edits for the same adapter by source priority and timestamp', () => {
    const base = stateWithCard(
      snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult({ at: 1000 }) }) }),
    )
    // Local changed AST to a newer result.
    let local = applyWaveLocalResult(base, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'ast-audioset',
      state: 'ok',
      labels: [[137, 9900]],
      confidence: 'high',
      source: 'audio',
      at: 5000,
      now: 5000,
    })
    const serverSnapshot = snapshotWith({
      [PATH_A]: trackWith(SIG_A, {
        'ast-audioset': astResult({ labels: [[216, 8800]], at: 4000 }),
      }),
    })
    let merged = applyWaveServerSnapshot(local, { etag: '"s1"', snapshot: serverSnapshot }, { now: 6000 })
    expect(merged.needsPut).toBe(true)
    expect(merged.conflicts).toEqual([])
    expect(merged.working.tracks.get(PATH_A)?.results.get('ast-audioset')?.labels).toEqual([[137, 9900]])
    expect(waveSnapshotsEqual(merged.working, composeWaveWorkingSnapshot(merged.state))).toBe(true)

    // Server has a newer result for the same adapter: server wins and pending is dropped.
    local = applyWaveLocalResult(base, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'ast-audioset',
      state: 'ok',
      labels: [[137, 9900]],
      confidence: 'high',
      source: 'audio',
      at: 4000,
      now: 4000,
    })
    const newerServer = snapshotWith({
      [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult({ labels: [[216, 8800]], at: 5000 }) }),
    })
    merged = applyWaveServerSnapshot(local, { etag: '"s2"', snapshot: newerServer }, { now: 6000 })
    expect(merged.needsPut).toBe(false)
    expect(merged.conflicts[0]).toMatchObject({ kind: 'adapter', adapter: 'ast-audioset', reason: 'older' })

    // Equal timestamps keep the server result and report a tie.
    local = applyWaveLocalResult(base, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'ast-audioset',
      state: 'ok',
      labels: [[137, 9900]],
      confidence: 'high',
      source: 'audio',
      at: 4000,
      now: 4000,
    })
    const tied = snapshotWith({
      [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult({ labels: [[216, 8800]], at: 4000 }) }),
    })
    merged = applyWaveServerSnapshot(local, { etag: '"s3"', snapshot: tied }, { now: 6000 })
    expect(merged.needsPut).toBe(false)
    expect(merged.conflicts[0]).toMatchObject({ kind: 'adapter', reason: 'tie' })
  })

  it('lets lyrics win over an old audio LID result even when audio has a newer timestamp', () => {
    const base = stateWithCard(
      snapshotWith({
        [PATH_A]: trackWith(SIG_A, { 'mms-lid': lidResult('mms-lid', { at: 1000 }) }),
      }),
    )
    let local = applyWaveLocalLyrics(base, {
      path: PATH_A,
      sig: SIG_A,
      fp: waveLyricsFingerprint('Русский текст песни'),
      state: 'confident',
      at: 3000,
      now: 3000,
    })
    local = applyWaveLocalResult(local, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'mms-lid',
      state: 'ok',
      labels: [[26, 10000]],
      confidence: 'high',
      source: 'lyrics',
      at: 3100,
      now: 3100,
    })
    const serverAudio = snapshotWith({
      [PATH_A]: trackWith(
        SIG_A,
        { 'mms-lid': lidResult('mms-lid', { labels: [[2, 9999]], at: 9000 }) },
        { lyrics: { fp: waveLyricsFingerprint('unrelated old'), state: 'ambiguous', at: 100 } },
      ),
    })
    const merged = applyWaveServerSnapshot(local, { etag: '"l1"', snapshot: serverAudio }, { now: 9500 })
    expect(merged.needsPut).toBe(true)
    const mergedResult = merged.working.tracks.get(PATH_A)?.results.get('mms-lid')
    expect(mergedResult?.source).toBe('lyrics')
    expect(mergedResult?.labels).toEqual([[26, 10000]])

    // The reverse direction: server lyrics result wins over newer pending audio result.
    const baseAudio = stateWithCard(
      snapshotWith({
        [PATH_A]: trackWith(
          SIG_A,
          { 'mms-lid': lidResult('mms-lid', { source: 'lyrics', labels: [[26, 10000]], at: 1100 }) },
          { lyrics: { fp: waveLyricsFingerprint('Русский текст песни'), state: 'confident', at: 1000 } },
        ),
      }),
    )
    const pendingAudio = applyWaveLocalResult(baseAudio, {
      path: PATH_A,
      sig: SIG_A,
      adapter: 'mms-lid',
      state: 'ok',
      labels: [[2, 9999]],
      confidence: 'high',
      source: 'audio',
      at: 9000,
      now: 9000,
    })
    const serverLyrics = snapshotWith({
      [PATH_A]: trackWith(
        SIG_A,
        { 'mms-lid': lidResult('mms-lid', { source: 'lyrics', labels: [[26, 10000]], at: 1500 }) },
        { lyrics: { fp: waveLyricsFingerprint('Русский текст песни'), state: 'confident', at: 1000 } },
      ),
    })
    const merged2 = applyWaveServerSnapshot(pendingAudio, { etag: '"l2"', snapshot: serverLyrics }, { now: 9500 })
    expect(merged2.working.tracks.get(PATH_A)?.results.get('mms-lid')?.source).toBe('lyrics')
    expect(merged2.needsPut).toBe(false)
  })

  it('handles replaced file signatures: new pending replaces old, stale pending is dropped', () => {
    const base = stateWithCard(
      snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult({ at: 1000 }) }) }),
    )
    // Local learned that the file was replaced and computed a new result.
    const localNew = withAst(base, PATH_A, SIG_A2, 5000)
    const serverOld = snapshotWith({
      [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult({ at: 2000 }), 'mms-lid': lidResult() }),
    })
    let merged = applyWaveServerSnapshot(
      localNew,
      { etag: '"f1"', snapshot: serverOld },
      {
        now: 6000,
        currentSignatures: new Map([[PATH_A, SIG_A2]]),
      },
    )
    expect(merged.needsPut).toBe(true)
    expect(merged.working.tracks.get(PATH_A)?.sig).toBe(SIG_A2)
    expect([...(merged.working.tracks.get(PATH_A)?.results.keys() ?? [])]).toEqual(['ast-audioset'])

    // Server moved to the newer signature; stale local pending for the old file is dropped.
    const localOld = withAst(base, PATH_A, SIG_A, 9000)
    const serverNew = snapshotWith({ [PATH_A]: trackWith(SIG_A2, { 'mms-lid': lidResult('mms-lid', { at: 4000 }) }) })
    merged = applyWaveServerSnapshot(
      localOld,
      { etag: '"f2"', snapshot: serverNew },
      {
        now: 10000,
        currentSignatures: new Map([[PATH_A, SIG_A2]]),
      },
    )
    expect(merged.needsPut).toBe(false)
    expect(merged.conflicts[0]).toMatchObject({ kind: 'signature', path: PATH_A })
    expect(merged.state.card.snapshot.tracks.get(PATH_A)?.sig).toBe(SIG_A2)

    // Without library signatures the newer track timestamp decides; ties keep the card.
    const tieLocal = withAst(stateWithCard(snapshotWith({ [PATH_A]: trackWith(SIG_A, {}) })), PATH_A, SIG_A, 1000)
    const tieServer = snapshotWith({ [PATH_A]: trackWith(SIG_A2, { 'mms-lid': lidResult() }) })
    const tieMerged = applyWaveServerSnapshot(tieLocal, { etag: '"f3"', snapshot: tieServer }, { now: 10000 })
    expect(tieMerged.needsPut).toBe(false)
    expect(tieMerged.conflicts.some((conflict) => conflict.kind === 'signature')).toBe(true)

    // A pending change for a new signature replaces an old card track in the working view.
    const replaced = applyWaveServerSnapshot(
      stateWithCard(snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'mms-lid': lidResult() }) })),
      { etag: '"f4"', snapshot: snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'mms-lid': lidResult() }) }) },
      { now: 1000 },
    )
    const replacedPending = withAst(replaced.state, PATH_A, SIG_A2, 2000)
    const working = composeWaveWorkingSnapshot(replacedPending).tracks.get(PATH_A)
    expect(working?.sig).toBe(SIG_A2)
    expect(waveTrackForPath(replacedPending, PATH_A)?.results.has('mms-lid')).toBe(false)
  })

  it('handles a partial adapter version change without losing other adapters', () => {
    const serverSnapshot = snapshotWith({})
    const serverWire = encodeWaveIndexMap(serverSnapshot)
    // Server was written by an older AST build; MMS stays current.
    const serverAstVersion = serverWire.adapters['ast-audioset']
    if (!serverAstVersion) throw new Error('missing AST version')
    serverWire.adapters['ast-audioset'] = { ...serverAstVersion, modelRevision: 'old-ast-revision' }
    serverWire.tracks[PATH_A] = {
      sig: SIG_A,
      at: 2000,
      results: {
        'ast-audioset': {
          state: 'ok',
          labels: [[137, 4000]],
          confidence: 'medium',
          source: 'audio',
          at: 1000,
        },
        'mms-lid': {
          state: 'ok',
          labels: [[26, 9000]],
          confidence: 'high',
          source: 'audio',
          at: 1200,
        },
      },
    }
    const decodedServer = decodeWaveIndexMap(structuredClone(serverWire))
    expect(decodedServer.ok).toBe(true)
    if (!decodedServer.ok) return

    let local = stateWithCard(decodedServer.value, '"old"')
    local = applyWaveLocalResult(local, {
      path: PATH_B,
      sig: SIG_B,
      adapter: 'ast-audioset',
      state: 'ok',
      labels: [[276, 8800]],
      confidence: 'high',
      source: 'audio',
      at: 5000,
      now: 5000,
    })
    const merged = applyWaveServerSnapshot(local, { etag: '"old"', snapshot: decodedServer.value }, { now: 6000 })
    expect(merged.needsPut).toBe(true)
    expect(merged.working.adapters.get('ast-audioset')).toEqual(version('ast-audioset'))
    const workingA = merged.working.tracks.get(PATH_A)
    // Old AST result is stale and removed; MMS for the other adapter survives.
    expect(workingA?.results.has('ast-audioset')).toBe(false)
    expect(workingA?.results.get('mms-lid')?.labels).toEqual([[26, 9000]])
    expect(merged.working.tracks.get(PATH_B)?.results.get('ast-audioset')?.labels).toEqual([[276, 8800]])

    const plan = planWavePut(merged.state)
    const planJson = JSON.parse(plan.body) as {
      adapters: Record<string, { adapterRevision: number }>
      tracks: Record<string, { results: Record<string, unknown> }>
    }
    expect(planJson.adapters['ast-audioset']?.adapterRevision).toBe(version('ast-audioset').adapterRevision)
    expect(planJson.tracks[PATH_A]?.results['mms-lid']).toBeDefined()
    expect(planJson.tracks[PATH_A]?.results['ast-audioset']).toBeUndefined()
    expect(planJson.tracks[PATH_B]?.results['ast-audioset']).toBeDefined()

    // A newer server adapter version blocks stale local pending work for that adapter.
    const newerWire = encodeWaveIndexMap(
      snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'ast-audioset': astResult({ labels: [[216, 7000]] }) }) }),
    )
    const newerAstVersion = newerWire.adapters['ast-audioset']
    if (!newerAstVersion) throw new Error('missing AST version')
    newerWire.adapters['ast-audioset'] = {
      ...newerAstVersion,
      adapterRevision: 99,
      modelRevision: 'future-ast-revision',
    }
    const newerDecoded = decodeWaveIndexMap(structuredClone(newerWire))
    expect(newerDecoded.ok).toBe(true)
    if (!newerDecoded.ok) return
    let staleLocal = stateWithCard(newerDecoded.value, '"new"')
    staleLocal = withAst(staleLocal, PATH_A, SIG_A, 5000)
    const blocked = applyWaveServerSnapshot(
      staleLocal,
      { etag: '"new"', snapshot: newerDecoded.value },
      {
        now: 6000,
      },
    )
    expect(blocked.needsPut).toBe(false)
    expect(blocked.conflicts[0]).toMatchObject({ kind: 'version', adapter: 'ast-audioset', reason: 'server-newer' })
    expect(blocked.state.card.snapshot.tracks.get(PATH_A)?.results.get('ast-audioset')?.labels).toEqual([[216, 7000]])
  })

  it('preserves unknown result blocks and top-level extras while merging pending changes', () => {
    const raw = encodeWaveIndexMap(
      snapshotWith({ [PATH_A]: trackWith(SIG_A, { 'mms-lid': lidResult() }) }),
    ) as unknown as Record<string, unknown>
    raw['futureBlock'] = { keep: true }
    const tracks = raw.tracks as Record<string, Record<string, unknown>>
    tracks[PATH_A] = { ...tracks[PATH_A], futureTrack: 'yes' }
    const results = tracks[PATH_A].results as Record<string, Record<string, unknown>>
    results['mms-lid'] = { ...results['mms-lid'], futureResult: { value: 2 } }
    const decoded = decodeWaveIndexMap(raw)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    const state = withAst(stateWithCard(decoded.value, '"u1"'), PATH_A, SIG_A, 5000)
    const plan = planWavePut(state)
    const body = JSON.parse(plan.body) as Record<string, unknown>
    expect(body.futureBlock).toEqual({ keep: true })
    const bodyTracks = body.tracks as Record<string, Record<string, unknown>>
    expect(bodyTracks[PATH_A]?.futureTrack).toBe('yes')
    const bodyResults = bodyTracks[PATH_A]?.results as Record<string, Record<string, unknown>>
    expect(bodyResults['mms-lid']?.futureResult).toEqual({ value: 2 })
    expect(bodyResults['ast-audioset']).toBeDefined()
  })
})

describe('size of a synthetic 20k-record wave index', () => {
  it('fits into the 16 MiB player limit with compact quantized records', () => {
    const adapters = currentWaveAdapterVersions()
    const tracks = new Map<string, WaveTrackRecord>()
    const astLabels = Array.from({ length: 12 }, (_, index) => [index * 17, 9000 - index * 300] as [number, number])
    const lidLabels = Array.from({ length: 8 }, (_, index) => [index * 5, 9500 - index * 500] as [number, number])
    for (let i = 0; i < 20_000; i++) {
      const path = `/Music/Artist ${i % 500}/Album ${i % 40}/Track ${i}.flac`
      tracks.set(path, {
        sig: `${180_000 + (i % 60) * 1000}:${1_700_000_000_000 + i}`,
        at: 1_700_000_000_000 + i,
        lyrics: {
          fp: waveLyricsFingerprint(`lyrics-${i}`),
          state: i % 3 === 0 ? 'confident' : 'absent',
          at: 1_700_000_000_000 + i,
        },
        results: new Map<string, WaveAdapterResult>([
          [
            'ast-audioset',
            {
              state: 'ok',
              labels: astLabels,
              confidence: 'high',
              source: 'audio',
              at: 1_700_000_000_000 + i,
              windows: 3,
            },
          ],
          [
            'mms-lid',
            {
              state: 'ok',
              labels: lidLabels,
              confidence: 'high',
              source: 'audio',
              at: 1_700_000_000_000 + i,
            },
          ],
        ]),
      })
    }
    const snapshot: WaveIndexSnapshot = { adapters, tracks }
    const body = serializeWaveIndexMap(snapshot)
    const bytes = new TextEncoder().encode(body).byteLength
    expect(tracks.size).toBe(20_000)
    expect(bytes).toBeLessThan(16 * 1024 * 1024)
    expect(bytes).toBeGreaterThan(20_000 * 200)
    const decoded = parseWaveIndexMap(body)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.value.tracks.size).toBe(20_000)
      const sample = decoded.value.tracks.get('/Music/Artist 0/Album 0/Track 0.flac')
      expect(sample?.results.get('ast-audioset')?.labels.length).toBe(12)
    }
  })
})
