/**
 * Pure generated-playlist engine inspired by `musik`'s `mixes.json` / `mixes.py`.
 *
 * Builds personalized streaming-service shelves from:
 *  - Listening statistics (plays, totalMs, lastPlayedAt, recency decay)
 *  - Likes / dislikes
 *  - Optional CLAP audio embeddings
 *  - Deterministic daily / weekly seeds so shelves stay stable until refresh
 */
import type { LibraryTrack } from './track'

/** Listening statistics needed for taste scoring, kept domain-local. */
interface MixTrackStat {
  path: string
  artist?: string
  genre?: string
  plays: number
  totalMs: number
  lastPlayedAt: number
}

export type MixKind = 'for_you' | 'daily' | 'weekly' | 'new_releases' | 'weekday' | 'forgotten'
export type MixCoverStyle = 'abstract' | 'collage' | 'combined'

export interface GeneratedMix {
  id: string
  kind: MixKind
  title: string
  aiTitle?: string
  subtitle: string
  paths: string[]
  coverPaths: string[]
  coverStyle: MixCoverStyle
  palette: readonly [string, string, string, string]
  seed: number
  periodKey: string
  generatedAt: number
}

export interface MixBuildContext {
  tracks: readonly LibraryTrack[]
  stats: Readonly<Record<string, MixTrackStat>>
  likes: ReadonlySet<string>
  dislikes: ReadonlySet<string>
  getVector?: (path: string) => Float32Array | null
  lang: 'ru' | 'en'
  now?: Date
  seedOffset?: number
}

const FALLBACK_PALETTE = ['#4f46e5', '#a855f7', '#ec4899', '#38bdf8'] as const
const PALETTES: readonly (readonly [string, string, string, string])[] = [
  FALLBACK_PALETTE,
  ['#ea580c', '#f59e0b', '#e11d48', '#fde047'],
  ['#0d9488', '#14b8a6', '#2563eb', '#6ee7b7'],
  ['#7c3aed', '#c026d3', '#3b82f6', '#f472b6'],
  ['#be123c', '#f43f5e', '#fb923c', '#fda4af'],
  ['#0284c7', '#06b6d4', '#6366f1', '#7dd3fc'],
]

const WEEKDAY_RU = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота']
const WEEKDAY_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Deterministic mulberry32 PRNG. */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function dateKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function weekKey(d = new Date()): string {
  const copy = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  const day = copy.getUTCDay() || 7
  copy.setUTCDate(copy.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(copy.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((copy.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${copy.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

export function playlistCover(name: string) {
  const seed = hashString(name)
  return { seed, palette: PALETTES[seed % PALETTES.length] ?? FALLBACK_PALETTE }
}

function hashString(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function recencyWeight(lastPlayedAt: number, nowMs: number): number {
  if (!lastPlayedAt) return 0
  const ageDays = (nowMs - lastPlayedAt) / 86_400_000
  if (ageDays <= 7) return 3
  if (ageDays <= 28) return 2
  return 1
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) s += (a[i] ?? 0) * (b[i] ?? 0)
  return s
}

function buildTasteVector(
  paths: readonly string[],
  weights: readonly number[],
  getVector?: (path: string) => Float32Array | null,
): Float32Array | null {
  if (!getVector) return null
  let acc: Float32Array | null = null
  let wsum = 0
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]
    const w = weights[i] ?? 1
    if (!p || w <= 0) continue
    const v = getVector(p)
    if (!v) continue
    if (!acc) acc = new Float32Array(v.length)
    for (let j = 0; j < v.length; j++) acc[j] = (acc[j] ?? 0) + (v[j] ?? 0) * w
    wsum += w
  }
  if (!acc || wsum < 1e-6) return null
  let norm = 0
  for (let i = 0; i < acc.length; i++) norm += (acc[i] ?? 0) ** 2
  norm = Math.sqrt(norm)
  if (norm < 1e-6) return null
  for (let i = 0; i < acc.length; i++) acc[i] = (acc[i] ?? 0) / norm
  return acc
}

function pickDiverse(
  scored: { track: LibraryTrack; score: number }[],
  limit: number,
  rng: () => number,
  maxPerArtist = 2,
): LibraryTrack[] {
  const ranked = [...scored].sort((a, b) => b.score - a.score)
  const chosen: LibraryTrack[] = []
  const artistCounts = new Map<string, number>()
  const used = new Set<string>()
  const poolSize = Math.min(ranked.length, Math.max(limit * 4, 48))
  const window = ranked.slice(0, poolSize)

  while (chosen.length < limit && window.length) {
    const topScore = window[0]?.score ?? 0
    const scan = Math.min(window.length, 6)
    const eligible: number[] = []
    for (let k = 0; k < scan; k++) {
      const item = window[k]
      if (!item?.track.path || used.has(item.track.path)) continue
      if (topScore - item.score > 0.35 && eligible.length > 0) break
      const artist = (item.track.artist ?? '').trim().toLowerCase()
      const count = artist ? (artistCounts.get(artist) ?? 0) : 0
      if (!artist || count < maxPerArtist) eligible.push(k)
    }
    const pickedIdx = eligible.length ? (eligible[Math.floor(rng() * eligible.length)] ?? 0) : 0
    const item = window.splice(pickedIdx, 1)[0]
    if (!item?.track.path || used.has(item.track.path)) continue
    used.add(item.track.path)
    const artist = (item.track.artist ?? '').trim().toLowerCase()
    if (artist) artistCounts.set(artist, (artistCounts.get(artist) ?? 0) + 1)
    chosen.push(item.track)
  }
  return chosen
}

function pickCoverStyle(kind: MixKind, seed: number): MixCoverStyle {
  const styles: MixCoverStyle[] = ['combined', 'collage', 'abstract']
  const base = kind === 'for_you' ? 0 : kind === 'daily' ? 2 : kind === 'weekly' ? 1 : seed % 3
  return styles[(base + (seed % 2 === 0 ? 0 : 1)) % styles.length] ?? 'combined'
}

export function mixPeriodKey(kind: MixKind, now = new Date()): string {
  if (kind === 'weekly') return weekKey(now)
  return dateKey(now)
}

function defaultMeta(kind: MixKind, lang: 'ru' | 'en', weekday: number): { title: string; subtitle: string } {
  const wdName = lang === 'ru' ? WEEKDAY_RU[weekday] : WEEKDAY_EN[weekday]
  switch (kind) {
    case 'for_you':
      return lang === 'ru'
        ? { title: 'Для вас', subtitle: 'Персональный микс под ваш вкус' }
        : { title: 'For You', subtitle: 'Personalized mix for your taste' }
    case 'daily':
      return lang === 'ru'
        ? { title: 'На сегодня', subtitle: 'Свежая подборка на каждый день' }
        : { title: 'Daily Mix', subtitle: 'Fresh picks for today' }
    case 'weekly':
      return lang === 'ru'
        ? { title: 'Недельный микс', subtitle: 'Больше открытий и разнообразия' }
        : { title: 'Weekly Mix', subtitle: 'Deeper variety and discovery' }
    case 'new_releases':
      return lang === 'ru'
        ? { title: 'Новинки', subtitle: 'Недавно добавленные в библиотеку' }
        : { title: 'Recently Added', subtitle: 'Fresh additions to your library' }
    case 'weekday':
      return lang === 'ru'
        ? { title: `Микс · ${wdName}`, subtitle: 'Под настроение этого дня недели' }
        : { title: `${wdName} Mix`, subtitle: 'Tuned for this day of the week' }
    case 'forgotten':
      return lang === 'ru'
        ? { title: 'Забытое любимое', subtitle: 'Давно не включали, но часто слушали' }
        : { title: 'Forgotten Favorites', subtitle: 'Tracks you loved and left behind' }
  }
}

export function buildGeneratedMixes(ctx: MixBuildContext): GeneratedMix[] {
  const now = ctx.now ?? new Date()
  const nowMs = now.getTime()
  const weekday = now.getDay()
  const offset = ctx.seedOffset ?? 0
  const pool = ctx.tracks.filter((t) => t.path && !ctx.dislikes.has(t.path))
  if (!pool.length) return []

  // Build taste vector from likes + top played tracks with recency weighting.
  const tastePaths: string[] = []
  const tasteWeights: number[] = []
  const topGenres = new Map<string, number>()
  const topArtists = new Map<string, number>()

  for (const p of ctx.likes) {
    tastePaths.push(p)
    tasteWeights.push(3)
  }
  for (const st of Object.values(ctx.stats)) {
    if (!st.path || ctx.dislikes.has(st.path)) continue
    const w = Math.max(0.5, st.plays) * recencyWeight(st.lastPlayedAt, nowMs)
    if (w > 0) {
      tastePaths.push(st.path)
      tasteWeights.push(Math.min(6, w))
    }
    const g = (st.genre ?? '').trim().toLowerCase()
    const a = (st.artist ?? '').trim().toLowerCase()
    if (g) topGenres.set(g, (topGenres.get(g) ?? 0) + w)
    if (a) topArtists.set(a, (topArtists.get(a) ?? 0) + w)
  }
  const tasteVec = buildTasteVector(tastePaths, tasteWeights, ctx.getVector)

  const recentHeard = new Set<string>()
  for (const st of Object.values(ctx.stats)) {
    if (st.lastPlayedAt && nowMs - st.lastPlayedAt <= 7 * 86_400_000) recentHeard.add(st.path)
  }

  const kinds: MixKind[] = ['for_you', 'daily', 'weekly', 'new_releases', 'weekday', 'forgotten']
  const globalUsed = new Set<string>()
  const results: GeneratedMix[] = []

  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i]
    if (!kind) continue
    const periodKey = mixPeriodKey(kind, now)
    const seed = hashString(`${kind}:${periodKey}:${offset}`)
    const rng = seededRng(seed)
    const targetSize = kind === 'weekly' ? 32 : kind === 'for_you' ? 28 : 24
    const maxSize = Math.min(targetSize, pool.length)

    let candidates = pool
    if (kind === 'forgotten') {
      const stale = pool.filter((t) => {
        const st = t.path ? ctx.stats[t.path] : undefined
        const ageDays = st?.lastPlayedAt ? (nowMs - st.lastPlayedAt) / 86_400_000 : 0
        return (st && st.plays >= 2 && ageDays >= 14) || (t.path && ctx.likes.has(t.path) && ageDays >= 7)
      })
      if (stale.length < 3) continue
      candidates = stale
    }

    const scored = candidates.map((track) => {
      const p = track.path ?? ''
      const st = ctx.stats[p]
      const g = (track.genre ?? '').trim().toLowerCase()
      const a = (track.artist ?? '').trim().toLowerCase()
      let score = rng() * (kind === 'weekly' ? 0.55 : kind === 'daily' ? 0.4 : 0.3)

      if (tasteVec && ctx.getVector) {
        const v = ctx.getVector(p)
        if (v) score += dot(v, tasteVec) * (kind === 'for_you' ? 1.4 : kind === 'weekly' ? 0.7 : 1.0)
      }
      if (g) score += Math.min(0.6, (topGenres.get(g) ?? 0) * 0.08)
      if (a) score += Math.min(0.35, (topArtists.get(a) ?? 0) * 0.05)
      if (ctx.likes.has(p)) score += kind === 'forgotten' ? 0.8 : 0.45
      if (st) score += Math.min(0.5, Math.log1p(st.plays) * 0.18)

      if (kind === 'for_you' && recentHeard.has(p)) score -= 0.45
      if (kind === 'new_releases') {
        const ageDays = track.addedAt ? (nowMs - track.addedAt) / 86_400_000 : 365
        score += Math.max(0, 1.5 - ageDays / 14)
      }
      if (kind === 'forgotten' && st) {
        const ageDays = st.lastPlayedAt ? (nowMs - st.lastPlayedAt) / 86_400_000 : 0
        score += Math.min(1.2, ageDays / 45) + Math.min(0.6, st.plays * 0.1)
      }
      if (kind === 'weekday') {
        score += rng() * 0.35
      }
      // Gently separate mixes inside the same shelf.
      if (globalUsed.has(p) && pool.length > maxSize * 2) score -= 0.38

      return { track, score }
    })

    const picked = pickDiverse(scored, maxSize, rng, kind === 'for_you' ? 2 : 3)
    if (!picked.length) continue
    const paths = picked.flatMap((t) => (t.path ? [t.path] : []))
    for (const p of paths) globalUsed.add(p)

    const { title, subtitle } = defaultMeta(kind, ctx.lang, weekday)
    const coverStyle = pickCoverStyle(kind, seed)
    const palette = PALETTES[(i + (seed % PALETTES.length)) % PALETTES.length] ?? FALLBACK_PALETTE
    results.push({
      id: `mix:${kind}`,
      kind,
      title,
      subtitle,
      paths,
      coverPaths: paths.slice(0, 4),
      coverStyle,
      palette,
      seed,
      periodKey,
      generatedAt: nowMs,
    })
  }
  return results
}
