/**
 * My wave preferences: the listener's axes (mood, language, familiarity, activity).
 * The stored profile keeps language as a mode: `auto` follows the interface
 * language, while the effective profile always carries a concrete language.
 * The first value of each list is the default; stored data is untrusted, so
 * every value is checked on its own and an unknown one falls back to the default.
 */
export const MOODS = ['any', 'energetic', 'happy', 'calm', 'sad'] as const
export type WaveMood = (typeof MOODS)[number]

export const LANGUAGES = ['any', 'ru', 'foreign', 'instrumental'] as const
export type WaveLanguage = (typeof LANGUAGES)[number]

export const LANGUAGE_MODES = ['auto', 'any', 'ru', 'foreign', 'instrumental'] as const
export type WaveLanguageMode = (typeof LANGUAGE_MODES)[number]

export const FAMILIARITIES = ['balanced', 'favorites', 'discovery'] as const
export type WaveFamiliarity = (typeof FAMILIARITIES)[number]

export const ACTIVITIES = ['any', 'workout', 'sleep', 'work'] as const
export type WaveActivity = (typeof ACTIVITIES)[number]

/** The effective profile used for tuning: language is always concrete. */
export interface WavePreferences {
  mood: WaveMood
  language: WaveLanguage
  familiarity: WaveFamiliarity
  activity: WaveActivity
}

/** The browser-local profile: language may stay automatic until the listener pins it. */
export interface WavePreferenceSettings {
  mood: WaveMood
  language: WaveLanguageMode
  familiarity: WaveFamiliarity
  activity: WaveActivity
}

export const DEFAULT_WAVE_PREFERENCES: Readonly<WavePreferences> = {
  mood: MOODS[0],
  language: LANGUAGES[0],
  familiarity: FAMILIARITIES[0],
  activity: ACTIVITIES[0],
}

export const DEFAULT_WAVE_PREFERENCE_SETTINGS: Readonly<WavePreferenceSettings> = {
  mood: MOODS[0],
  language: LANGUAGE_MODES[0],
  familiarity: FAMILIARITIES[0],
  activity: ACTIVITIES[0],
}

const isOne = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && values.some((item) => item === value)

/** A fresh set of preferences from untrusted stored data; each bad value falls back on its own. */
export function normalizeWavePreferences(value: unknown): WavePreferences {
  const source =
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return {
    mood: isOne(MOODS, source.mood) ? source.mood : DEFAULT_WAVE_PREFERENCES.mood,
    language: isOne(LANGUAGES, source.language) ? source.language : DEFAULT_WAVE_PREFERENCES.language,
    familiarity: isOne(FAMILIARITIES, source.familiarity) ? source.familiarity : DEFAULT_WAVE_PREFERENCES.familiarity,
    activity: isOne(ACTIVITIES, source.activity) ? source.activity : DEFAULT_WAVE_PREFERENCES.activity,
  }
}

/** A fresh set of stored settings from untrusted data; each bad value falls back on its own. */
export function normalizeWavePreferenceSettings(value: unknown): WavePreferenceSettings {
  const source =
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return {
    mood: isOne(MOODS, source.mood) ? source.mood : DEFAULT_WAVE_PREFERENCE_SETTINGS.mood,
    language: isOne(LANGUAGE_MODES, source.language) ? source.language : DEFAULT_WAVE_PREFERENCE_SETTINGS.language,
    familiarity: isOne(FAMILIARITIES, source.familiarity)
      ? source.familiarity
      : DEFAULT_WAVE_PREFERENCE_SETTINGS.familiarity,
    activity: isOne(ACTIVITIES, source.activity) ? source.activity : DEFAULT_WAVE_PREFERENCE_SETTINGS.activity,
  }
}

/**
 * Migrates a v1 profile, whose language was always explicit. Explicit language
 * choices stay pinned; v1 `any` becomes `auto` because the history is unknown.
 */
export function migrateWavePreferencesV1(value: unknown): WavePreferenceSettings {
  const legacy = normalizeWavePreferences(value)
  return {
    mood: legacy.mood,
    language: legacy.language === 'any' ? 'auto' : legacy.language,
    familiarity: legacy.familiarity,
    activity: legacy.activity,
  }
}

/** Automatic language follows the interface: Russian UI prefers Russian songs, others foreign. */
export function resolveWaveLanguage(mode: WaveLanguageMode, locale: string): WaveLanguage {
  if (mode !== 'auto') return mode
  return locale.toLowerCase().startsWith('ru') ? 'ru' : 'foreign'
}

/** The effective tuning profile for a locale; other axes pass through unchanged. */
export function resolveWavePreferences(settings: WavePreferenceSettings, locale: string): WavePreferences {
  return {
    mood: settings.mood,
    language: resolveWaveLanguage(settings.language, locale),
    familiarity: settings.familiarity,
    activity: settings.activity,
  }
}
