import { describe, expect, it } from 'vitest'
import {
  neutralWaveFeatures,
  type WaveFeatures,
  type WaveLanguageFeature,
  type WaveSignal,
} from '../../src/domain/waveFeatures'
import { DEFAULT_WAVE_PREFERENCES, type WavePreferences } from '../../src/domain/wavePreferences'
import {
  WAVE_DISCOVERY_DEMOTED,
  WAVE_DISCOVERY_NEW_ARTIST,
  WAVE_DISCOVERY_NEW_TRACK,
  WAVE_DISCOVERY_RARE,
  WAVE_FAVORITE_ARTIST,
  WAVE_FAVORITE_LIKED,
  WAVE_FAVORITE_REPEAT,
  WAVE_LANGUAGE_CONFLICT,
  WAVE_LANGUAGE_MATCH,
  WAVE_LANGUAGE_WEAK_CONFLICT,
  WAVE_LANGUAGE_WEAK_MATCH,
  WAVE_LIKE_BONUS,
  WAVE_REPEAT_PLAYS,
  WAVE_SIGNAL_MATCH,
  WAVE_SIGNAL_OPPOSITE,
  WAVE_SIGNAL_WEAK,
  WAVE_TUNING_MAX,
  WAVE_TUNING_MIN,
  buildWaveArtistAggregates,
  normalizeWaveArtist,
  waveCandidateMultiplier,
  type WaveTuningInput,
} from '../../src/domain/waveTuning'

const neutralFeatures = (): WaveFeatures => neutralWaveFeatures()
const preferences = (patch: Partial<WavePreferences> = {}): WavePreferences => ({
  ...DEFAULT_WAVE_PREFERENCES,
  ...patch,
})
const weight = (input: Partial<WaveTuningInput> & { features?: WaveFeatures | null } = {}): number =>
  waveCandidateMultiplier({
    preferences: preferences(),
    features: neutralFeatures(),
    ...input,
  })

const signal = (strength: number, confidence: WaveSignal['confidence'] = 'high'): WaveSignal => ({
  strength,
  confidence,
  evidence: [],
})
const language = (
  value: WaveLanguageFeature['value'],
  confidence: WaveLanguageFeature['confidence'] = 'high',
): WaveLanguageFeature => ({
  value,
  confidence,
  source: value === 'ru' || value === 'foreign' ? 'text' : value === 'instrumental' ? 'instrumental' : 'none',
})
const withMood = (mood: keyof WaveFeatures['moods'], value: WaveSignal): WaveFeatures => {
  const features = neutralFeatures()
  features.moods[mood] = value
  return features
}
const withActivity = (activity: keyof WaveFeatures['activities'], value: WaveSignal): WaveFeatures => {
  const features = neutralFeatures()
  features.activities[activity] = value
  return features
}
const withLanguage = (value: WaveLanguageFeature, instrumental = false): WaveFeatures => {
  const features = neutralFeatures()
  features.language = value
  features.instrumental = instrumental
  return features
}

const neutralAggregates = buildWaveArtistAggregates([])

describe('wave tuning constants', () => {
  it('keeps the starting coefficients and bounds', () => {
    expect(WAVE_SIGNAL_MATCH).toBe(2.5)
    expect(WAVE_SIGNAL_WEAK).toBe(1.4)
    expect(WAVE_SIGNAL_OPPOSITE).toBe(0.6)
    expect(WAVE_LANGUAGE_MATCH).toBe(4)
    expect(WAVE_LANGUAGE_CONFLICT).toBe(0.25)
    expect(WAVE_LANGUAGE_WEAK_MATCH).toBe(1.5)
    expect(WAVE_LANGUAGE_WEAK_CONFLICT).toBe(0.8)
    expect(WAVE_FAVORITE_LIKED).toBe(4)
    expect(WAVE_FAVORITE_REPEAT).toBe(2)
    expect(WAVE_FAVORITE_ARTIST).toBe(1.4)
    expect(WAVE_DISCOVERY_NEW_ARTIST).toBe(3)
    expect(WAVE_DISCOVERY_NEW_TRACK).toBe(2)
    expect(WAVE_DISCOVERY_RARE).toBe(1.3)
    expect(WAVE_DISCOVERY_DEMOTED).toBe(0.25)
    expect(WAVE_LIKE_BONUS).toBe(1.6)
    expect(WAVE_REPEAT_PLAYS).toBe(3)
    expect(WAVE_TUNING_MIN).toBe(0.1)
    expect(WAVE_TUNING_MAX).toBe(16)
  })
})

describe('wave artist aggregates', () => {
  it('normalizes artist names with the project name rules and keeps blanks apart', () => {
    expect(normalizeWaveArtist('  Beyoncé — Live! ')).toBe('beyonce live')
    expect(normalizeWaveArtist('AC/DC')).toBe('ac dc')
    expect(normalizeWaveArtist('   ')).toBe('')
    expect(normalizeWaveArtist(null)).toBe('')
    expect(normalizeWaveArtist(undefined)).toBe('')
  })

  it('collects artists with a like or repeated listening in one pass', () => {
    const aggregates = buildWaveArtistAggregates([
      { artist: 'Liked Act', liked: true, plays: 0 },
      { artist: '  liked   act ', liked: false, plays: 1 },
      { artist: 'Repeat Act', liked: false, plays: WAVE_REPEAT_PLAYS },
      { artist: 'Rare Act', liked: false, plays: WAVE_REPEAT_PLAYS - 1 },
      { artist: 'Played Once', liked: false, plays: 1, lastPlayedAt: 123 },
      { artist: '', liked: true, plays: 10 },
      { artist: '   ', liked: true, plays: 10 },
    ])
    expect(aggregates.familiar).toEqual(new Set(['liked act', 'repeat act']))
    expect(aggregates.hasHistory).toBe(true)
    expect(aggregates.hasLikes).toBe(true)
    expect(aggregates.familiar.has('')).toBe(false)
  })

  it('reports missing history and missing likes separately', () => {
    expect(buildWaveArtistAggregates([])).toEqual({ familiar: new Set(), hasHistory: false, hasLikes: false })
    const likesOnly = buildWaveArtistAggregates([{ artist: 'A', liked: true }])
    expect(likesOnly.familiar).toEqual(new Set(['a']))
    expect(likesOnly.hasLikes).toBe(true)
    expect(likesOnly.hasHistory).toBe(false)
    const historyOnly = buildWaveArtistAggregates([
      { artist: '', plays: 1 },
      { artist: 'B', lastPlayedAt: 500 },
    ])
    expect(historyOnly.hasHistory).toBe(true)
    expect(historyOnly.hasLikes).toBe(false)
    expect(historyOnly.familiar.size).toBe(0)
  })
})

describe('wave neutral weight', () => {
  it('returns exactly 1 when profile, features and data are neutral or absent', () => {
    expect(Object.is(weight(), 1)).toBe(true)
    expect(Object.is(weight({ liked: false, plays: 0, lastPlayedAt: null, aggregates: neutralAggregates }), 1)).toBe(
      true,
    )
    expect(Object.is(weight({ features: neutralFeatures(), aggregates: neutralAggregates }), 1)).toBe(true)
    // Absent classifier results are strictly neutral on every content axis.
    expect(
      Object.is(
        weight({
          preferences: preferences({ mood: 'energetic', activity: 'workout', language: 'ru' }),
          features: null,
        }),
        1,
      ),
    ).toBe(true)
    expect(
      Object.is(
        weight({
          preferences: preferences({ mood: 'energetic', activity: 'workout', language: 'ru', familiarity: 'balanced' }),
          features: neutralFeatures(),
        }),
        1,
      ),
    ).toBe(true)
    for (const preferencesValue of [
      preferences({ mood: 'any' }),
      preferences({ activity: 'any' }),
      preferences({ language: 'any' }),
      preferences({ familiarity: 'balanced' }),
    ])
      expect(Object.is(weight({ preferences: preferencesValue, features: neutralFeatures() }), 1)).toBe(true)
  })
})

describe('wave mood and activity axes', () => {
  it('rewards a confident mood match, a weak link, and lowers a known opposite signal', () => {
    const mood = preferences({ mood: 'energetic' })
    expect(weight({ preferences: mood, features: withMood('energetic', signal(0.6, 'high')) })).toBe(WAVE_SIGNAL_MATCH)
    expect(weight({ preferences: mood, features: withMood('energetic', signal(0.25, 'medium')) })).toBe(
      WAVE_SIGNAL_WEAK,
    )
    expect(weight({ preferences: mood, features: withMood('calm', signal(0.6, 'high')) })).toBe(WAVE_SIGNAL_OPPOSITE)
    expect(weight({ preferences: mood, features: neutralFeatures() })).toBe(1)
    // Unknown signals (strength 0 or confidence unknown) never penalize.
    expect(weight({ preferences: mood, features: withMood('calm', signal(0.4, 'unknown')) })).toBe(1)
  })

  it('lets a confident opposite signal beat a weak link within one axis', () => {
    const mixed = neutralFeatures()
    mixed.moods.calm = signal(0.6, 'high')
    mixed.moods.energetic = signal(0.25, 'medium')
    expect(weight({ preferences: preferences({ mood: 'calm' }), features: mixed })).toBe(WAVE_SIGNAL_MATCH)
    expect(weight({ preferences: preferences({ mood: 'energetic' }), features: mixed })).toBe(WAVE_SIGNAL_OPPOSITE)
  })

  it('ranks activity matches the same way and ignores the axis when set to any', () => {
    const workout = preferences({ activity: 'workout' })
    expect(weight({ preferences: workout, features: withActivity('workout', signal(0.6, 'high')) })).toBe(
      WAVE_SIGNAL_MATCH,
    )
    expect(weight({ preferences: workout, features: withActivity('workout', signal(0.22, 'medium')) })).toBe(
      WAVE_SIGNAL_WEAK,
    )
    expect(weight({ preferences: workout, features: withActivity('sleep', signal(0.5, 'high')) })).toBe(
      WAVE_SIGNAL_OPPOSITE,
    )
    expect(
      weight({ preferences: preferences({ activity: 'any' }), features: withActivity('sleep', signal(0.5)) }),
    ).toBe(1)
    expect(weight({ preferences: preferences({ activity: 'sleep' }), features: neutralFeatures() })).toBe(1)
  })

  it('prefers the matching track for every mood choice at equal other conditions', () => {
    const moods = ['energetic', 'happy', 'calm', 'sad'] as const
    for (const mood of moods) {
      const chosen = weight({ preferences: preferences({ mood }), features: withMood(mood, signal(0.6)) })
      expect(chosen).toBe(WAVE_SIGNAL_MATCH)
      for (const other of moods) {
        if (other === mood) continue
        expect(weight({ preferences: preferences({ mood }), features: withMood(other, signal(0.6)) })).toBeLessThan(
          chosen,
        )
      }
    }
  })
})

describe('wave language axis', () => {
  it('uses ×4 and ×0.25 for confident matches and conflicts', () => {
    const english = withLanguage(language('foreign', 'high'))
    const instrumental = withLanguage(language('instrumental', 'high'), true)
    expect(weight({ preferences: preferences({ language: 'foreign' }), features: english })).toBe(WAVE_LANGUAGE_MATCH)
    expect(weight({ preferences: preferences({ language: 'ru' }), features: english })).toBe(WAVE_LANGUAGE_CONFLICT)
    expect(weight({ preferences: preferences({ language: 'instrumental' }), features: instrumental })).toBe(
      WAVE_LANGUAGE_MATCH,
    )
    expect(weight({ preferences: preferences({ language: 'ru' }), features: instrumental })).toBe(
      WAVE_LANGUAGE_CONFLICT,
    )
    expect(weight({ preferences: preferences({ language: 'any' }), features: english })).toBe(1)
  })

  it('keeps weak multipliers for low-confidence language and 1 for unknown', () => {
    const russian = withLanguage(language('ru', 'low'))
    expect(weight({ preferences: preferences({ language: 'ru' }), features: russian })).toBe(WAVE_LANGUAGE_WEAK_MATCH)
    expect(weight({ preferences: preferences({ language: 'foreign' }), features: russian })).toBe(
      WAVE_LANGUAGE_WEAK_CONFLICT,
    )
    expect(weight({ preferences: preferences({ language: 'ru' }), features: neutralFeatures() })).toBe(1)
    expect(weight({ preferences: preferences({ language: 'instrumental' }), features: neutralFeatures() })).toBe(1)
  })

  it('matches instrumental from the separate confident instrumental fact', () => {
    const features = neutralFeatures()
    features.language = language('foreign', 'high')
    features.instrumental = true
    expect(weight({ preferences: preferences({ language: 'instrumental' }), features })).toBe(WAVE_LANGUAGE_MATCH)
  })
})

describe('wave favorites axis', () => {
  const liked = buildWaveArtistAggregates([
    { artist: 'Liked Act', liked: true },
    { artist: 'Liked Act', plays: 10 },
  ])
  const familiar = preferences({ familiarity: 'favorites' })

  it('ranks liked above regularly played above a familiar artist above the rest', () => {
    const base = { preferences: familiar, aggregates: liked }
    const likedTrack = weight({ ...base, liked: true, plays: 0, artist: 'New Act' })
    const repeatedTrack = weight({ ...base, liked: false, plays: WAVE_REPEAT_PLAYS, artist: 'New Act' })
    const familiarArtistTrack = weight({ ...base, liked: false, plays: 1, artist: 'Liked Act' })
    const other = weight({ ...base, liked: false, plays: 1, artist: 'Other Act' })
    expect(likedTrack).toBe(WAVE_FAVORITE_LIKED)
    expect(repeatedTrack).toBe(WAVE_FAVORITE_REPEAT)
    expect(familiarArtistTrack).toBe(WAVE_FAVORITE_ARTIST)
    expect(other).toBe(1)
    expect(likedTrack).toBeGreaterThan(repeatedTrack)
    expect(repeatedTrack).toBeGreaterThan(familiarArtistTrack)
    expect(familiarArtistTrack).toBeGreaterThan(other)
  })

  it('takes a single gradation on the axis, matching names loosely', () => {
    const base = { preferences: familiar, aggregates: liked }
    expect(weight({ ...base, liked: true, plays: 20, artist: 'Liked Act' })).toBe(WAVE_FAVORITE_LIKED)
    expect(weight({ ...base, liked: false, plays: 20, artist: 'Liked Act' })).toBe(WAVE_FAVORITE_REPEAT)
    expect(weight({ ...base, liked: false, plays: 1, artist: '  LIKED—ACT ' })).toBe(WAVE_FAVORITE_ARTIST)
    expect(weight({ ...base, liked: false, plays: 1, artist: '   ' })).toBe(1)
  })
})

describe('wave discovery axis', () => {
  const discovery = preferences({ familiarity: 'discovery' })
  const likedOnly = buildWaveArtistAggregates([{ artist: 'Liked Act', liked: true, plays: 1 }])
  const heardLibrary = buildWaveArtistAggregates([
    { artist: 'Liked Act', liked: true, plays: 2 },
    { artist: 'Known Act', plays: WAVE_REPEAT_PLAYS },
  ])

  it('raises an unplayed unliked track, most strongly for a new artist', () => {
    const newArtist = weight({
      preferences: discovery,
      aggregates: heardLibrary,
      artist: 'New Act',
      liked: false,
      plays: 0,
      lastPlayedAt: null,
    })
    const familiarArtist = weight({
      preferences: discovery,
      aggregates: heardLibrary,
      artist: 'Known Act',
      liked: false,
      plays: 0,
      lastPlayedAt: null,
    })
    expect(newArtist).toBe(WAVE_DISCOVERY_NEW_ARTIST)
    expect(familiarArtist).toBe(WAVE_DISCOVERY_NEW_TRACK)
    expect(newArtist).toBeGreaterThan(familiarArtist)
    expect(familiarArtist).toBeGreaterThan(1)
  })

  it('treats a blank artist as unknown rather than as a new artist', () => {
    expect(
      weight({
        preferences: discovery,
        aggregates: heardLibrary,
        artist: '',
        liked: false,
        plays: 0,
        lastPlayedAt: null,
      }),
    ).toBe(WAVE_DISCOVERY_NEW_TRACK)
    expect(
      weight({
        preferences: discovery,
        aggregates: likedOnly,
        artist: '',
        liked: false,
        plays: 0,
        lastPlayedAt: null,
      }),
    ).toBe(WAVE_DISCOVERY_NEW_TRACK)
  })

  it('raises rare plays weaker and demotes likes and frequent repeats', () => {
    const base = { preferences: discovery, aggregates: heardLibrary }
    expect(weight({ ...base, artist: 'New Act', liked: false, plays: 1 })).toBe(WAVE_DISCOVERY_RARE)
    expect(weight({ ...base, artist: 'New Act', liked: false, plays: 2, lastPlayedAt: 100 })).toBe(WAVE_DISCOVERY_RARE)
    expect(weight({ ...base, artist: 'New Act', liked: true, plays: 0 })).toBe(WAVE_DISCOVERY_DEMOTED)
    expect(weight({ ...base, artist: 'New Act', liked: false, plays: WAVE_REPEAT_PLAYS })).toBe(WAVE_DISCOVERY_DEMOTED)
    expect(weight({ ...base, artist: 'New Act', liked: true, plays: WAVE_REPEAT_PLAYS })).toBe(WAVE_DISCOVERY_DEMOTED)
  })

  it('never counts a track with lastPlayedAt as new', () => {
    const base = { preferences: discovery, aggregates: heardLibrary, artist: 'New Act', liked: false }
    expect(weight({ ...base, plays: 0, lastPlayedAt: 12345 })).toBe(WAVE_DISCOVERY_RARE)
    expect(weight({ ...base, plays: 0, lastPlayedAt: 12345 })).toBeLessThan(WAVE_DISCOVERY_NEW_TRACK)
  })

  it('relies on likes when there is no play history at all', () => {
    const noHistory = buildWaveArtistAggregates([{ artist: 'Liked Act', liked: true }])
    expect(
      weight({
        preferences: discovery,
        aggregates: noHistory,
        artist: 'New Act',
        liked: false,
        plays: 0,
        lastPlayedAt: null,
      }),
    ).toBe(1)
    expect(
      weight({
        preferences: discovery,
        aggregates: noHistory,
        artist: 'Liked Act',
        liked: true,
        plays: 0,
        lastPlayedAt: null,
      }),
    ).toBe(WAVE_DISCOVERY_DEMOTED)
  })

  it('lets discovery outweigh the standard like bonus at equal other conditions', () => {
    const newTrack = weight({
      preferences: discovery,
      aggregates: heardLibrary,
      artist: 'New Act',
      liked: false,
      plays: 0,
      lastPlayedAt: null,
    })
    const likedTrack = weight({
      preferences: discovery,
      aggregates: heardLibrary,
      artist: 'Known Act',
      liked: true,
      plays: 0,
      lastPlayedAt: null,
    })
    expect(newTrack).toBeGreaterThan(WAVE_LIKE_BONUS * likedTrack)
  })

  it('raises expected candidates in order on equal grounds', () => {
    const base = { preferences: discovery, aggregates: heardLibrary, liked: false }
    const newArtist = weight({ ...base, artist: 'New Act', plays: 0, lastPlayedAt: null })
    const newTrack = weight({ ...base, artist: 'Known Act', plays: 0, lastPlayedAt: null })
    const rare = weight({ ...base, artist: 'Known Act', plays: 1 })
    const repeated = weight({ ...base, artist: 'Known Act', plays: WAVE_REPEAT_PLAYS })
    const liked = weight({ ...base, artist: 'Known Act', liked: true, plays: 1 })
    expect(newArtist).toBeGreaterThan(newTrack)
    expect(newTrack).toBeGreaterThan(rare)
    expect(rare).toBeGreaterThan(repeated)
    expect(repeated).toBe(liked)
  })
})

describe('wave candidate multiplier composition', () => {
  it('multiplies the axes and clamps only the extra multiplier to 0.1–16', () => {
    const energetic = withMood('energetic', signal(0.6, 'high'))
    const likedTrack = weight({
      preferences: preferences({ mood: 'energetic', familiarity: 'favorites' }),
      features: energetic,
      artist: 'Act',
      liked: true,
      aggregates: buildWaveArtistAggregates([{ artist: 'Act', liked: true }]),
    })
    // 2.5 mood × 4 like = 10 stays below 16; add activity and language match to hit the ceiling.
    expect(likedTrack).toBe(10)
    const allHigh = neutralFeatures()
    allHigh.moods.energetic = signal(0.6, 'high')
    allHigh.activities.workout = signal(0.6, 'high')
    allHigh.language = language('foreign', 'high')
    const ceiling = weight({
      preferences: preferences({
        mood: 'energetic',
        activity: 'workout',
        language: 'foreign',
        familiarity: 'favorites',
      }),
      features: allHigh,
      artist: 'Act',
      liked: true,
      aggregates: buildWaveArtistAggregates([{ artist: 'Act', liked: true }]),
    })
    expect(ceiling).toBe(WAVE_TUNING_MAX)

    const allLow = neutralFeatures()
    allLow.moods.calm = signal(0.6, 'high')
    allLow.activities.sleep = signal(0.6, 'high')
    allLow.language = language('foreign', 'high')
    const floor = weight({
      preferences: preferences({
        mood: 'energetic',
        activity: 'workout',
        language: 'ru',
        familiarity: 'discovery',
      }),
      features: allLow,
      artist: 'Act',
      liked: true,
      aggregates: buildWaveArtistAggregates([{ artist: 'Act', liked: true, plays: 5 }]),
    })
    expect(floor).toBe(WAVE_TUNING_MIN)
  })

  it('keeps conflicting axes finite and positive', () => {
    const features = neutralFeatures()
    features.moods.calm = signal(0.6, 'high')
    features.language = language('foreign', 'high')
    const conflicted = weight({
      preferences: preferences({
        mood: 'energetic',
        activity: 'sleep',
        language: 'ru',
        familiarity: 'favorites',
      }),
      features,
      artist: 'Act',
      liked: true,
      aggregates: buildWaveArtistAggregates([{ artist: 'Act', liked: true }]),
    })
    expect(Number.isFinite(conflicted)).toBe(true)
    expect(conflicted).toBeGreaterThan(0)
    expect(conflicted).toBeGreaterThanOrEqual(WAVE_TUNING_MIN)
    expect(conflicted).toBeLessThanOrEqual(WAVE_TUNING_MAX)
  })

  it('never zeroes a candidate even with every negative signal at once', () => {
    const features = neutralFeatures()
    features.moods.calm = signal(0.6, 'high')
    features.activities.sleep = signal(0.6, 'high')
    features.language = language('foreign', 'high')
    const lowest = weight({
      preferences: preferences({
        mood: 'energetic',
        activity: 'workout',
        language: 'ru',
        familiarity: 'discovery',
      }),
      features,
      artist: 'Act',
      liked: true,
      plays: 50,
      lastPlayedAt: 999,
      aggregates: buildWaveArtistAggregates([{ artist: 'Act', liked: true, plays: 50 }]),
    })
    expect(lowest).toBe(WAVE_TUNING_MIN)
  })
})
