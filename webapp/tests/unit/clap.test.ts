import { describe, expect, it } from 'vitest'
import {
  CLAP_MODEL_ID,
  clapProfileKey,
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
})
