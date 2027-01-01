import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_TERMS,
  INSTRUMENTAL_MARKS,
  MOOD_TERMS,
  extractWaveFeatures,
  type WaveFeatureInput,
} from '../../src/domain/waveFeatures'

const features = (input: WaveFeatureInput) => extractWaveFeatures(input)

const longRussian = [
  '[ar:Some Artist]',
  '[00:01.00]Под небом звёздным мы идём вдвоём',
  '[00:05.50]И тихо светит нам луна над спящим лесом',
  '[00:09.00]Скажи мне слово, и я останусь до утра',
].join('\n')

const longEnglish = [
  'We are walking home beneath the quiet morning sky',
  'Every street is waking up and every bird is flying high',
  'Tell me once again the words you whispered in the night',
].join('\n')

describe('wave feature dictionaries', () => {
  it('fixes the direct mood words and their genre associations', () => {
    expect(MOOD_TERMS).toEqual({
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
    })
  })

  it('fixes the activity cues and instrumental marks', () => {
    expect(ACTIVITY_TERMS).toEqual({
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
    })
    expect(INSTRUMENTAL_MARKS).toEqual([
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
    ])
  })
})

describe('wave mood signals', () => {
  it('normalizes case, separators, ё and word boundaries', () => {
    expect(features({ title: '  ENERGETIC!  ' }).moods.energetic.strength).toBe(1)
    expect(features({ title: 'DRUM-AND-BASS' }).moods.energetic.matches[0]?.term).toBe('drum and bass')
    expect(features({ title: 'Drum & Bass' }).moods.energetic.matches[0]?.term).toBe('drum and bass')
    expect(features({ genre: 'DnB / Electronic' }).moods.energetic.matches[0]?.term).toBe('dnb')
    expect(features({ title: 'Lo-Fi' }).cues.lofi.strength).toBe(1)
    expect(features({ title: 'LOFI' }).cues.lofi.strength).toBe(1)
    expect(features({ title: 'lo fi' }).cues.lofi.strength).toBe(1)
    expect(features({ title: 'ВЕСЁЛЫЙ' }).moods.happy.strength).toBe(1)
    expect(features({ title: 'веселый' }).moods.happy.strength).toBe(1)
    expect(features({ title: 'ГРУСТНЫЙ' }).moods.sad.strength).toBe(1)
    expect(features({ title: 'Спокойная' }).moods.calm.strength).toBe(1)
  })

  it('recognizes short Russian and English phrases for every mood', () => {
    for (const title of ['Energetic', 'Энергичный', 'Бодрый'])
      expect(features({ title }).moods.energetic).toMatchObject({ strength: 1, confidence: 'high' })
    for (const title of ['Happy', 'Upbeat', 'Весёлый', 'Радостный'])
      expect(features({ title }).moods.happy).toMatchObject({ strength: 1, confidence: 'high' })
    for (const title of ['Calm', 'Спокойный', 'Спокойствие'])
      expect(features({ title }).moods.calm).toMatchObject({ strength: 1, confidence: 'high' })
    for (const title of ['Sad', 'Melancholy', 'Грустный', 'Меланхолия'])
      expect(features({ title }).moods.sad).toMatchObject({ strength: 1, confidence: 'high' })
  })

  it('treats genre words as independent associations and direct tags as stronger', () => {
    const techno = features({ genre: 'Techno' })
    expect(techno.moods.energetic).toMatchObject({ strength: 0.45, confidence: 'medium' })
    expect(techno.moods.energetic.matches).toEqual([{ term: 'techno', field: 'genre', kind: 'association' }])
    expect(techno.moods.happy.strength).toBe(0)

    const dnb = features({ genre: 'Drum & Bass' })
    expect(dnb.moods.energetic).toMatchObject({ strength: 0.45, confidence: 'medium' })

    const disco = features({ genre: 'Disco' })
    expect(disco.moods.happy).toMatchObject({ strength: 0.45, confidence: 'medium' })
    expect(disco.moods.happy.matches[0]).toEqual({ term: 'disco', field: 'genre', kind: 'association' })

    const ambient = features({ genre: 'Ambient' })
    expect(ambient.moods.calm).toMatchObject({ strength: 0.45, confidence: 'medium' })
    const chillout = features({ title: 'Chillout' })
    expect(chillout.moods.calm).toMatchObject({ strength: 0.45, confidence: 'medium' })

    const conflict = features({ title: 'Calm Techno' })
    expect(conflict.moods.calm).toMatchObject({ strength: 1, confidence: 'high' })
    expect(conflict.moods.energetic).toMatchObject({ strength: 0.45, confidence: 'medium' })
    expect(conflict.moods.calm.strength).toBeGreaterThan(conflict.moods.energetic.strength)
  })

  it('keeps mood signals independent and never takes mood from the artist', () => {
    const both = features({ title: 'Happy Techno', genre: 'Disco' })
    expect(both.moods.happy.strength).toBe(1)
    expect(both.moods.energetic.strength).toBe(0.45)
    expect(both.moods.sad.strength).toBe(0)
    expect(both.moods.calm.strength).toBe(0)

    const artistOnly = features({ title: 'Untitled', artist: 'Happy Sad Calm Energetic Ambient Disco' })
    for (const mood of ['energetic', 'happy', 'calm', 'sad'] as const) {
      expect(artistOnly.moods[mood]).toEqual({ strength: 0, confidence: 'unknown', matches: [] })
    }
    expect(artistOnly.cues.dance.strength).toBe(0)
  })

  it('uses title marks for explicit mood and version notes', () => {
    expect(features({ title: 'Song (Calm Version)' }).moods.calm.strength).toBe(1)
    expect(features({ title: 'Song - Energetic Mix' }).moods.energetic.strength).toBe(1)
    expect(features({ title: 'Песня (Грустная версия)' }).moods.sad.strength).toBe(1)
    expect(features({ title: 'Песня (Calm Version)' }).language).toEqual({
      value: 'ru',
      confidence: 'low',
      source: 'title',
    })
  })

  it('keeps mood and cue marks next to feature and production credits', () => {
    expect(features({ title: 'Song - Calm Version feat. X' }).moods.calm).toMatchObject({
      strength: 1,
      confidence: 'high',
    })
    expect(features({ title: 'Song - Lo-Fi feat. X' }).cues.lofi).toMatchObject({ strength: 1 })
    expect(features({ title: 'Песня feat. X - Грустная версия' }).moods.sad).toMatchObject({
      strength: 1,
      confidence: 'high',
    })
    expect(features({ title: 'Song feat. X (Calm Version)' }).moods.calm.strength).toBe(1)
    expect(features({ title: 'Song prod. X - Happy Mix' }).moods.happy.strength).toBe(1)
  })

  it('does not match words by substring', () => {
    const cases: [string, WaveFeatureInput['title']][] = [
      ['sad', 'Saddle'],
      ['sad', 'Sadness'],
      ['happy', 'Unhappy'],
      ['happy', 'Happily'],
      ['energetic', 'Energetica'],
      ['energetic', 'Technophobia'],
      ['energetic', 'Technos'],
      ['energetic', 'Drum and Bassline'],
      ['calm', 'Calmdown'],
      ['calm', 'Calming'],
      ['happy', 'Disconnected'],
      ['calm', 'Ambiental'],
      ['sad', 'Грустить'],
      ['happy', 'Веселье'],
      ['calm', 'Чиллаут'],
      ['focus', 'Focusedness'],
      ['lofi', 'Profile'],
    ]
    for (const [moodOrCue, title] of cases) {
      const result = features({ title, genre: title })
      if (moodOrCue in result.moods) expect(result.moods[moodOrCue as keyof typeof result.moods].strength).toBe(0)
      else expect(result.cues[moodOrCue as keyof typeof result.cues]).toMatchObject({ strength: 0 })
    }
  })
})

describe('wave activity signals', () => {
  it('scores workout from energy and dance only', () => {
    const energetic = features({ title: 'Energetic' })
    expect(energetic.activities.workout.strength).toBeGreaterThan(0)
    const dance = features({ genre: 'Dance Pop' })
    expect(dance.activities.workout.strength).toBeGreaterThan(0)
    const both = features({ title: 'Energetic', genre: 'Dance' })
    expect(both.activities.workout.strength).toBe(1)
    expect(features({ title: 'Happy Calm' }).activities.workout.strength).toBe(0)
    expect(features({ title: 'Techno' }).activities.workout.strength).toBeGreaterThan(0)
  })

  it('scores sleep from calm, ambient and lullaby, penalized by high energy', () => {
    const lullaby = features({ title: 'Lullaby' })
    expect(lullaby.activities.sleep.strength).toBeGreaterThan(0)
    const withTechno = features({ title: 'Techno Lullaby' })
    expect(withTechno.activities.sleep.strength).toBeLessThan(lullaby.activities.sleep.strength)
    const withEnergetic = features({ title: 'Energetic Lullaby' })
    expect(withEnergetic.activities.sleep.strength).toBeLessThan(lullaby.activities.sleep.strength)
    const ambient = features({ title: 'Ambient Lullaby' })
    expect(ambient.activities.sleep.strength).toBeGreaterThanOrEqual(lullaby.activities.sleep.strength)
    expect(features({ title: 'Колыбельная' }).activities.sleep.strength).toBeGreaterThan(0)
    expect(features({ title: 'Dance Techno' }).activities.sleep.strength).toBe(0)
  })

  it('scores work from focus, lo-fi and calm instrumental music', () => {
    const focus = features({ title: 'Focus' })
    expect(focus.activities.work.strength).toBeGreaterThan(0)
    const lofi = features({ title: 'Lo-Fi' })
    expect(lofi.activities.work.strength).toBeGreaterThan(0)
    const focusLofi = features({ title: 'Focus Lo-Fi' })
    expect(focusLofi.activities.work.strength).toBeGreaterThan(focus.activities.work.strength)
    const calmInstrumental = features({ title: 'Спокойная инструментальная музыка' })
    expect(calmInstrumental.language.value).toBe('instrumental')
    expect(calmInstrumental.activities.work.strength).toBeGreaterThan(0)
    const calmOnly = features({ title: 'Calm' })
    expect(calmOnly.activities.work.strength).toBe(0)
    const energeticInstrumental = features({ title: 'Energetic Instrumental' })
    expect(energeticInstrumental.activities.work.strength).toBe(0)
    expect(features({ title: 'Techno Dance' }).activities.work.strength).toBe(0)
  })

  it('never invents tempo or a BPM field', () => {
    const result = features({ title: 'Techno 128 BPM (120 BPM Remastered)', genre: 'Dance' })
    expect(Object.keys(result).sort()).toEqual(['activities', 'cues', 'language', 'moods'])
    expect(JSON.stringify(result).toLowerCase()).not.toContain('bpm')
    expect(result.moods.energetic.strength).toBe(0.45)
    expect(result.cues.dance.strength).toBe(1)
  })
})

describe('wave language features', () => {
  it('puts explicit instrumental or a version mark before any title or lyric language', () => {
    const russianTitle = features({ title: 'Русская песня', instrumental: true })
    expect(russianTitle.language).toEqual({
      value: 'instrumental',
      confidence: 'high',
      source: 'explicit-instrumental',
    })
    expect(features({ title: 'Песня (Instrumental)' }).language).toEqual({
      value: 'instrumental',
      confidence: 'high',
      source: 'version-mark',
    })
    expect(features({ title: 'Песня (Без слов)' }).language).toEqual({
      value: 'instrumental',
      confidence: 'high',
      source: 'version-mark',
    })
    expect(features({ title: 'Русская песня', genre: 'Instrumental' }).language.value).toBe('instrumental')
    for (const title of [
      'Song - Instrumental feat. X',
      'Song feat. X - Instrumental',
      'Song feat. X (Instrumental)',
      'Песня - Без слов feat. X',
      'Песня feat. X - Без слов',
      'Песня feat. X (Без слов)',
    ]) {
      const result = features({ title })
      expect(result.language).toEqual({
        value: 'instrumental',
        confidence: 'high',
        source: 'version-mark',
      })
      expect(result.cues.instrumental).toBe(true)
    }
    expect(features({ title: 'Русская песня', lyrics: { text: longRussian, instrumental: true } }).language).toEqual({
      value: 'instrumental',
      confidence: 'high',
      source: 'explicit-instrumental',
    })
    expect(features({ title: 'Русская песня', instrumental: true }).cues.instrumental).toBe(true)
  })

  it('uses long unambiguous lyrics before the weak title script', () => {
    const fromRussianLyrics = features({ title: 'Song', lyrics: longRussian })
    expect(fromRussianLyrics.language).toEqual({ value: 'ru', confidence: 'high', source: 'lyrics' })
    const fromEnglishLyrics = features({ title: 'Песня', lyrics: longEnglish })
    expect(fromEnglishLyrics.language).toEqual({ value: 'foreign', confidence: 'high', source: 'lyrics' })
    const fromLines = features({
      lyrics: { lines: [{ text: 'Под небом звёздным мы идём вдвоём и тихо светит нам луна' }] },
    })
    expect(fromLines.language).toEqual({ value: 'ru', confidence: 'high', source: 'lyrics' })
  })

  it('recognizes foreign languages beyond English and distinguishes non-Russian Cyrillic', () => {
    const french = features({
      lyrics: { text: 'Tous les matins je me réveille avec le soleil dans les yeux et la joie au cœur' },
    })
    expect(french.language).toEqual({ value: 'foreign', confidence: 'high', source: 'lyrics' })
    const japanese = features({
      lyrics: { text: '君の名前を呼んでいる 風が吹いても ずっと忘れない いつまでもそばにいて' },
    })
    expect(japanese.language.value).toBe('foreign')
    const greek = features({
      lyrics: { text: 'Καλημέρα σε όλους τους φίλους μας σήμερα το πρωί με χαρά και ηρεμία' },
    })
    expect(greek.language.value).toBe('foreign')
    const ukrainian = features({
      lyrics: { text: 'Привіт, як справи? Сьогодні гарна погода, і ми йдемо гуляти разом з друзями' },
    })
    expect(ukrainian.language.value).toBe('foreign')
  })

  it('does not let short, mixed or ambiguous lyrics prove a language', () => {
    expect(features({ lyrics: 'Привет мир' }).language.value).toBe('unknown')
    const mixed = [
      'Привет мой друг, как дела сегодня, мы идём гулять',
      'Hello my friend, how are you doing tonight, we are dancing now',
    ].join('\n')
    expect(features({ lyrics: mixed }).language.value).toBe('unknown')
    expect(features({ title: 'Песня', lyrics: mixed }).language).toEqual({
      value: 'ru',
      confidence: 'low',
      source: 'title',
    })
    const shortWithTitle = features({ title: 'Song', lyrics: 'Привет' })
    expect(shortWithTitle.language).toEqual({ value: 'foreign', confidence: 'low', source: 'title' })
  })

  it('uses the title script only as a weak fallback and strips technical marks first', () => {
    expect(features({ title: 'Песня' }).language).toEqual({ value: 'ru', confidence: 'low', source: 'title' })
    expect(features({ title: 'Song' }).language).toEqual({ value: 'foreign', confidence: 'low', source: 'title' })
    expect(features({ title: 'Песня (Official Video) [HD]' }).language).toEqual({
      value: 'ru',
      confidence: 'low',
      source: 'title',
    })
    expect(features({ title: 'Песня (Remastered 2011)' }).language.value).toBe('ru')
    expect(features({ title: 'Песня feat. Some Artist' }).language.value).toBe('ru')
    expect(features({ title: 'Песня - Official Audio' }).language.value).toBe('ru')
    expect(features({ title: 'Песня 2' }).language.value).toBe('ru')
    expect(features({ title: 'Песня (Radio Edit)' }).language.value).toBe('ru')
    expect(features({ title: 'Песня (Song)' }).language.value).toBe('unknown')
    expect(features({ title: 'Моя песня / My Song' }).language.value).toBe('unknown')
    expect(features({ title: 'Песня (Calm Version)' }).language.value).toBe('ru')
    expect(features({ title: '12345' }).language.value).toBe('unknown')
    expect(features({ title: '---' }).language.value).toBe('unknown')
  })

  it('keeps missing lyrics neutral and ignores a Latin-only artist', () => {
    expect(features({ title: 'Песня' }).language).toEqual({ value: 'ru', confidence: 'low', source: 'title' })
    expect(features({ title: 'Song' }).language).toEqual({ value: 'foreign', confidence: 'low', source: 'title' })
    expect(features({ artist: 'Radiohead' }).language).toEqual({
      value: 'unknown',
      confidence: 'unknown',
      source: 'none',
    })
    expect(features({ title: 'Песня', artist: 'Radiohead' }).language.value).toBe('ru')
    expect(features({ artist: 'Radiohead' }).cues.instrumental).toBe(false)
    expect(features({ lyrics: '[ar:Artist]\n[00:01.00]' }).language.value).toBe('unknown')
  })

  it('strips lyric metadata and timestamps before counting scripts', () => {
    const result = features({ lyrics: { text: longRussian } })
    expect(result.language).toEqual({ value: 'ru', confidence: 'high', source: 'lyrics' })
  })
})

describe('wave features edge cases', () => {
  it('returns neutral features for empty, missing and whitespace fields', () => {
    for (const input of [{}, { title: null, genre: null, artist: null }, { title: '   ', genre: '', artist: '  ' }]) {
      const result = features(input)
      expect(result.language).toEqual({ value: 'unknown', confidence: 'unknown', source: 'none' })
      expect(result.cues.instrumental).toBe(false)
      for (const mood of ['energetic', 'happy', 'calm', 'sad'] as const) {
        expect(result.moods[mood]).toEqual({ strength: 0, confidence: 'unknown', matches: [] })
      }
      for (const activity of ['workout', 'sleep', 'work'] as const) {
        expect(result.activities[activity]).toEqual({ strength: 0, confidence: 'unknown', matches: [] })
      }
    }
  })

  it('reads genre separators and ignores the stock unknown genre placeholder', () => {
    const result = features({ genre: 'Electronic / DnB; Dance' })
    expect(result.moods.energetic.strength).toBe(0.45)
    expect(result.cues.dance.strength).toBe(1)
    expect(result.activities.workout.strength).toBeGreaterThan(0)
    expect(features({ genre: 'unknown_style' }).moods.energetic.strength).toBe(0)
  })

  it('does not let technical title notes create mood or language noise', () => {
    const result = features({ title: 'Песня (Official Lyric Video) [4K]' })
    expect(result.moods).toEqual({
      energetic: { strength: 0, confidence: 'unknown', matches: [] },
      happy: { strength: 0, confidence: 'unknown', matches: [] },
      calm: { strength: 0, confidence: 'unknown', matches: [] },
      sad: { strength: 0, confidence: 'unknown', matches: [] },
    })
    expect(result.language.value).toBe('ru')
    expect(features({ title: '(Audio)' }).language.value).toBe('unknown')
  })
})
