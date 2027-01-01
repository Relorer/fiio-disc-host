/**
 * My wave preferences: the listener's axes (mood, language, familiarity, activity).
 * The first value of each list is the default; stored data is untrusted, so
 * every value is checked on its own and an unknown one falls back to the default.
 */
export const MOODS = ['any', 'energetic', 'happy', 'calm', 'sad'] as const
export type WaveMood = (typeof MOODS)[number]

export const LANGUAGES = ['any', 'ru', 'foreign', 'instrumental'] as const
export type WaveLanguage = (typeof LANGUAGES)[number]

export const FAMILIARITIES = ['balanced', 'favorites', 'discovery'] as const
export type WaveFamiliarity = (typeof FAMILIARITIES)[number]

export const ACTIVITIES = ['any', 'workout', 'sleep', 'work'] as const
export type WaveActivity = (typeof ACTIVITIES)[number]

export interface WavePreferences {
  mood: WaveMood
  language: WaveLanguage
  familiarity: WaveFamiliarity
  activity: WaveActivity
}

export const DEFAULT_WAVE_PREFERENCES: Readonly<WavePreferences> = {
  mood: MOODS[0],
  language: LANGUAGES[0],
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
