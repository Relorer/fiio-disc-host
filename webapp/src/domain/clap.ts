/**
 * Pure CLAP audio embedding math, windowing, clustering, and wave scoring.
 *
 * Adapted from `musik` (src/musik/embed/segments.py, clap.py, index/clusters.py):
 *  - Fixed 10s model windows at 48 kHz (start / middle / end) so embeddings
 *    are reproducible instead of randomly cropped.
 *  - L2-normalized vectors so cosine similarity is a simple dot product.
 *  - Cosine k-means for optional automatic sound-based playlists.
 */

export const CLAP_MODEL_ID = 'Xenova/clap-htsat-unfused'
export const CLAP_SAMPLE_RATE = 48_000
export const CLAP_WINDOW_SEC = 10
export const CLAP_DIM = 512
/** Minimum indexed tracks before My Wave switches from classic heuristic to CLAP mode. */
export const CLAP_MIN_WAVE_TRACKS = 10

export type ClapDtype = 'q8' | 'fp32'
export type ClapWindowCount = 1 | 3

/** Parameters that define a uniform CLAP embedding space. */
export interface ClapProfile {
  model: string
  dtype: ClapDtype
  windows: ClapWindowCount
}

export const DEFAULT_CLAP_PROFILE: ClapProfile = {
  model: CLAP_MODEL_ID,
  dtype: 'q8',
  windows: 3,
}

/** Stable key identifying a uniform CLAP index profile. */
export function clapProfileKey(profile: ClapProfile): string {
  return `${profile.model}::${profile.dtype}::${profile.windows}x${CLAP_WINDOW_SEC}s`
}

/** Short human-readable label for a profile (e.g. `fp32 · 3×10s`). */
export function clapProfileLabel(profile: Pick<ClapProfile, 'dtype' | 'windows'>): string {
  return `${profile.dtype} · ${profile.windows}×${CLAP_WINDOW_SEC}s`
}

/** Parse a stored profile key back into its typed parameters. */
export function parseClapProfileKey(key: string): ClapProfile | null {
  const parts = key.split('::')
  if (parts.length !== 3) return null
  const [model, dtype, winRaw] = parts
  if (!model || (dtype !== 'q8' && dtype !== 'fp32')) return null
  const windows: ClapWindowCount | null = winRaw === '1x10s' ? 1 : winRaw === '3x10s' ? 3 : null
  if (!windows) return null
  return { model, dtype, windows }
}

export interface SegmentWindow {
  name: string
  offsetSec: number
  durationSec: number
}

export interface ClapCluster {
  id: number
  paths: string[]
  centroid: Float32Array
  /** Path closest to the cluster centroid. */
  representativePath: string
  /** Mean cosine similarity of members to the centroid. */
  cohesion: number
}

/**
 * Plan up to three fixed listening windows (start / middle / end) for a track.
 * For short tracks, returns a single window covering the full file (up to windowSec).
 */
export function planClapWindows(durationSec: number, windowSec: number = CLAP_WINDOW_SEC): SegmentWindow[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return []
  if (durationSec <= windowSec + 0.05) {
    return [{ name: 'full', offsetSec: 0, durationSec: Math.min(durationSec, windowSec) }]
  }
  const candidates: SegmentWindow[] = [
    { name: 'start', offsetSec: 0, durationSec: windowSec },
    { name: 'middle', offsetSec: Math.max(0, durationSec / 2 - windowSec / 2), durationSec: windowSec },
    { name: 'end', offsetSec: Math.max(0, durationSec - windowSec), durationSec: windowSec },
  ]
  const unique: SegmentWindow[] = []
  for (const win of candidates) {
    // Skip near-overlapping windows on shorter tracks (~15-30s).
    if (unique.some((u) => Math.abs(u.offsetSec - win.offsetSec) < windowSec * 0.35)) continue
    unique.push(win)
  }
  return unique
}

/** L2-normalize a vector into a new Float32Array. Zero vectors remain zero. */
export function l2Normalize(vec: ArrayLike<number>): Float32Array {
  const out = new Float32Array(vec.length)
  let sumSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i] ?? 0
    sumSq += v * v
  }
  if (sumSq < 1e-24) {
    for (let i = 0; i < vec.length; i++) out[i] = vec[i] ?? 0
    return out
  }
  const invNorm = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < vec.length; i++) out[i] = (vec[i] ?? 0) * invNorm
  return out
}

/** Cosine similarity for two L2-normalized vectors of equal length (dot product). */
export function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) {
    sum += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return sum
}

/** Average multiple vectors and L2-normalize the result. Returns null if empty. */
export function meanCentroid(vectors: readonly ArrayLike<number>[]): Float32Array | null {
  if (!vectors.length) return null
  const dim = vectors[0]?.length ?? 0
  if (!dim) return null
  const acc = new Float32Array(dim)
  for (const vec of vectors) {
    for (let i = 0; i < dim; i++) acc[i] = (acc[i] ?? 0) + (vec[i] ?? 0)
  }
  const inv = 1 / vectors.length
  for (let i = 0; i < dim; i++) acc[i] = (acc[i] ?? 0) * inv
  return l2Normalize(acc)
}

/** Small deterministic PRNG (mulberry32) so clustering is reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Cosine k-means over L2-normalized track embeddings.
 * Mirrors `musik/src/musik/index/clusters.py`.
 */
export function clusterEmbeddings(
  entries: readonly { path: string; vector: Float32Array }[],
  requestedK: number,
  maxIter = 40,
  seed = 42,
): ClapCluster[] {
  const n = entries.length
  const first = entries[0]
  if (!first) return []
  const k = Math.max(1, Math.min(Math.floor(requestedK), n))
  const dim = first.vector.length
  const rng = seededRandom(seed)
  const centroids: Float32Array[] = []
  const chosen = new Set<number>()
  const firstIdx = Math.floor(rng() * n)
  chosen.add(firstIdx)
  let latest = (entries[firstIdx] ?? first).vector.slice()
  centroids.push(latest)

  // Each added centroid can only reduce the nearest squared distance.
  const dists = new Float32Array(n).fill(4)
  while (centroids.length < k) {
    let total = 0
    for (const [i, entry] of entries.entries()) {
      if (chosen.has(i)) {
        dists[i] = 0
        continue
      }
      const d = Math.max(0, 1 - dot(entry.vector, latest))
      const weight = Math.fround(Math.min(dists[i] ?? 4, d * d))
      dists[i] = weight
      total += weight
    }
    let pick = -1
    if (total > 0) {
      let roll = rng() * total
      for (let i = 0; i < n; i++) {
        roll -= dists[i] ?? 0
        if (roll <= 0 && !chosen.has(i)) {
          pick = i
          break
        }
      }
    }
    if (pick < 0) {
      for (let i = 0; i < n; i++) {
        if (!chosen.has(i)) {
          pick = i
          break
        }
      }
    }
    if (pick < 0) break
    chosen.add(pick)
    latest = (entries[pick] ?? first).vector.slice()
    centroids.push(latest)
  }

  const labels = new Int32Array(n)
  for (let iter = 0; iter < maxIter; iter++) {
    let changed = false
    for (const [i, { vector: vec }] of entries.entries()) {
      let bestC = 0
      let bestSim = -Infinity
      for (const [c, centroid] of centroids.entries()) {
        const s = dot(vec, centroid)
        if (s > bestSim) {
          bestSim = s
          bestC = c
        }
      }
      if (labels[i] !== bestC) {
        labels[i] = bestC
        changed = true
      }
    }
    if (!changed && iter > 0) break

    const sums = centroids.map(() => new Float32Array(dim))
    const occupied = new Set<number>()
    for (const [i, entry] of entries.entries()) {
      const c = labels[i] ?? 0
      const acc = sums[c]
      if (!acc) continue
      occupied.add(c)
      for (let d = 0; d < dim; d++) acc[d] = (acc[d] ?? 0) + (entry.vector[d] ?? 0)
    }
    for (const [c, sum] of sums.entries()) {
      centroids[c] = occupied.has(c) ? l2Normalize(sum) : (entries[Math.floor(rng() * n)] ?? first).vector.slice()
    }
  }

  // Build final cluster summaries ordered by size (largest first).
  const groups = new Map<number, { path: string; sim: number }[]>()
  for (const [i, entry] of entries.entries()) {
    const c = labels[i] ?? 0
    const center = centroids[c]
    if (!center) continue
    const sim = dot(entry.vector, center)
    let list = groups.get(c)
    if (!list) {
      list = []
      groups.set(c, list)
    }
    list.push({ path: entry.path, sim })
  }

  const result: ClapCluster[] = []
  for (const [c, members] of groups) {
    members.sort((a, b) => b.sim - a.sim)
    const centroid = centroids[c]
    if (!centroid || !members[0]) continue
    const cohesion = members.reduce((sum, m) => sum + m.sim, 0) / members.length
    result.push({
      id: c,
      paths: members.map((m) => m.path),
      centroid,
      representativePath: members[0].path,
      cohesion,
    })
  }
  result.sort((a, b) => b.paths.length - a.paths.length)
  return result.map((cluster, idx) => ({ ...cluster, id: idx }))
}

/**
 * Convert a cosine similarity [-1, 1] into a smooth positive multiplicative
 * weight for My Wave. Emphasizes musically similar tracks while still allowing
 * exploration.
 */
export function clapSimilarityToWeight(sim: number): number {
  // Typical CLAP cosine similarity between music tracks sits around 0.2 - 0.85.
  const clamped = Math.max(-0.2, Math.min(1, sim))
  return Math.max(0.15, Math.exp(3.2 * (clamped - 0.45)))
}
