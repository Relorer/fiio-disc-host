import { describe, expect, it } from 'vitest'
import {
  ACTIVITIES,
  DEFAULT_WAVE_PREFERENCES,
  DEFAULT_WAVE_PREFERENCE_SETTINGS,
  FAMILIARITIES,
  LANGUAGES,
  LANGUAGE_MODES,
  MOODS,
  migrateWavePreferencesV1,
  normalizeWavePreferences,
  normalizeWavePreferenceSettings,
  resolveWaveLanguage,
  resolveWavePreferences,
  type WavePreferences,
} from '../../src/domain/wavePreferences'

describe('wave preferences', () => {
  it('offers the allowed values with the defaults first', () => {
    expect(MOODS).toEqual(['any', 'energetic', 'happy', 'calm', 'sad'])
    expect(LANGUAGES).toEqual(['any', 'ru', 'foreign', 'instrumental'])
    expect(FAMILIARITIES).toEqual(['balanced', 'favorites', 'discovery'])
    expect(ACTIVITIES).toEqual(['any', 'workout', 'sleep', 'work'])
    expect(DEFAULT_WAVE_PREFERENCES).toEqual({
      mood: 'any',
      language: 'any',
      familiarity: 'balanced',
      activity: 'any',
    })
  })

  it('round-trips every allowed combination unchanged', () => {
    for (const mood of MOODS)
      for (const language of LANGUAGES)
        for (const familiarity of FAMILIARITIES)
          for (const activity of ACTIVITIES) {
            const preferences: WavePreferences = { mood, language, familiarity, activity }
            expect(normalizeWavePreferences(preferences)).toEqual(preferences)
          }
  })

  it('returns the defaults as a new object for missing or non-object data', () => {
    for (const value of [undefined, null, 42, 'calm', true, [], ['calm', 'ru']]) {
      const result = normalizeWavePreferences(value)
      expect(result).toEqual(DEFAULT_WAVE_PREFERENCES)
      expect(result).not.toBe(DEFAULT_WAVE_PREFERENCES)
    }
  })

  it('replaces each bad or missing value independently and ignores extra fields', () => {
    expect(normalizeWavePreferences({ mood: 'calm' })).toEqual({
      mood: 'calm',
      language: 'any',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(
      normalizeWavePreferences({
        mood: 'angry',
        language: 'ru',
        familiarity: 7,
        activity: null,
        extra: 'ignored',
      }),
    ).toEqual({
      mood: 'any',
      language: 'ru',
      familiarity: 'balanced',
      activity: 'any',
    })
    // Old or renamed keys do not leak into the result.
    const stale = normalizeWavePreferences({ genre: 'jazz', favorite: true, mood: ['calm'] })
    expect(stale).toEqual(DEFAULT_WAVE_PREFERENCES)
    expect(Object.keys(stale).sort()).toEqual(['activity', 'familiarity', 'language', 'mood'])
  })
})

describe('wave language modes and effective profile', () => {
  it('offers automatic and manual language modes with auto as the stored default', () => {
    expect(LANGUAGE_MODES).toEqual(['auto', 'any', 'ru', 'foreign', 'instrumental'])
    expect(DEFAULT_WAVE_PREFERENCE_SETTINGS).toEqual({
      mood: 'any',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
  })

  it('resolves automatic language from the interface locale and keeps manual modes fixed', () => {
    expect(resolveWaveLanguage('auto', 'ru')).toBe('ru')
    expect(resolveWaveLanguage('auto', 'en')).toBe('foreign')
    expect(resolveWaveLanguage('any', 'ru')).toBe('any')
    expect(resolveWaveLanguage('ru', 'en')).toBe('ru')
    expect(resolveWaveLanguage('foreign', 'ru')).toBe('foreign')
    expect(resolveWaveLanguage('instrumental', 'ru')).toBe('instrumental')
    expect(resolveWavePreferences({ ...DEFAULT_WAVE_PREFERENCE_SETTINGS, mood: 'calm' }, 'en')).toEqual({
      mood: 'calm',
      language: 'foreign',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(resolveWavePreferences({ ...DEFAULT_WAVE_PREFERENCE_SETTINGS, language: 'ru' }, 'en')).toEqual({
      ...DEFAULT_WAVE_PREFERENCES,
      language: 'ru',
    })
  })

  it('normalizes stored settings independently and falls back to auto for a bad language', () => {
    expect(normalizeWavePreferenceSettings({ mood: 'calm', language: 'auto', extra: 'ignored' })).toEqual({
      mood: 'calm',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(
      normalizeWavePreferenceSettings({ mood: 'bogus', language: 'bogus', familiarity: 7, activity: 'sleep' }),
    ).toEqual({
      mood: 'any',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'sleep',
    })
    for (const value of [undefined, null, 42, 'ru', [], ['ru']]) {
      const result = normalizeWavePreferenceSettings(value)
      expect(result).toEqual(DEFAULT_WAVE_PREFERENCE_SETTINGS)
      expect(result).not.toBe(DEFAULT_WAVE_PREFERENCE_SETTINGS)
    }
  })

  it('migrates v1 explicit languages and turns v1 any into automatic', () => {
    expect(
      migrateWavePreferencesV1({ mood: 'energetic', language: 'ru', familiarity: 'discovery', activity: 'work' }),
    ).toEqual({
      mood: 'energetic',
      language: 'ru',
      familiarity: 'discovery',
      activity: 'work',
    })
    for (const language of ['foreign', 'instrumental'] as const)
      expect(migrateWavePreferencesV1({ language }).language).toBe(language)
    expect(migrateWavePreferencesV1({ mood: 'calm', language: 'any' })).toEqual({
      mood: 'calm',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(migrateWavePreferencesV1({ language: 'bogus', mood: 'calm' })).toEqual({
      mood: 'calm',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(migrateWavePreferencesV1(null)).toEqual(DEFAULT_WAVE_PREFERENCE_SETTINGS)
  })
})
