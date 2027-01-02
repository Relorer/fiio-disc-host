import { describe, expect, it } from 'vitest'
import {
  buildWaveFeatures,
  neutralWaveFeatures,
  waveFeaturesFromSummary,
  type WaveFeatures,
} from '../../src/domain/waveFeatures'
import { waveAdapter, type WaveCompactResult } from '../../src/domain/waveClassifiers'

const RUSSIAN_TEXT = [
  '[ar:Some Artist]',
  '[00:01.00]Я помню чудное мгновенье: передо мной явилась ты,',
  '[00:05.50]Как мимолётное виденье, как гений чистой красоты.',
  '[00:09.00]В томленьях грусти безнадежной, в тревогах шумной суеты.',
].join('\n')

const ENGLISH_TEXT = [
  'We are walking home beneath the quiet morning sky',
  'Every street is waking up and every bird is flying high',
  'Tell me once again the words you whispered in the night',
].join('\n')

const astWindow = (window: number, labels: Record<number, number>): WaveCompactResult => {
  const descriptor = waveAdapter('ast-audioset')
  const top = Object.entries(labels)
    .map(([id, score]) => [Number(id), score] as const)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, 12)
  return {
    adapter: 'ast-audioset',
    modelRevision: descriptor.modelRevision,
    processorRevision: descriptor.processorRevision,
    adapterRevision: descriptor.adapterRevision,
    dtype: descriptor.dtype,
    window,
    labels: top,
  }
}

const lidWindow = (
  adapter: 'mms-lid' | 'voxlingua-lid',
  window: number,
  labelId: number,
  score: number,
  second = 0.01,
): WaveCompactResult => {
  const descriptor = waveAdapter(adapter)
  return {
    adapter,
    modelRevision: descriptor.modelRevision,
    processorRevision: descriptor.processorRevision,
    adapterRevision: descriptor.adapterRevision,
    dtype: descriptor.dtype,
    window,
    labels: [
      [labelId, score],
      [labelId === 0 ? 1 : 0, second],
    ],
  }
}

const neutral = (): WaveFeatures => neutralWaveFeatures()

describe('wave features from classifier results', () => {
  it('returns neutral features when no classifier results are present', () => {
    const features = buildWaveFeatures({ ast: [] })
    expect(features).toEqual(neutral())
    expect(features.language).toEqual({ value: 'unknown', confidence: 'unknown', source: 'none' })
    expect(features.instrumental).toBe(false)
    for (const signal of Object.values(features.moods))
      expect(signal).toEqual({ strength: 0, confidence: 'unknown', evidence: [] })
    for (const signal of Object.values(features.activities))
      expect(signal).toEqual({ strength: 0, confidence: 'unknown', evidence: [] })
  })

  it('maps AST mood and activity labels to high confidence signals', () => {
    const happy = buildWaveFeatures({
      ast: [astWindow(0, { 137: 0.8, 276: 0.62, 274: 0.5, 245: 0.4 })],
    })
    expect(happy.moods.happy).toMatchObject({ strength: 0.62, confidence: 'high' })
    expect(happy.moods.happy.evidence[0]).toMatchObject({ label: 'Happy music', score: 0.62, kind: 'mood' })
    expect(happy.moods.sad.strength).toBe(0)
    expect(happy.activities.workout).toMatchObject({ strength: 0.5, confidence: 'high' })

    const calm = buildWaveFeatures({
      ast: [astWindow(0, { 137: 0.8, 279: 0.55, 246: 0.4, 271: 0.6 })],
    })
    expect(calm.moods.calm).toMatchObject({ strength: 0.55, confidence: 'high' })
    expect(calm.activities.sleep.strength).toBeGreaterThan(0.5)
    expect(calm.activities.work.strength).toBeGreaterThan(0)
  })

  it('keeps medium and low scores distinct from confident matches', () => {
    const medium = buildWaveFeatures({ ast: [astWindow(0, { 137: 0.8, 278: 0.25 })] })
    expect(medium.moods.sad).toMatchObject({ strength: 0.25, confidence: 'medium' })
    const low = buildWaveFeatures({ ast: [astWindow(0, { 137: 0.8, 280: 0.14 })] })
    expect(low.moods.energetic).toMatchObject({ strength: 0.14, confidence: 'low' })
    const unknown = buildWaveFeatures({ ast: [astWindow(0, { 137: 0.8, 280: 0.05 })] })
    expect(unknown.moods.energetic).toEqual({ strength: 0, confidence: 'unknown', evidence: [] })
  })

  it('never derives mood, activity or language from title, genre, version or artist', () => {
    // Only classifier results are inputs: a track named "Calm Happy Sad Energetic"
    // with genre "Techno / Ambient / Instrumental" still has neutral axes.
    const silent = buildWaveFeatures({ ast: [], lyrics: null })
    expect(silent.moods.energetic.strength).toBe(0)
    expect(silent.moods.calm.strength).toBe(0)
    expect(silent.language.value).toBe('unknown')
    expect(silent.instrumental).toBe(false)
  })
})

describe('wave language features from text and audio', () => {
  const vocalWindows = [
    astWindow(0, { 0: 0.8, 137: 0.4 }),
    astWindow(1, { 0: 0.75, 137: 0.35 }),
    astWindow(2, { 0: 0.7, 137: 0.3 }),
  ]

  it('puts confident lyric text above audio language', () => {
    const features = buildWaveFeatures({
      ast: vocalWindows,
      lid: [lidWindow('mms-lid', 0, 2, 0.99), lidWindow('mms-lid', 1, 2, 0.98), lidWindow('mms-lid', 2, 2, 0.97)],
      lyrics: RUSSIAN_TEXT,
    })
    expect(features.language).toMatchObject({ value: 'ru', confidence: 'high', source: 'text' })
    expect(features.windows).toEqual({ ast: 3, lid: 0 })
  })

  it('uses audio LID only when lyric text is absent', () => {
    const features = buildWaveFeatures({
      ast: vocalWindows,
      lid: [lidWindow('mms-lid', 0, 26, 0.99), lidWindow('mms-lid', 1, 26, 0.98), lidWindow('mms-lid', 2, 26, 0.97)],
      lyrics: null,
    })
    expect(features.language).toMatchObject({
      value: 'ru',
      confidence: 'high',
      source: 'audio',
      code: 'rus',
      adapter: 'mms-lid',
    })
    expect(features.activities.work.strength).toBe(0)
  })

  it('keeps ambiguous lyrics unknown instead of falling back to evidence noise', () => {
    const features = buildWaveFeatures({
      ast: vocalWindows,
      lid: [lidWindow('mms-lid', 0, 2, 0.99), lidWindow('mms-lid', 1, 2, 0.98)],
      lyrics: 'Привет, как дела?',
    })
    expect(features.language).toEqual({ value: 'unknown', confidence: 'unknown', source: 'none' })
  })

  it('keeps a confident instrumental separate and requires non-adjacent music windows', () => {
    const instrumental = buildWaveFeatures({
      ast: [astWindow(0, { 137: 0.7, 219: 0.2 }), astWindow(2, { 137: 0.7, 219: 0.2 })],
    })
    expect(instrumental.instrumental).toBe(true)
    expect(instrumental.language).toEqual({ value: 'instrumental', confidence: 'high', source: 'instrumental' })

    const adjacent = buildWaveFeatures({
      ast: [astWindow(0, { 137: 0.7 }), astWindow(1, { 137: 0.7 })],
    })
    expect(adjacent.instrumental).toBe(false)
    expect(adjacent.language).toEqual({ value: 'unknown', confidence: 'unknown', source: 'none' })

    const withVocal = buildWaveFeatures({
      ast: [astWindow(0, { 137: 0.7 }), astWindow(1, { 0: 0.3, 137: 0.7 }), astWindow(2, { 137: 0.7 })],
    })
    expect(withVocal.instrumental).toBe(false)
  })

  it('keeps text language and the instrumental fact together when both are confident', () => {
    const features = buildWaveFeatures({
      ast: [astWindow(0, { 137: 0.7 }), astWindow(2, { 137: 0.7 })],
      lyrics: ENGLISH_TEXT,
    })
    expect(features.language).toMatchObject({ value: 'foreign', source: 'text' })
    expect(features.instrumental).toBe(true)
  })
})

describe('wave features from stored index summaries', () => {
  it('builds neutral features for missing or unknown stored results', () => {
    expect(waveFeaturesFromSummary({})).toEqual(neutral())
    expect(waveFeaturesFromSummary({ ast: { state: 'unknown', labels: [] } })).toEqual(neutral())
  })

  it('maps stored AST and LID results identically to compact results', () => {
    const stored = waveFeaturesFromSummary({
      ast: {
        state: 'ok',
        labels: [
          [137, 0.8],
          [276, 0.62],
          [0, 0.75],
        ],
        windows: 3,
      },
      lid: {
        adapter: 'mms-lid',
        state: 'ok',
        labels: [
          [26, 0.99],
          [37, 0.01],
        ],
        source: 'audio',
        windows: 2,
      },
      lyricsState: 'absent',
    })
    expect(stored.moods.happy).toMatchObject({ strength: 0.62, confidence: 'high' })
    expect(stored.instrumental).toBe(false)
    expect(stored.language).toMatchObject({ value: 'ru', confidence: 'high', source: 'audio', code: 'rus' })
  })

  it('prefers a stored lyric text result over audio and keeps instrumental separate', () => {
    const text = waveFeaturesFromSummary({
      ast: { state: 'ok', labels: [[137, 0.7]], windows: 3 },
      lid: {
        adapter: 'mms-lid',
        state: 'ok',
        labels: [[26, 1]],
        source: 'lyrics',
        extra: { language: 'ru', code: 'rus' },
      },
      lyricsState: 'confident',
    })
    expect(text.language).toMatchObject({ value: 'ru', confidence: 'high', source: 'text', code: 'rus' })
    expect(text.instrumental).toBe(true)

    const audioOnly = waveFeaturesFromSummary({
      ast: {
        state: 'ok',
        labels: [
          [137, 0.7],
          [0, 0.5],
        ],
        windows: 3,
      },
      lid: {
        adapter: 'mms-lid',
        state: 'ok',
        labels: [
          [26, 0.95],
          [37, 0.01],
        ],
        source: 'audio',
        windows: 2,
      },
      lyricsState: 'absent',
    })
    expect(audioOnly.instrumental).toBe(false)
    expect(audioOnly.vocal).toBe(true)
    expect(audioOnly.language).toMatchObject({ value: 'ru', source: 'audio' })
  })

  it('does not mark a single stored window or high vocal score as confident instrumental', () => {
    const oneWindow = waveFeaturesFromSummary({
      ast: { state: 'ok', labels: [[137, 0.7]], windows: 1 },
      lyricsState: 'absent',
    })
    expect(oneWindow.instrumental).toBe(false)
    expect(oneWindow.language.value).toBe('unknown')

    const highVocal = waveFeaturesFromSummary({
      ast: {
        state: 'ok',
        labels: [
          [137, 0.7],
          [0, 0.4],
        ],
        windows: 3,
      },
      lyricsState: 'absent',
    })
    expect(highVocal.instrumental).toBe(false)
  })
})
