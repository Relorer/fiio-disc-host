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
  [
    'live',
    /(?<![\p{L}\p{N}\p{M}])(?:live|лайв\p{L}*|концертн(?:ая|ое|ой)\s+(?:версия|исполнение|запись))(?![\p{L}\p{N}\p{M}])/iu,
  ],
  ['remix', /(?<![\p{L}\p{N}\p{M}])(?:remix(?:es|ed)?|ремикс\p{L}*)(?![\p{L}\p{N}\p{M}])/iu],
  ['mix', /(?<![\p{L}\p{N}\p{M}])(?:mix(?:es|ed)?|микс\p{L}*)(?![\p{L}\p{N}\p{M}])/iu],
  [
    'cover',
    /(?<![\p{L}\p{N}\p{M}])(?:cover(?:s|ed)?|кавер(?:ы|а|ов|ам|ами|ах|ная|ное|ную|ной)?)(?![\p{L}\p{N}\p{M}])/iu,
  ],
  ['karaoke', /(?<![\p{L}\p{N}\p{M}])(?:karaoke|караоке)(?![\p{L}\p{N}\p{M}])/iu],
  ['slowed', /(?<![\p{L}\p{N}\p{M}])(?:slowed|замедленн\p{L}*)(?![\p{L}\p{N}\p{M}])/iu],
  ['playlist', /(?<![\p{L}\p{N}\p{M}])(?:playlist|плейлист\p{L}*)(?![\p{L}\p{N}\p{M}])/iu],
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

/** Normalize clean text to lowercase words: NFKD, no marks or punctuation. */
function tokenize(raw: TextLike): string[] {
  if (!raw) return []
  return (
    stripMarks(raw)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
}

/** Version markers are read from the raw string before cleaning removes brackets and words. */
function detectVersions(raw: TextLike): Set<CoverVersion> {
  const found = new Set<CoverVersion>()
  if (!raw) return found
  const text = raw
    .normalize('NFC')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
  for (const [version, pattern] of VERSION_PATTERNS) {
    if (pattern.test(text)) found.add(version)
  }
  return found
}

const WORD_CHAR = '[\\p{L}\\p{N}\\p{M}]'
const WORD_START = `(?<!${WORD_CHAR})`
const WORD_END = `(?!${WORD_CHAR})`

const OFFICIAL_SRC = [
  `official(?:\\s+(?:music|lyric|lyrics|visuali[sz]er|hd|4k))*\\s+(?:video|audio|clip|lyrics?|visuali[sz]er)(?:\\s+(?:hd|4k|1080p|720p))?`,
  `официальн\\p{L}*\\s+(?:музыкальн\\p{L}*\\s+)?(?:видеоклип|клип|видео|аудио|трек|лирик[-\\s]?видео)(?:\\s+(?:hd|4k))?`,
].join('|')
const PREMIERE_SRC = `(?:(?:19|20)\\d{2}\\s+)?(?:премьера|premiere)(?:\\s+(?:клипа|видео|видеоклипа|клип|песни))?(?:\\s+(?:19|20)\\d{2})?`
const LYRICS_SRC = `lyrics?\\s+video|lyrics?`
const REMASTER_SRC = `(?:(?:19|20)\\d{2}\\s+)?(?:(?:digitally|digital)\\s+)?remaster(?:ed)?(?:\\s+(?:version|edition))?(?:\\s+(?:19|20)\\d{2})?(?:\\s+(?:hd|4k))?`
const RU_REMASTER_SRC = `(?:(?:19|20)\\d{2}\\s+)?ремастер\\p{L}*(?:\\s+(?:версия|version))?(?:\\s+(?:19|20)\\d{2})?`
const RADIO_EDIT_SRC = `radio\\s+edit`
const ALBUM_VERSION_SRC = `album\\s+version`
const SERVICE_PHRASE_SRC = [
  OFFICIAL_SRC,
  PREMIERE_SRC,
  LYRICS_SRC,
  REMASTER_SRC,
  RU_REMASTER_SRC,
  RADIO_EDIT_SRC,
  ALBUM_VERSION_SRC,
]
  .map((source) => `(?:${source})`)
  .join('|')
const SERVICE_FULL_SRC = `${WORD_START}(?:${SERVICE_PHRASE_SRC})${WORD_END}`
const SERVICE_CONTENT_RE = new RegExp(`^(?:${SERVICE_PHRASE_SRC})$`, 'iu')
const SERVICE_LEAD_RE = new RegExp(`^[\\s,.;:!?]*${SERVICE_FULL_SRC}`, 'iu')
const SERVICE_TRAIL_RE = new RegExp(`${SERVICE_FULL_SRC}[\\s,.;:!?]*$`, 'iu')
const SEPARATOR_RE = /\s+(?:[-–—|/])\s+/u
const COMPOSITE_SPLIT_RE = /\s*(?:[,/|&+]|\s[-–—]\s)\s*/u
const FEAT_RE =
  /(?<![\p{L}\p{N}])(?:feat\.?|ft\.?|featuring|при\s+участии|с\s+участием)\s+([^()[\]{}|]+?)(?=\s*(?:[)\]}]|\(|\[|\{|$|\s[-–—]\s))/giu
const GUEST_SPLIT_RE = /\s*(?:&|,|\+|\band\b)\s*/iu
const STANDALONE_TITLE_WORDS = new Set(['премьера', 'premiere', 'видео', 'video', 'lyrics', 'lyric'])

interface ParsedCredit {
  text: string
  tokens: string[]
  guests: string[][]
}

interface ParsedTitleCredit extends ParsedCredit {
  artistText: string
  artistTokens: string[]
}

interface ParsedTrack {
  artistText: string
  artistTokens: string[]
  titleText: string
  titleTokens: string[]
  guests: string[][]
  versions: Set<CoverVersion>
}

interface TitleContext {
  artistTokens: readonly string[]
  titleTokens: readonly string[]
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function trimEdgePunctuation(text: string): string {
  return text.replace(/^[\s,;:|/\\–—-]+/u, '').replace(/[\s,;:|/\\–—-]+$/u, '')
}

function normalizeServiceText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/ё/g, 'е')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function isServiceOnly(text: string): boolean {
  const normalized = normalizeServiceText(text)
  if (!normalized) return false
  return SERVICE_CONTENT_RE.test(normalized)
}

function isStandaloneTitleWord(text: string): boolean {
  return STANDALONE_TITLE_WORDS.has(normalizeServiceText(text))
}

function tokensEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((token, index) => token === right[index])
}

function splitSegments(text: string): string[] {
  return text
    .split(SEPARATOR_RE)
    .map((part) => part.trim())
    .filter(Boolean)
}

function splitCompositeParts(text: string): string[] {
  return text
    .split(COMPOSITE_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean)
}

function splitGuests(raw: string): string[][] {
  const guests: string[][] = []
  for (const part of raw.split(GUEST_SPLIT_RE)) {
    const tokens = tokenize(part)
    if (tokens.length) guests.push(tokens)
  }
  return guests
}

/** Extract feat./ft. credits from a raw tag and remove them from the main text. */
function extractFeat(raw: TextLike): { text: string; guests: string[][] } {
  if (!raw) return { text: '', guests: [] }
  let text = raw.normalize('NFC').trim()
  const guests: string[][] = []
  for (let guard = 0; guard < 8; guard++) {
    FEAT_RE.lastIndex = 0
    const match = FEAT_RE.exec(text)
    if (!match) break
    const guestRaw = match[1] ?? ''
    guests.push(...splitGuests(guestRaw))
    text = collapseSpaces(text.slice(0, match.index) + ' ' + text.slice(match.index + match[0].length))
  }
  return { text, guests }
}

/** Remove recognized service blocks before punctuation is discarded. */
function cleanBracketBlocks(text: string): string {
  let result = text
  for (let guard = 0; guard < 8; guard++) {
    const next = result.replace(/\(([^()]*)\)|\[([^[\]]*)\]|\{([^{}]*)\}/g, (match, paren, square, curly) => {
      const content = String(paren ?? square ?? curly ?? '').trim()
      if (!content) return ' '
      if (isServiceOnly(content)) return ' '
      const parts = splitCompositeParts(content)
      const kept = parts.filter((part) => !isServiceOnly(part))
      if (!parts.length) return match
      if (!kept.length) return ' '
      if (kept.length !== parts.length) {
        const open = match[0] ?? '('
        const close = match[match.length - 1] ?? ')'
        return `${open}${kept.join(' ')}${close}`
      }
      return match
    })
    if (next === result) break
    result = next
  }
  return trimEdgePunctuation(collapseSpaces(result))
}

/** Remove service phrases at the clearly recognized start or end of a segment. */
function cleanEdgeServices(input: string): string {
  let text = collapseSpaces(trimEdgePunctuation(input))
  for (let guard = 0; guard < 8; guard++) {
    const before = text
    const lead = SERVICE_LEAD_RE.exec(text)
    if (lead && tokenize(text.slice(lead[0].length)).length) {
      text = trimEdgePunctuation(collapseSpaces(text.slice(lead[0].length)))
    }
    const trail = SERVICE_TRAIL_RE.exec(text)
    if (trail && tokenize(text.slice(0, trail.index)).length) {
      text = trimEdgePunctuation(collapseSpaces(text.slice(0, trail.index)))
    }
    text = trimEdgePunctuation(text)
    if (text === before) break
  }
  return text
}

function stripTopicSuffix(text: string): string {
  let result = text
  for (let guard = 0; guard < 4; guard++) {
    const next = result.replace(/\s*[-–—|]\s*topic\s*$/iu, '').trim()
    if (next === result) break
    result = next
  }
  return result
}

function parsePerson(raw: TextLike, stripTopic: boolean): ParsedCredit {
  if (!raw) return { text: '', tokens: [], guests: [] }
  const extracted = extractFeat(raw)
  let text = cleanBracketBlocks(extracted.text)
  if (stripTopic) text = stripTopicSuffix(text)
  if (!text) return { text: '', tokens: [], guests: extracted.guests }
  const segments = splitSegments(text)
  if (segments.length <= 1) {
    text = cleanEdgeServices(text)
  } else {
    const kept = segments.filter((segment) => !isServiceOnly(segment)).map(cleanEdgeServices)
    const nonEmpty = kept.filter((segment) => tokenize(segment).length > 0)
    text = nonEmpty.length ? nonEmpty.join(' ') : cleanEdgeServices(text)
  }
  return { text: text.trim(), tokens: tokenize(text), guests: extracted.guests }
}

function parseTrackTitle(raw: TextLike, artistTokens: readonly string[]): ParsedCredit {
  if (!raw) return { text: '', tokens: [], guests: [] }
  const extracted = extractFeat(raw)
  const base = cleanBracketBlocks(extracted.text)
  if (!base) return { text: '', tokens: [], guests: extracted.guests }
  const segments = splitSegments(base)
  const all = segments.length ? segments : [base]
  const kept: string[] = []
  for (let i = 0; i < all.length; i++) {
    const segment = all[i] ?? ''
    if (isServiceOnly(segment)) {
      if (all.length === 1) {
        kept.push(segment)
        continue
      }
      if (all.length === 2 && i === 1 && isStandaloneTitleWord(segment)) {
        const firstTokens = tokenize(cleanEdgeServices(all[0] ?? ''))
        if (artistTokens.length && tokensEqual(firstTokens, artistTokens)) {
          kept.push(segment)
          continue
        }
      }
      continue
    }
    const cleaned = cleanEdgeServices(segment)
    if (tokenize(cleaned).length) kept.push(cleaned)
  }
  let title = kept.join(' - ').trim()
  if (!tokenize(title).length) title = base
  const titleSegments = splitSegments(title)
  if (titleSegments.length >= 2) {
    const firstTokens = tokenize(titleSegments[0])
    if (artistTokens.length && tokensEqual(firstTokens, artistTokens)) {
      title = titleSegments.slice(1).join(' ')
    }
  }
  const tokens = stripArtistPrefix(tokenize(title), artistTokens)
  return { text: title.trim(), tokens, guests: extracted.guests }
}

function parseCandidateTitle(raw: TextLike, context: TitleContext): ParsedTitleCredit {
  const extracted = extractFeat(raw)
  if (!extracted.text) {
    return { text: '', tokens: [], artistText: '', artistTokens: [], guests: extracted.guests }
  }
  const base = cleanBracketBlocks(extracted.text)
  if (!base) {
    return { text: '', tokens: [], artistText: '', artistTokens: [], guests: extracted.guests }
  }
  const segments = splitSegments(base)
  const all = segments.length ? segments : [base]
  const infos = all.map((segment) => {
    const serviceOnly = isServiceOnly(segment)
    if (serviceOnly) {
      return { text: segment, serviceOnly: true, standalone: isStandaloneTitleWord(segment) }
    }
    const cleaned = cleanEdgeServices(segment)
    return {
      text: tokenize(cleaned).length ? cleaned : '',
      serviceOnly: false,
      standalone: false,
    }
  })
  const kept: string[] = []
  for (let i = 0; i < infos.length; i++) {
    const info = infos[i]
    if (!info) continue
    if (!info.serviceOnly) {
      if (info.text) kept.push(info.text)
      continue
    }
    if (infos.length === 1) {
      kept.push(info.text)
      continue
    }
    if (infos.length === 2 && i === 1 && info.standalone) {
      const first = infos[0]
      if (first && !first.serviceOnly && first.text) {
        const firstTokens = tokenize(first.text)
        const matchesArtist = context.artistTokens.length > 0 && tokensEqual(firstTokens, context.artistTokens)
        const matchesTitle = context.titleTokens.length > 0 && tokensEqual(firstTokens, context.titleTokens)
        if (matchesArtist || (!matchesTitle && !context.artistTokens.length)) {
          kept.push(info.text)
        }
      }
      continue
    }
    // Service blocks after a separator or at an edge are not part of the title.
  }
  if (!kept.length) {
    return { text: base, tokens: tokenize(base), artistText: '', artistTokens: [], guests: extracted.guests }
  }
  if (kept.length === 1) {
    const title = kept[0] ?? ''
    return { text: title, tokens: tokenize(title), artistText: '', artistTokens: [], guests: extracted.guests }
  }
  const artistText = kept[0] ?? ''
  const title = kept.slice(1).join(' ')
  return {
    text: title,
    tokens: tokenize(title),
    artistText,
    artistTokens: tokenize(artistText),
    guests: extracted.guests,
  }
}

function parseTrack(track: CoverVideoTrack): ParsedTrack {
  const artist = parsePerson(track.artist, false)
  const title = parseTrackTitle(track.title, artist.tokens)
  return {
    artistText: artist.text,
    artistTokens: artist.tokens,
    titleText: title.text,
    titleTokens: title.tokens,
    guests: [...artist.guests, ...title.guests],
    versions: new Set<CoverVersion>([...detectVersions(track.title), ...detectVersions(track.artist)]),
  }
}

function guestsCompatible(trackGuests: readonly string[][], candidateGuests: readonly string[][]): boolean {
  if (!trackGuests.length || !candidateGuests.length) return true
  const overlaps = (group: readonly string[], other: readonly string[]): boolean =>
    group.some((token) => other.includes(token))
  const trackMatched = trackGuests.every((group) => candidateGuests.some((other) => overlaps(group, other)))
  const candidateMatched = candidateGuests.every((group) => trackGuests.some((other) => overlaps(group, other)))
  return trackMatched && candidateMatched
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

function coverSearchQuery(track: CoverVideoTrack): string {
  const parsed = parseTrack(track)
  return [parsed.artistText, parsed.titleText]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ')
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
  const parsedTrack = parseTrack(track)
  const titleTokens = parsedTrack.titleTokens
  if (!titleTokens.length) return []
  const artistTokens = parsedTrack.artistTokens
  const artistKnown = artistTokens.length > 0
  const duration = trackSeconds(track)
  const queryVersions = parsedTrack.versions
  const titleContext: TitleContext = { artistTokens, titleTokens }

  const seen = new Set<string>()
  const passed: { candidate: RankedCoverVideo<T>; order: number }[] = []
  for (const [order, item] of items.slice(0, COVER_SEARCH_LIMIT).entries()) {
    if (!item || item.type !== 'video' || item.liveNow) continue
    const id = (item.id ?? '').trim()
    const title = (item.title ?? '').trim()
    if (!id || !title) continue
    if (seen.has(id)) continue
    seen.add(id)

    const parsedTitle = parseCandidateTitle(title, titleContext)
    const parsedAuthor = parsePerson(item.author, true)
    const candidateGuests = [...parsedTitle.guests, ...parsedAuthor.guests]
    if (!guestsCompatible(parsedTrack.guests, candidateGuests)) continue

    const titleScore = tokenF1(titleTokens, parsedTitle.tokens)
    if (titleScore < 0.7) continue
    if (!artistKnown && titleScore < 0.9) continue

    const artistScore = artistKnown
      ? Math.max(tokenF1(artistTokens, parsedAuthor.tokens), tokenF1(artistTokens, parsedTitle.artistTokens))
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
  const query = coverSearchQuery(track)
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

export type YouTubeCoverMissReason = 'no-mirrors' | 'search-failed' | 'no-results' | 'no-match' | 'thumbnails-failed'

export type YouTubeCoverResult =
  | { status: 'found'; match: YouTubeCoverMatch }
  | { status: 'not-found'; reason: YouTubeCoverMissReason }
  | { status: 'cancelled' }

function abortedError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason ? reason : 'Aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Find the best cover video for a track and download its thumbnail, keeping
 * why no cover was returned. At most two passing videos are tried. Missing
 * mirrors, an all-mirror search failure, a valid empty result, no matching
 * candidate, failed thumbnails and cancellation are reported separately.
 */
export async function findYouTubeCoverResult(
  mirrors: readonly string[],
  track: CoverVideoTrack,
  signal?: AbortSignal,
): Promise<YouTubeCoverResult> {
  if (signal?.aborted) return { status: 'cancelled' }
  const usableMirrors = mirrors.map(normalizeMirrorUrl).filter(Boolean)
  if (!usableMirrors.length) return { status: 'not-found', reason: 'no-mirrors' }

  let items: InvidiousSearchItem[]
  try {
    const search = await searchInvidious(usableMirrors, coverSearchQuery(track), 'video', signal)
    items = search.items
  } catch {
    if (signal?.aborted) return { status: 'cancelled' }
    return { status: 'not-found', reason: 'search-failed' }
  }
  if (signal?.aborted) return { status: 'cancelled' }
  if (!items.length) return { status: 'not-found', reason: 'no-results' }

  const ranked = rankCoverVideos(items, track)
  if (!ranked.length) return { status: 'not-found', reason: 'no-match' }

  for (const candidate of ranked.slice(0, COVER_VIDEO_ATTEMPTS)) {
    if (signal?.aborted) return { status: 'cancelled' }
    let blob: Blob | null = null
    try {
      blob = await downloadCoverThumbnail(usableMirrors, candidate.item, signal)
    } catch {
      if (signal?.aborted) return { status: 'cancelled' }
    }
    if (signal?.aborted) return { status: 'cancelled' }
    if (blob) {
      return {
        status: 'found',
        match: { item: candidate.item, id: candidate.id, score: candidate.score, blob },
      }
    }
  }
  if (signal?.aborted) return { status: 'cancelled' }
  return { status: 'not-found', reason: 'thumbnails-failed' }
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
  const result = await findYouTubeCoverResult(mirrors, track, signal)
  if (result.status === 'found') return result.match
  if (result.status === 'cancelled') throw abortedError(signal)
  return null
}
