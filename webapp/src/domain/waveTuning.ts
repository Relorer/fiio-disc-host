/**
 * Weights for My wave: what a listener's profile, a track's own features and
 * the play/like history say about one candidate. Pure and offline: no Vue, no
 * storage, no random rolls. The result is an extra multiplier on top of the
 * player's usual weight (a liked track keeps its standard ×1.6 bonus outside).
 */
import { foldName } from './fold'
import type { WaveActivityKey, WaveFeatures, WaveLanguageFeature, WaveMoodKey, WaveSignal } from './waveFeatures'
import type { WaveLanguage, WavePreferences } from './wavePreferences'

/** Bounds of the extra multiplier; a candidate is never zeroed out. */
export const WAVE_TUNING_MIN = 0.1
export const WAVE_TUNING_MAX = 16

/** The player's standard like bonus, kept outside this module. */
export const WAVE_LIKE_BONUS = 1.6

/** A track played this many times counts as regularly listened. */
export const WAVE_REPEAT_PLAYS = 3

/** Mood and activity axes: confident match, weak link, opposite signal. */
export const WAVE_SIGNAL_MATCH = 2.5
export const WAVE_SIGNAL_WEAK = 1.4
export const WAVE_SIGNAL_OPPOSITE = 0.6

/** Language axis: confident match, explicit conflict, weak match, weak conflict. */
export const WAVE_LANGUAGE_MATCH = 4
export const WAVE_LANGUAGE_CONFLICT = 0.25
export const WAVE_LANGUAGE_WEAK_MATCH = 1.5
export const WAVE_LANGUAGE_WEAK_CONFLICT = 0.8

/** Favorites: liked track, regularly listened track, familiar artist. */
export const WAVE_FAVORITE_LIKED = 4
export const WAVE_FAVORITE_REPEAT = 2
export const WAVE_FAVORITE_ARTIST = 1.4

/** Discovery: new artist, new track of a familiar artist, rare, liked or repeated. */
export const WAVE_DISCOVERY_NEW_ARTIST = 3
export const WAVE_DISCOVERY_NEW_TRACK = 2
export const WAVE_DISCOVERY_RARE = 1.3
export const WAVE_DISCOVERY_DEMOTED = 0.25

const MOOD_OPPOSITES: Readonly<Record<WaveMoodKey, readonly WaveMoodKey[]>> = {
  energetic: ['calm', 'sad'],
  happy: ['sad'],
  calm: ['energetic'],
  sad: ['happy', 'energetic'],
}

const ACTIVITY_OPPOSITES: Readonly<Record<WaveActivityKey, readonly WaveActivityKey[]>> = {
  workout: ['sleep', 'work'],
  sleep: ['workout'],
  work: ['workout'],
}

/** One track of the library as the artist aggregates need it. */
export interface WaveArtistEntry {
  artist?: string | null
  liked?: boolean | null
  plays?: number | null
  lastPlayedAt?: number | null
}

/** Artists with a liked track or repeated listening, built in one library pass. */
export interface WaveArtistAggregates {
  /** Folded artist names with a liked or repeatedly played track; never contains ''. */
  readonly familiar: ReadonlySet<string>
  /** Whether the library slice held any play history at all. */
  readonly hasHistory: boolean
  /** Whether the library slice held any like at all. */
  readonly hasLikes: boolean
}

export interface WaveTuningInput {
  preferences: WavePreferences
  /** Classifier-derived features; absent means every content axis stays at ×1. */
  features?: WaveFeatures | null
  liked?: boolean | null
  plays?: number | null
  lastPlayedAt?: number | null
  /** Raw credit of the candidate's artist; folded with the project's name rules. */
  artist?: string | null
  aggregates?: WaveArtistAggregates | null
}

/** Artist names compared by the project's loose name rules (foldName); blanks stay blank. */
export function normalizeWaveArtist(name: string | null | undefined): string {
  return typeof name === 'string' ? foldName(name) : ''
}

/** Folds the artist names the listener likes or plays regularly in a single pass over the library. */
export function buildWaveArtistAggregates(entries: readonly WaveArtistEntry[]): WaveArtistAggregates {
  const familiar = new Set<string>()
  let hasHistory = false
  let hasLikes = false
  for (const entry of entries) {
    const plays = playCount(entry.plays)
    const lastPlayedAt = timestamp(entry.lastPlayedAt)
    if (plays > 0 || lastPlayedAt > 0) hasHistory = true
    const liked = entry.liked === true
    if (liked) hasLikes = true
    if (!liked && plays < WAVE_REPEAT_PLAYS) continue
    const name = normalizeWaveArtist(entry.artist)
    if (name) familiar.add(name)
  }
  return { familiar, hasHistory, hasLikes }
}

function playCount(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function timestamp(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function hasSignal(signal: WaveSignal | undefined): signal is WaveSignal {
  return signal !== undefined && signal.strength > 0 && signal.confidence !== 'unknown'
}

function signalAxis(target: WaveSignal | undefined, opposites: readonly (WaveSignal | undefined)[]): number {
  const opposite = opposites.some((signal) => hasSignal(signal))
  // A confident match wins over an opposite signal; otherwise a known opposite wins over a weak link.
  if (hasSignal(target) && target.confidence === 'high') return WAVE_SIGNAL_MATCH
  if (opposite) return WAVE_SIGNAL_OPPOSITE
  // A missing or unknown signal is strictly neutral: no reward, no penalty.
  if (!hasSignal(target)) return 1
  return WAVE_SIGNAL_WEAK
}

function moodAxis(mood: WavePreferences['mood'], moods: WaveFeatures['moods'] | undefined): number {
  if (mood === 'any' || !moods) return 1
  const opposites = MOOD_OPPOSITES[mood].map((key) => moods[key])
  return signalAxis(moods[mood], opposites)
}

function activityAxis(
  activity: WavePreferences['activity'],
  activities: WaveFeatures['activities'] | undefined,
): number {
  if (activity === 'any' || !activities) return 1
  const opposites = ACTIVITY_OPPOSITES[activity].map((key) => activities[key])
  return signalAxis(activities[activity], opposites)
}

function languageAxis(language: WaveLanguage, feature: WaveLanguageFeature | undefined, instrumental: boolean): number {
  if (language === 'any' || !feature) return 1
  const strong = feature.confidence === 'high'
  if (language === 'instrumental') {
    if (feature.value === 'instrumental') return strong ? WAVE_LANGUAGE_MATCH : WAVE_LANGUAGE_WEAK_MATCH
    if (instrumental) return WAVE_LANGUAGE_MATCH
    if (feature.value === 'unknown' || feature.confidence === 'unknown') return 1
    return strong ? WAVE_LANGUAGE_CONFLICT : WAVE_LANGUAGE_WEAK_CONFLICT
  }
  if (feature.value === 'unknown' || feature.confidence === 'unknown') return 1
  if (feature.value === language) return strong ? WAVE_LANGUAGE_MATCH : WAVE_LANGUAGE_WEAK_MATCH
  return strong ? WAVE_LANGUAGE_CONFLICT : WAVE_LANGUAGE_WEAK_CONFLICT
}

function familiarityAxis(input: WaveTuningInput, plays: number, lastPlayedAt: number): number {
  const familiarity = input.preferences.familiarity
  if (familiarity === 'balanced') return 1
  const liked = input.liked === true
  const artist = normalizeWaveArtist(input.artist)
  const aggregates = input.aggregates
  const familiarArtist = artist !== '' && aggregates?.familiar.has(artist) === true
  const repeated = plays >= WAVE_REPEAT_PLAYS
  if (familiarity === 'favorites') {
    if (liked) return WAVE_FAVORITE_LIKED
    if (repeated) return WAVE_FAVORITE_REPEAT
    if (familiarArtist) return WAVE_FAVORITE_ARTIST
    return 1
  }
  if (liked || repeated) return WAVE_DISCOVERY_DEMOTED
  const hasHistory = (aggregates?.hasHistory ?? false) || plays > 0 || lastPlayedAt > 0
  // Without any play history, discovery relies on likes only (handled above).
  if (!hasHistory) return 1
  const heard = plays > 0 || lastPlayedAt > 0
  if (!heard) {
    return artist !== '' && !familiarArtist ? WAVE_DISCOVERY_NEW_ARTIST : WAVE_DISCOVERY_NEW_TRACK
  }
  return WAVE_DISCOVERY_RARE
}

/** Extra weight of one candidate: multiply the axes, clamp the result, never zero. */
export function waveCandidateMultiplier(input: WaveTuningInput): number {
  const plays = playCount(input.plays)
  const lastPlayedAt = timestamp(input.lastPlayedAt)
  const features = input.features ?? null
  const product =
    moodAxis(input.preferences.mood, features?.moods) *
    activityAxis(input.preferences.activity, features?.activities) *
    languageAxis(input.preferences.language, features?.language, features?.instrumental === true) *
    familiarityAxis(input, plays, lastPlayedAt)
  return Math.min(WAVE_TUNING_MAX, Math.max(WAVE_TUNING_MIN, product))
}
