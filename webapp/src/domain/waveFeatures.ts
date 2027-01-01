/**
 * Local features for My wave: what the track's own title, genre and already
 * known lyric text say about mood, activity and language. Pure and offline:
 * no network, no model, no storage and no I/O; a caller passes lyric text only
 * when it already has synchronous access to it. Artist names never decide
 * mood or language, and no tempo or BPM is inferred.
 */
import type { WaveActivity, WaveLanguage, WaveMood } from './wavePreferences'

export type WaveMoodKey = Exclude<WaveMood, 'any'>
export type WaveActivityKey = Exclude<WaveActivity, 'any'>
export type WaveLanguageValue = Exclude<WaveLanguage, 'any'> | 'unknown'
export type WaveConfidence = 'high' | 'medium' | 'low' | 'unknown'
export type WaveField = 'title' | 'genre'
export type WaveLanguageSource = 'explicit-instrumental' | 'version-mark' | 'lyrics' | 'title' | 'none'

export interface WaveMatch {
  /** Normalized dictionary term that matched. */
  term: string
  field: WaveField
  kind: 'direct' | 'association'
}

export interface WaveSignal {
  /** Independent strength from 0 (no evidence) to 1 (explicit direct tag). */
  strength: number
  confidence: WaveConfidence
  matches: WaveMatch[]
}

export interface WaveLanguageFeature {
  value: WaveLanguageValue
  confidence: WaveConfidence
  source: WaveLanguageSource
}

export interface WaveCues {
  dance: WaveSignal
  ambient: WaveSignal
  lullaby: WaveSignal
  focus: WaveSignal
  lofi: WaveSignal
  /** Explicit instrumental data or a version mark. */
  instrumental: boolean
}

export interface WaveFeatures {
  moods: Record<WaveMoodKey, WaveSignal>
  activities: Record<WaveActivityKey, WaveSignal>
  language: WaveLanguageFeature
  cues: WaveCues
}

export interface WaveLyricsFacts {
  /** Plain lyric text already in memory. */
  text?: string | null
  /** Parsed lines already in memory; only their text is read. */
  lines?: readonly (string | { text?: string | null })[] | null
  /** The source explicitly marks the track as instrumental. */
  instrumental?: boolean | null
}

export type WaveLyricsInput = string | WaveLyricsFacts | null | undefined

export interface WaveFeatureInput {
  title?: string | null
  genre?: string | null
  /** Accepted for callers with a track object; it never sets mood or language. */
  artist?: string | null
  /** Explicit instrumental mark from tags or another known source. */
  instrumental?: boolean | null
  /** Already available lyric text or facts; never fetched here. */
  lyrics?: WaveLyricsInput
}

/** Direct mood words versus genre associations; direct always outweighs an association. */
export const MOOD_TERMS: Readonly<
  Record<WaveMoodKey, { readonly direct: readonly string[]; readonly associations: readonly string[] }>
> = {
  energetic: {
    direct: ['energetic', 'энергичный', 'энергичная', 'энергичное', 'энергичные', 'энергия', 'бодрый', 'бодрая'],
    associations: ['dnb', 'drum and bass', 'drum n bass', 'drum bass', 'techno', 'техно'],
  },
  happy: {
    direct: ['happy', 'upbeat', 'весёлый', 'весёлая', 'весёлое', 'весёлые', 'радостный', 'радостная'],
    associations: ['disco', 'диско'],
  },
  calm: {
    direct: ['calm', 'спокойный', 'спокойная', 'спокойное', 'спокойные', 'спокойствие', 'спокойно'],
    associations: ['ambient', 'chillout', 'chill out', 'эмбиент', 'эмбиэнт', 'чилаут', 'чилл аут'],
  },
  sad: {
    direct: [
      'sad',
      'unhappy',
      'melancholy',
      'melancholic',
      'грустный',
      'грустная',
      'грустное',
      'грустные',
      'грустно',
      'грусть',
      'меланхолия',
      'меланхоличный',
    ],
    associations: [],
  },
}

/** Activity cues outside the mood words themselves. */
export const ACTIVITY_TERMS: Readonly<Record<'dance' | 'ambient' | 'lullaby' | 'focus' | 'lofi', readonly string[]>> = {
  dance: [
    'dance',
    'dance pop',
    'dancefloor',
    'танцевальный',
    'танцевальная',
    'танцевальное',
    'танцевальные',
    'танец',
    'танцы',
  ],
  ambient: ['ambient', 'эмбиент', 'эмбиэнт'],
  lullaby: ['lullaby', 'колыбельная', 'колыбельный', 'колыбельные'],
  focus: ['focus', 'focused', 'study', 'фокус', 'концентрация', 'сосредоточенность'],
  lofi: ['lo fi', 'lofi', 'лоу фай', 'лоуфай', 'ло фи'],
}

/** Explicit marks of an instrumental version in a title, genre or flag. */
export const INSTRUMENTAL_MARKS: readonly string[] = [
  'instrumental',
  'instrumental version',
  'без слов',
  'без вокала',
  'инструментал',
  'инструментальная',
  'инструментальный',
  'инструментальное',
  'инструментальные',
  'минусовка',
]

const TECHNICAL_WORDS = new Set([
  'official',
  'music',
  'video',
  'audio',
  'lyrics',
  'lyric',
  'visualizer',
  'visualiser',
  'remaster',
  'remastered',
  'remastering',
  'hq',
  'hd',
  '4k',
  '8k',
  '1080p',
  '720p',
  '480p',
  '360p',
  'mv',
  'm',
  'v',
  'explicit',
  'clean',
  'deluxe',
  'bonus',
  'track',
  'mono',
  'stereo',
  'clip',
  'bpm',
  'premiere',
  'preview',
  'teaser',
  'snippet',
  'официальный',
  'официальная',
  'официальное',
  'видео',
  'аудио',
  'клип',
  'ремастер',
  'ремастеринг',
])

const ANNOTATION_WORDS: readonly string[] = [
  'version',
  'mix',
  'edit',
  'remix',
  'acoustic',
  'live',
  'cover',
  'demo',
  'reprise',
  'extended',
  'short',
  'radio',
  'original',
  'версия',
  'микс',
  'ремикс',
  'акустика',
  'лайв',
  'кавер',
]

const CONFIDENCE = { direct: 'high', association: 'medium' } as const
const ASSOCIATION_WEIGHT = 0.45
const ASSOCIATION_MAX = 0.8
const SCRIPT_SHARE = 0.85
const MIN_LYRICS_LETTERS = 20
const MIN_TITLE_LETTERS = 2

interface CompiledTerm {
  term: string
  tokens: string[]
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function tokenize(text: string): string[] {
  const normalized = normalizeForMatch(text)
  return normalized ? normalized.split(' ') : []
}

function compileTerms(terms: readonly string[]): CompiledTerm[] {
  return terms.flatMap((term) => {
    const tokens = tokenize(term)
    return tokens.length ? [{ term: tokens.join(' '), tokens }] : []
  })
}

function containsPhrase(tokens: readonly string[], phrase: readonly string[]): boolean {
  if (!phrase.length || phrase.length > tokens.length) return false
  for (let start = 0; start <= tokens.length - phrase.length; start++) {
    let matched = true
    for (let offset = 0; offset < phrase.length; offset++) {
      if (tokens[start + offset] !== phrase[offset]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

const COMPILED_MOODS = Object.fromEntries(
  (Object.entries(MOOD_TERMS) as [WaveMoodKey, (typeof MOOD_TERMS)[WaveMoodKey]][]).map(([mood, terms]) => [
    mood,
    { direct: compileTerms(terms.direct), associations: compileTerms(terms.associations) },
  ]),
) as Record<WaveMoodKey, { direct: CompiledTerm[]; associations: CompiledTerm[] }>

const COMPILED_ACTIVITIES = Object.fromEntries(
  (Object.entries(ACTIVITY_TERMS) as [keyof typeof ACTIVITY_TERMS, readonly string[]][]).map(([cue, terms]) => [
    cue,
    compileTerms(terms),
  ]),
) as Record<keyof typeof ACTIVITY_TERMS, CompiledTerm[]>

const COMPILED_INSTRUMENTAL = compileTerms(INSTRUMENTAL_MARKS)

const ANNOTATION_PHRASES: readonly CompiledTerm[] = [
  ...ANNOTATION_WORDS.flatMap((word) => compileTerms([word])),
  ...COMPILED_INSTRUMENTAL,
  ...Object.values(COMPILED_MOODS).flatMap((terms) => [...terms.direct, ...terms.associations]),
  ...Object.values(COMPILED_ACTIVITIES).flat(),
]

const BRACKET_PATTERN = String.raw`\([^)]*\)|\[[^\]]*\]|\{[^}]*\}`
const BRACKET_GROUP = new RegExp(BRACKET_PATTERN, 'g')
const BRACKET_SPLIT = new RegExp(`(${BRACKET_PATTERN})`, 'g')
const FEATURE_CREDIT = /(?:^|\s)(?:feat\.?|ft\.?|featuring|prod\.?|produced\s+by)(?=\s|$)/i
const DASH = /\s+[-–—]\s+/
const DASH_SPLIT = /(\s+[-–—]\s+)/

function isTechnicalMark(raw: string): boolean {
  const tokens = tokenize(raw)
  if (!tokens.length) return false
  return tokens.every((token) => TECHNICAL_WORDS.has(token) || /^\d+$/.test(token))
}

/** Drops a feature/production credit and the artist name it introduces, keeping following marks. */
function stripCredit(part: string): string {
  const match = FEATURE_CREDIT.exec(part)
  if (!match) return part
  return part.slice(0, match.index).trimEnd()
}

/** Removes credits from plain title text without crossing brackets or dash segments. */
function stripPlainCredits(text: string): string {
  return text
    .split(BRACKET_SPLIT)
    .map((chunk, index) => {
      if (index % 2 === 1) return chunk
      return chunk
        .split(DASH_SPLIT)
        .map((piece, pieceIndex) => (pieceIndex % 2 === 0 ? stripCredit(piece) : piece))
        .join('')
    })
    .join('')
}

function cleanBracketGroup(group: string): string {
  const inner = stripCredit(group.slice(1, -1)).trim()
  if (!inner || isTechnicalMark(inner)) return ' '
  return `${group[0]}${inner}${group[group.length - 1]}`
}

/** Title with technical annotations removed, keeping meaningful brackets and version marks. */
function cleanTitle(title: string | null | undefined): string {
  if (typeof title !== 'string' || !title.trim()) return ''
  let text = title.normalize('NFKC')
  text = text.replace(/\b\d{1,3}\s*bpm\b/gi, ' ')
  text = text.replace(BRACKET_GROUP, cleanBracketGroup)
  text = stripPlainCredits(text)
  const parts = text.split(DASH).map(stripCredit)
  text = parts.filter((part, index) => index === 0 || (part.trim() !== '' && !isTechnicalMark(part))).join(' - ')
  return text.replace(/\s+/g, ' ').trim()
}

function isAnnotation(raw: string): boolean {
  const tokens = tokenize(raw)
  if (!tokens.length) return false
  return ANNOTATION_PHRASES.some((phrase) => containsPhrase(tokens, phrase.tokens))
}

/** Title without brackets/dash segments that are only version, mood or activity annotations. */
function scriptTitle(cleaned: string): string {
  if (!cleaned) return ''
  let text = cleaned.replace(BRACKET_GROUP, (group) => (isAnnotation(group.slice(1, -1)) ? ' ' : group))
  const parts = text.split(DASH)
  if (parts.length > 1) text = parts.filter((part, index) => index === 0 || !isAnnotation(part)).join(' ')
  return text.trim()
}

function readLyrics(lyrics: WaveLyricsInput): { text: string; instrumental: boolean } {
  if (typeof lyrics === 'string') return { text: lyrics, instrumental: false }
  if (!lyrics || typeof lyrics !== 'object') return { text: '', instrumental: false }
  let text = typeof lyrics.text === 'string' ? lyrics.text : ''
  if (!text && Array.isArray(lyrics.lines)) {
    const lines = lyrics.lines as readonly (string | { text?: string | null })[]
    text = lines
      .map((line) => {
        if (typeof line === 'string') return line
        return typeof line.text === 'string' ? line.text : ''
      })
      .filter((line) => line.length > 0)
      .join('\n')
  }
  return { text, instrumental: lyrics.instrumental === true }
}

/** Keeps only the sung words: drops timestamps, word stamps and LRC metadata or structure tags. */
function lyricBody(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g, ' ')
    .replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
}

interface ScriptCounts {
  ru: number
  nonRuCyrillic: number
  latin: number
  other: number
  total: number
}

function countScripts(text: string): ScriptCounts {
  const counts: ScriptCounts = { ru: 0, nonRuCyrillic: 0, latin: 0, other: 0, total: 0 }
  for (const char of text.normalize('NFKC').toLowerCase()) {
    if (!/\p{L}/u.test(char)) continue
    if (/[а-яё]/.test(char)) counts.ru++
    else if (/\p{Script=Cyrillic}/u.test(char)) counts.nonRuCyrillic++
    else if (/\p{Script=Latin}/u.test(char)) counts.latin++
    else counts.other++
    counts.total++
  }
  return counts
}

type ScriptGuess = 'ru' | 'foreign' | null

function classifyScript(counts: ScriptCounts, minLetters: number): ScriptGuess {
  if (counts.total < minLetters) return null
  const ruShare = counts.ru / counts.total
  const foreignShare = (counts.total - counts.ru) / counts.total
  // Cyrillic letters outside the Russian alphabet (Ukrainian і/ї/є, Serbian ј/љ…) mark another language.
  if (counts.nonRuCyrillic > 0 && (counts.ru + counts.nonRuCyrillic) / counts.total >= SCRIPT_SHARE) return 'foreign'
  if (ruShare >= SCRIPT_SHARE) return 'ru'
  if (foreignShare >= SCRIPT_SHARE) return 'foreign'
  return null
}

function matchesIn(
  terms: readonly CompiledTerm[],
  kind: WaveMatch['kind'],
  field: WaveField,
  tokens: readonly string[],
  seen: Set<string>,
): WaveMatch[] {
  const matches: WaveMatch[] = []
  for (const term of terms) {
    if (seen.has(term.term)) continue
    if (!containsPhrase(tokens, term.tokens)) continue
    seen.add(term.term)
    matches.push({ term: term.term, field, kind })
  }
  return matches
}

function moodSignal(mood: WaveMoodKey, titleTokens: readonly string[], genreTokens: readonly string[]): WaveSignal {
  const terms = COMPILED_MOODS[mood]
  const seen = new Set<string>()
  const direct = [
    ...matchesIn(terms.direct, 'direct', 'title', titleTokens, seen),
    ...matchesIn(terms.direct, 'direct', 'genre', genreTokens, seen),
  ]
  const associations = [
    ...matchesIn(terms.associations, 'association', 'title', titleTokens, seen),
    ...matchesIn(terms.associations, 'association', 'genre', genreTokens, seen),
  ]
  const matches = [...direct, ...associations]
  if (direct.length) return { strength: 1, confidence: CONFIDENCE.direct, matches }
  if (associations.length) {
    return {
      strength: Math.min(ASSOCIATION_MAX, ASSOCIATION_WEIGHT * associations.length),
      confidence: CONFIDENCE.association,
      matches,
    }
  }
  return { strength: 0, confidence: 'unknown', matches }
}

function cueSignal(
  terms: readonly CompiledTerm[],
  titleTokens: readonly string[],
  genreTokens: readonly string[],
): WaveSignal {
  const seen = new Set<string>()
  const matches = [
    ...matchesIn(terms, 'direct', 'title', titleTokens, seen),
    ...matchesIn(terms, 'direct', 'genre', genreTokens, seen),
  ]
  return matches.length
    ? { strength: 1, confidence: CONFIDENCE.direct, matches }
    : { strength: 0, confidence: 'unknown', matches: [] }
}

function activitySignal(ingredients: readonly { signal: WaveSignal; weight: number }[], penalty = 0): WaveSignal {
  const positive = ingredients.reduce((sum, item) => sum + item.weight * item.signal.strength, 0)
  const strength = Math.min(1, Math.max(0, positive - penalty))
  if (strength <= 0) return { strength: 0, confidence: 'unknown', matches: [] }
  const confidence: WaveConfidence = strength >= 0.5 ? 'high' : strength >= 0.25 ? 'medium' : 'low'
  const seen = new Set<string>()
  const matches: WaveMatch[] = []
  for (const item of ingredients) {
    if (item.signal.strength <= 0) continue
    for (const match of item.signal.matches) {
      const key = `${match.field}:${match.kind}:${match.term}`
      if (seen.has(key)) continue
      seen.add(key)
      matches.push(match)
    }
  }
  return { strength, confidence, matches }
}

/** Features of one track from its title, genre and optional known lyric data. */
export function extractWaveFeatures(input: WaveFeatureInput): WaveFeatures {
  const cleanedTitle = cleanTitle(input.title)
  const titleTokens = tokenize(cleanedTitle)
  const genreTokens = tokenize(typeof input.genre === 'string' ? input.genre : '')
  const lyrics = readLyrics(input.lyrics)

  const explicitInstrumental = input.instrumental === true || lyrics.instrumental
  const versionInstrumental =
    COMPILED_INSTRUMENTAL.some((term) => containsPhrase(titleTokens, term.tokens)) ||
    COMPILED_INSTRUMENTAL.some((term) => containsPhrase(genreTokens, term.tokens))
  const instrumental = explicitInstrumental || versionInstrumental

  const moods: Record<WaveMoodKey, WaveSignal> = {
    energetic: moodSignal('energetic', titleTokens, genreTokens),
    happy: moodSignal('happy', titleTokens, genreTokens),
    calm: moodSignal('calm', titleTokens, genreTokens),
    sad: moodSignal('sad', titleTokens, genreTokens),
  }

  const cues: WaveCues = {
    dance: cueSignal(COMPILED_ACTIVITIES.dance, titleTokens, genreTokens),
    ambient: cueSignal(COMPILED_ACTIVITIES.ambient, titleTokens, genreTokens),
    lullaby: cueSignal(COMPILED_ACTIVITIES.lullaby, titleTokens, genreTokens),
    focus: cueSignal(COMPILED_ACTIVITIES.focus, titleTokens, genreTokens),
    lofi: cueSignal(COMPILED_ACTIVITIES.lofi, titleTokens, genreTokens),
    instrumental,
  }

  const activities: Record<WaveActivityKey, WaveSignal> = {
    workout: activitySignal([
      { signal: moods.energetic, weight: 0.55 },
      { signal: cues.dance, weight: 0.45 },
    ]),
    sleep: activitySignal(
      [
        { signal: moods.calm, weight: 0.45 },
        { signal: cues.ambient, weight: 0.35 },
        { signal: cues.lullaby, weight: 0.35 },
      ],
      0.45 * moods.energetic.strength,
    ),
    work: activitySignal([
      { signal: cues.focus, weight: 0.45 },
      { signal: cues.lofi, weight: 0.35 },
      { signal: moods.calm, weight: instrumental ? 0.35 : 0 },
    ]),
  }

  let language: WaveLanguageFeature
  if (instrumental) {
    language = {
      value: 'instrumental',
      confidence: 'high',
      source: explicitInstrumental ? 'explicit-instrumental' : 'version-mark',
    }
  } else {
    const lyricGuess = classifyScript(countScripts(lyricBody(lyrics.text)), MIN_LYRICS_LETTERS)
    if (lyricGuess) {
      language = { value: lyricGuess, confidence: 'high', source: 'lyrics' }
    } else {
      const titleGuess = classifyScript(countScripts(scriptTitle(cleanedTitle)), MIN_TITLE_LETTERS)
      language = titleGuess
        ? { value: titleGuess, confidence: 'low', source: 'title' }
        : { value: 'unknown', confidence: 'unknown', source: 'none' }
    }
  }

  return { moods, activities, language, cues }
}
