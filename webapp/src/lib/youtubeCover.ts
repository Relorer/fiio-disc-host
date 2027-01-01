/**
 * YouTube thumbnail fallback for tracks with no cover: rank Invidious search
 * results against the track's tags and download the best matching thumbnail.
 *
 * No audio is fetched and no /videos details request is made: the search
 * result already carries the title, author, duration and thumbnail URLs.
 */
import { normalizeMirrorUrl } from '../stores/hostState'
import { fetchCoverImage, searchInvidious, type InvidiousSearchItem } from './invidious'

/** Only the first page of search results is considered. */
export const COVER_SEARCH_LIMIT = 20
/** At most this many passing videos have their thumbnails tried. */
export const COVER_VIDEO_ATTEMPTS = 2
/** A ranked candidate needs at least this many points out of 100. */
export const COVER_MIN_SCORE = 75
/** Penalty for a version the track's own query did not ask for. */
const FOREIGN_VERSION_PENALTY = 35

const WEIGHT_TITLE = 55
const WEIGHT_ARTIST = 30
const WEIGHT_DURATION = 15

type CoverVersion = 'live' | 'remix' | 'mix' | 'cover' | 'karaoke' | 'slowed' | 'playlist'

const VERSION_PATTERNS: readonly (readonly [CoverVersion, RegExp])[] = [
  ['live', /\blive\b/],
  ['remix', /\bremix(?:es|ed)?\b/],
  ['mix', /\bmix(?:es|ed)?\b/],
  ['cover', /\bcover(?:s|ed)?\b/],
  ['karaoke', /\bkaraoke\b/],
  ['slowed', /\bslowed\b/],
  ['playlist', /\bplaylist\b/],
]

/** The fields of a search result this module reads; missing values are allowed. */
export interface CoverVideoCandidate {
  type?: string
  id?: string
  title?: string
  author?: string
  lengthSeconds?: number
  thumbnailUrl?: string
  liveNow?: boolean
  youtubeUrl?: string
}

/** The tag facts of the track whose cover is sought. */
export interface CoverVideoTrack {
  artist?: string | null
  title?: string | null
  /** Duration in seconds, as Invidious reports it. */
  lengthSeconds?: number | null
  /** Duration in milliseconds, as the card library reports it. */
  durationMs?: number | null
}

export interface RankedCoverVideo<T extends CoverVideoCandidate = InvidiousSearchItem> {
  item: T
  id: string
  title: string
  /** 0..100 after weights and penalties. */
  score: number
  titleScore: number
  artistScore: number | null
  durationScore: number | null
  deltaSeconds: number | null
}

export interface YouTubeCoverMatch {
  item: InvidiousSearchItem
  id: string
  score: number
  blob: Blob
}

type TextLike = string | null | undefined

const stripMarks = (text: string): string => text.normalize('NFKD').replace(/\p{M}+/gu, '')

/** Normalize text to lowercase words: NFKD, no marks, punctuation or service words. */
function tokenize(raw: TextLike): string[] {
  if (!raw) return []
  const cleaned = stripMarks(raw)
    .toLowerCase()
    .replace(/\bofficial\s+(?:(?:music|lyric|visuali[sz]er)\s+)?(?:video|audio)\b/g, ' ')
    .replace(/\btopic\b/g, ' ')
  return cleaned.match(/[\p{L}\p{N}]+/gu) ?? []
}

/** Version markers are read from the raw title before cleaning removes brackets and words. */
function detectVersions(raw: TextLike): Set<CoverVersion> {
  const found = new Set<CoverVersion>()
  if (!raw) return found
  const text = stripMarks(raw).toLowerCase()
  for (const [version, pattern] of VERSION_PATTERNS) {
    if (pattern.test(text)) found.add(version)
  }
  return found
}

/** The artist named before the first separator in a YouTube title ("Artist - Song"). */
function titleArtistPart(title: string): string {
  const match = /^(.+?)\s+[-–—|]\s+.+/u.exec(title.trim())
  return match?.[1]?.trim() ?? ''
}

function tokenF1(left: readonly string[], right: readonly string[]): number {
  const a = new Set(left)
  const b = new Set(right)
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared++
  return (2 * shared) / (a.size + b.size)
}

/** Drop the artist prefix from title tokens when the title starts with the artist's name. */
function stripArtistPrefix(titleTokens: readonly string[], artistTokens: readonly string[]): string[] {
  if (!artistTokens.length || titleTokens.length < artistTokens.length) return [...titleTokens]
  for (let i = 0; i < artistTokens.length; i++) {
    if (titleTokens[i] !== artistTokens[i]) return [...titleTokens]
  }
  return titleTokens.slice(artistTokens.length)
}

function knownSeconds(seconds: number | null | undefined): number | null {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

function trackSeconds(track: CoverVideoTrack): number | null {
  const direct = knownSeconds(track.lengthSeconds)
  if (direct !== null) return direct
  const ms = knownSeconds(track.durationMs)
  return ms === null ? null : ms / 1000
}

function hasForeignVersion(candidateTitle: string, queryVersions: ReadonlySet<CoverVersion>): boolean {
  for (const version of detectVersions(candidateTitle)) {
    if (!queryVersions.has(version)) return true
  }
  return false
}

/**
 * Rank the first 20 search results for a track. Candidates that are not
 * playable videos, are live now, lack an id or title, or repeat an earlier id
 * are dropped. Each remaining candidate is scored by title, artist and
 * duration (weights 55/30/15, renormalized when track data or the video's
 * duration is unknown); a foreign version word costs 35 points. Candidates
 * failing the title/artist gates, a duration window of max(30 s, 20%), or the
 * 75-point threshold are omitted. Ties prefer the smaller known duration
 * difference, then the API order.
 */
export function rankCoverVideos<T extends CoverVideoCandidate>(
  items: readonly (T | null | undefined)[],
  track: CoverVideoTrack,
): RankedCoverVideo<T>[] {
  const titleTokens = stripArtistPrefix(tokenize(track.title), tokenize(track.artist))
  if (!titleTokens.length) return []
  const artistTokens = tokenize(track.artist)
  const artistKnown = artistTokens.length > 0
  const duration = trackSeconds(track)
  const queryVersions = new Set<CoverVersion>([...detectVersions(track.title), ...detectVersions(track.artist)])

  const seen = new Set<string>()
  const passed: { candidate: RankedCoverVideo<T>; order: number }[] = []
  for (const [order, item] of items.slice(0, COVER_SEARCH_LIMIT).entries()) {
    if (!item || item.type !== 'video' || item.liveNow) continue
    const id = (item.id ?? '').trim()
    const title = (item.title ?? '').trim()
    if (!id || !title) continue
    if (seen.has(id)) continue
    seen.add(id)

    const titleScore = tokenF1(titleTokens, stripArtistPrefix(tokenize(title), artistTokens))
    if (titleScore < 0.7) continue
    if (!artistKnown && titleScore < 0.9) continue

    const artistScore = artistKnown
      ? Math.max(tokenF1(artistTokens, tokenize(item.author)), tokenF1(artistTokens, tokenize(titleArtistPart(title))))
      : null
    if (artistScore !== null && artistScore < 0.5) continue

    const videoDuration = knownSeconds(item.lengthSeconds)
    let deltaSeconds: number | null = null
    let durationScore: number | null = null
    if (duration !== null && videoDuration !== null) {
      deltaSeconds = Math.abs(videoDuration - duration)
      if (deltaSeconds > Math.max(30, 0.2 * duration)) continue
      durationScore = Math.max(0, 1 - deltaSeconds / Math.max(15, 0.1 * duration))
    }

    const parts: { weight: number; value: number }[] = [{ weight: WEIGHT_TITLE, value: titleScore }]
    if (artistScore !== null) parts.push({ weight: WEIGHT_ARTIST, value: artistScore })
    if (durationScore !== null) parts.push({ weight: WEIGHT_DURATION, value: durationScore })
    const weight = parts.reduce((sum, part) => sum + part.weight, 0)
    const base = parts.reduce((sum, part) => sum + part.weight * part.value, 0) / weight
    let score = base * 100
    if (hasForeignVersion(title, queryVersions)) score -= FOREIGN_VERSION_PENALTY
    score = Math.max(0, score)
    if (score < COVER_MIN_SCORE) continue

    passed.push({
      candidate: {
        item,
        id,
        title,
        score,
        titleScore,
        artistScore,
        durationScore,
        deltaSeconds,
      },
      order,
    })
  }

  return passed
    .sort((a, b) => {
      if (b.candidate.score !== a.candidate.score) return b.candidate.score - a.candidate.score
      const deltaA = a.candidate.deltaSeconds ?? Number.POSITIVE_INFINITY
      const deltaB = b.candidate.deltaSeconds ?? Number.POSITIVE_INFINITY
      if (deltaA !== deltaB) return deltaA - deltaB
      return a.order - b.order
    })
    .map(({ candidate }) => candidate)
}

/** Search Invidious for the track and return its passing cover videos in rank order. */
export async function searchCoverVideos(
  mirrors: readonly string[],
  track: CoverVideoTrack,
  signal?: AbortSignal,
): Promise<RankedCoverVideo[]> {
  const query = [track.artist, track.title]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(' ')
  if (!query) return []
  const { items } = await searchInvidious(mirrors, query, 'video', signal)
  return rankCoverVideos(items, track)
}

/**
 * Thumbnail URLs for one video, in attempt order: the search result's own
 * thumbnail, then hqdefault through each configured mirror, then i.ytimg.com.
 * Relative thumbnails are resolved against the mirrors; duplicates are removed.
 */
export function coverThumbnailUrls(
  item: Pick<CoverVideoCandidate, 'id' | 'thumbnailUrl'>,
  mirrors: readonly string[],
): string[] {
  const id = (item.id ?? '').trim()
  if (!id) return []
  const cleanMirrors = mirrors.map(normalizeMirrorUrl).filter(Boolean)
  const urls: string[] = []
  const add = (url: string): void => {
    if (url && !urls.includes(url)) urls.push(url)
  }

  const raw = (item.thumbnailUrl ?? '').trim()
  if (/^https?:\/\//i.test(raw)) {
    add(raw)
  } else if (raw.startsWith('//')) {
    add(`https:${raw}`)
  } else if (raw) {
    for (const mirror of cleanMirrors) add(raw.startsWith('/') ? `${mirror}${raw}` : `${mirror}/${raw}`)
  }
  const encodedId = encodeURIComponent(id)
  for (const mirror of cleanMirrors) add(`${mirror}/vi/${encodedId}/hqdefault.jpg`)
  add(`https://i.ytimg.com/vi/${encodedId}/hqdefault.jpg`)
  return urls
}

/** Download one video's thumbnail from the first working source, validated as JPEG/PNG. */
export async function downloadCoverThumbnail(
  mirrors: readonly string[],
  item: Pick<CoverVideoCandidate, 'id' | 'thumbnailUrl'>,
  signal?: AbortSignal,
): Promise<Blob | null> {
  return fetchCoverImage(coverThumbnailUrls(item, mirrors), signal)
}

/**
 * Find the best cover video for a track and download its thumbnail. At most
 * two passing videos are tried; a search failure or failed downloads yield
 * null (a miss), while cancellation is rethrown.
 */
export async function findYouTubeCover(
  mirrors: readonly string[],
  track: CoverVideoTrack,
  signal?: AbortSignal,
): Promise<YouTubeCoverMatch | null> {
  let ranked: RankedCoverVideo[]
  try {
    ranked = await searchCoverVideos(mirrors, track, signal)
  } catch {
    if (signal?.aborted) signal.throwIfAborted()
    return null
  }
  for (const candidate of ranked.slice(0, COVER_VIDEO_ATTEMPTS)) {
    signal?.throwIfAborted()
    const blob = await downloadCoverThumbnail(mirrors, candidate.item, signal)
    if (blob) return { item: candidate.item, id: candidate.id, score: candidate.score, blob }
  }
  return null
}
