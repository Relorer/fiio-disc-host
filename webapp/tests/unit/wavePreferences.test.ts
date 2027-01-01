import { describe, expect, it } from 'vitest'
import {
  ACTIVITIES,
  DEFAULT_WAVE_PREFERENCES,
  FAMILIARITIES,
  LANGUAGES,
  MOODS,
  normalizeWavePreferences,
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
