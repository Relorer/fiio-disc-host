import { describe, expect, it } from 'vitest'
import {
  AdaptiveConcurrencyController,
  CLAP_MODEL_ID,
  clapProfileKey,
  clapPrimaryActionLabel,
  clapProfileLabel,
  clapSimilarityToWeight,
  clusterEmbeddings,
  dot,
  l2Normalize,
  meanCentroid,
  parseClapProfileKey,
  planClapWindows,
} from '../../src/domain/clap'

describe('CLAP domain helpers', () => {
  it('plans start, middle, and end 10s windows for a normal track', () => {
    const windows = planClapWindows(180)
    expect(windows).toHaveLength(3)
    expect(windows.map((w) => w.name)).toEqual(['start', 'middle', 'end'])
    expect(windows[0]?.offsetSec).toBe(0)
    expect(windows[1]?.offsetSec).toBe(85)
    expect(windows[2]?.offsetSec).toBe(170)
  })

  it('plans a single full window for short tracks', () => {
    expect(planClapWindows(7.5)).toEqual([{ name: 'full', offsetSec: 0, durationSec: 7.5 }])
    expect(planClapWindows(0)).toEqual([])
  })

  it('plans 1, 5, and 9 windows for wider track coverage', () => {
    expect(planClapWindows(180, 10, 1)).toHaveLength(1)
    expect(planClapWindows(180, 10, 1)[0]?.offsetSec).toBe(85)
    const five = planClapWindows(180, 10, 5)
    expect(five).toHaveLength(5)
    expect(five[0]?.offsetSec).toBe(0)
    expect(five[4]?.offsetSec).toBe(170)
    const nine = planClapWindows(180, 10, 9)
    expect(nine).toHaveLength(9)
    expect(nine[0]?.offsetSec).toBe(0)
    expect(nine[8]?.offsetSec).toBe(170)
  })

  it('l2-normalizes vectors and computes dot product', () => {
    const a = l2Normalize([3, 4, 0])
    const b = l2Normalize([6, 8, 0])
    const c = l2Normalize([0, 0, 1])
    expect(dot(a, a)).toBeCloseTo(1, 5)
    expect(dot(a, b)).toBeCloseTo(1, 5)
    expect(dot(a, c)).toBeCloseTo(0, 5)
  })

  it('computes mean centroid normalized to unit length', () => {
    const centroid = meanCentroid([
      [1, 0, 0],
      [0, 1, 0],
    ])
    if (!centroid) throw Error('Expected a centroid')
    expect(dot(centroid, centroid)).toBeCloseTo(1, 5)
    expect(centroid[0]).toBeCloseTo(Math.SQRT1_2, 5)
    expect(centroid[1]).toBeCloseTo(Math.SQRT1_2, 5)
  })

  it('clusters well-separated vectors into distinct groups', () => {
    const entries = [
      { path: '/a1.flac', vector: l2Normalize([1, 0.05, 0]) },
      { path: '/a2.flac', vector: l2Normalize([0.98, -0.02, 0.01]) },
      { path: '/b1.flac', vector: l2Normalize([0, 1, 0.03]) },
      { path: '/b2.flac', vector: l2Normalize([0.02, 0.99, -0.01]) },
    ]
    const clusters = clusterEmbeddings(entries, 2)
    expect(clusters).toHaveLength(2)
    const sets = clusters.map((c) => new Set(c.paths))
    expect(
      sets.some((s) => s.has('/a1.flac') && s.has('/a2.flac')) &&
        sets.some((s) => s.has('/b1.flac') && s.has('/b2.flac')),
    ).toBe(true)
  })

  it('maps cosine similarity monotonically to wave weights', () => {
    const low = clapSimilarityToWeight(0.2)
    const mid = clapSimilarityToWeight(0.5)
    const high = clapSimilarityToWeight(0.8)
    expect(low).toBeLessThan(mid)
    expect(mid).toBeLessThan(high)
    expect(low).toBeGreaterThan(0)
  })

  it('round-trips CLAP profile keys and formats labels', () => {
    const profile = { model: CLAP_MODEL_ID, dtype: 'fp32' as const, windows: 3 as const }
    const key = clapProfileKey(profile)
    expect(key).toBe(`${CLAP_MODEL_ID}::fp32::3x10s`)
    expect(clapProfileLabel(profile)).toBe('fp32 · 3×10s')
    expect(parseClapProfileKey(key)).toEqual(profile)
    expect(parseClapProfileKey('bad::key')).toBeNull()
    expect(parseClapProfileKey(`${CLAP_MODEL_ID}::fp16::3x10s`)).toBeNull()
  })

  it('labels the main run button for start, resume, failed-only retry and pause', () => {
    const base = { busy: false, indexed: 0, remaining: 0, failed: 0 }
    expect(clapPrimaryActionLabel(base)).toBe('Start indexing')
    expect(clapPrimaryActionLabel({ ...base, indexed: 2, remaining: 1 })).toBe('Resume')
    expect(clapPrimaryActionLabel({ ...base, indexed: 2, remaining: 1, failed: 1 })).toBe('Resume')
    expect(clapPrimaryActionLabel({ ...base, indexed: 2, remaining: 0, failed: 1 })).toBe('Retry failed')
    expect(clapPrimaryActionLabel({ ...base, indexed: 0, remaining: 0, failed: 2 })).toBe('Retry failed')
    expect(clapPrimaryActionLabel({ ...base, busy: true, indexed: 2, remaining: 0, failed: 1 })).toBe('Pause')
  })

  it('auto-tunes concurrency up while throughput improves and steps back on plateau', () => {
    const tuner = new AdaptiveConcurrencyController(6, 0)
    expect(tuner.current).toBe(1)

    // Level 1: 2 tracks in 2000ms -> 1.0 trk/s -> probe 2
    tuner.recordSuccess(1000)
    expect(tuner.recordSuccess(2000)).toBe(true)
    expect(tuner.current).toBe(2)

    // Level 2: 2 tracks in 1200ms -> 1.67 trk/s -> probe 3
    tuner.recordSuccess(2600)
    expect(tuner.recordSuccess(3200)).toBe(true)
    expect(tuner.current).toBe(3)

    // Level 3: 3 tracks in 1200ms -> 2.5 trk/s -> probe 4
    tuner.recordSuccess(3600)
    tuner.recordSuccess(4000)
    expect(tuner.recordSuccess(4400)).toBe(true)
    expect(tuner.current).toBe(4)

    // Level 4: 4 tracks in 1800ms -> 2.22 trk/s (slower!) -> step back to 3 and lock
    tuner.recordSuccess(4900)
    tuner.recordSuccess(5300)
    tuner.recordSuccess(5800)
    expect(tuner.recordSuccess(6200)).toBe(true)
    expect(tuner.current).toBe(3)
    expect(tuner.best).toBe(3)
    expect(tuner.locked).toBe(true)
  })
})
