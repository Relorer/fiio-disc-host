/**
 * Features for My wave built from the Wave classifier results.
 *
 * This module never derives mood, activity or language from a title, genre,
 * version mark or artist name. A label classifier (AST) and a language
 * classifier (LID, from lyrics text or audio) produce compact results; here
 * they become the small axis shape the tuner reads. Text language comes before
 * audio language, and a confident instrumental track is kept as its own fact,
 * separate from an unknown language. Pure and offline: no Vue, storage,
 * network or I/O.
 */
import {
  AST_ACTIVITY_GROUPS,
  AST_CLASS_LABELS,
  AST_MOOD_GROUPS,
  AST_MUSIC_LABEL_IDS,
  AST_STYLE_LABEL_IDS,
  AST_VOCAL_LABEL_IDS,
  WAVE_CLASSIFIER_THRESHOLDS,
  WAVE_LID_RULES,
  buildWaveClassifierSignals,
  type WaveClassifierEvidence,
  type WaveClassifierLanguage,
  type WaveClassifierSignal,
  type WaveClassifierSignals,
  type WaveClassifierSignalsInput,
  type WaveClassifierStyle,
  type WaveLidAdapterId,
} from './waveClassifiers'

export type WaveMoodKey = 'energetic' | 'happy' | 'calm' | 'sad'
export type WaveActivityKey = 'workout' | 'sleep' | 'work'
export type WaveLanguageValue = 'ru' | 'foreign' | 'instrumental' | 'unknown'
export type WaveConfidence = 'high' | 'medium' | 'low' | 'unknown'

export interface WaveSignal {
  /** Independent strength from 0 (no evidence) to 1. */
  strength: number
  confidence: WaveConfidence
  evidence: readonly WaveClassifierEvidence[]
}

export interface WaveLanguageFeature {
  value: WaveLanguageValue
  confidence: WaveConfidence
  /** Text wins over audio; instrumental is only a confident audio result. */
  source: 'text' | 'audio' | 'instrumental' | 'none'
  code?: string
  adapter?: WaveLidAdapterId
}

export interface WaveFeatures {
  moods: Record<WaveMoodKey, WaveSignal>
  activities: Record<WaveActivityKey, WaveSignal>
  language: WaveLanguageFeature
  /** A confident audio instrumental result (two non-adjacent music-only windows). */
  instrumental: boolean
  vocal: boolean
  silence: boolean
  uncertain: boolean
  styles: readonly WaveClassifierStyle[]
  windows: { ast: number; lid: number }
}

const MOOD_KEYS: readonly WaveMoodKey[] = ['energetic', 'happy', 'calm', 'sad']
const ACTIVITY_KEYS: readonly WaveActivityKey[] = ['workout', 'sleep', 'work']

const emptySignal = (): WaveSignal => ({ strength: 0, confidence: 'unknown', evidence: [] })

/** Neutral features for a track without classifier results: every axis absent. */
export function neutralWaveFeatures(): WaveFeatures {
  return {
    moods: {
      energetic: emptySignal(),
      happy: emptySignal(),
      calm: emptySignal(),
      sad: emptySignal(),
    },
    activities: {
      workout: emptySignal(),
      sleep: emptySignal(),
      work: emptySignal(),
    },
    language: { value: 'unknown', confidence: 'unknown', source: 'none' },
    instrumental: false,
    vocal: false,
    silence: false,
    uncertain: false,
    styles: [],
    windows: { ast: 0, lid: 0 },
  }
}

function copySignal(signal: WaveClassifierSignal): WaveSignal {
  return {
    strength: signal.strength,
    confidence: signal.confidence,
    evidence: signal.evidence.map((item) => ({ ...item })),
  }
}

function copyLanguage(language: WaveClassifierLanguage): WaveLanguageFeature {
  return {
    value: language.value,
    confidence: language.confidence,
    source: language.source,
    ...(language.code !== undefined ? { code: language.code } : {}),
    ...(language.adapter !== undefined ? { adapter: language.adapter } : {}),
  }
}

/** Turns the classifier signal bundle into the tuner's feature shape. */
export function waveFeaturesFromSignals(signals: WaveClassifierSignals): WaveFeatures {
  const moods = {} as Record<WaveMoodKey, WaveSignal>
  for (const mood of MOOD_KEYS) moods[mood] = copySignal(signals.moods[mood])
  const activities = {} as Record<WaveActivityKey, WaveSignal>
  for (const activity of ACTIVITY_KEYS) activities[activity] = copySignal(signals.activities[activity])
  return {
    moods,
    activities,
    language: copyLanguage(signals.language),
    instrumental: signals.instrumental,
    vocal: signals.vocal,
    silence: signals.silence,
    uncertain: signals.uncertain && signals.windows.ast > 0,
    styles: signals.styles.map((style) => ({ ...style })),
    windows: { ...signals.windows },
  }
}

/**
 * Features directly from compact audio windows and optional lyric text:
 * text language beats audio LID, a confident instrumental result is separate,
 * and every absent axis stays unknown.
 */
export function buildWaveFeatures(input: WaveClassifierSignalsInput): WaveFeatures {
  return waveFeaturesFromSignals(buildWaveClassifierSignals(input))
}

/** One stored index result with scores already dequantized to 0..1. */
export interface WaveStoredResult {
  state: 'ok' | 'unknown'
  labels: readonly (readonly [number, number])[]
  source?: 'audio' | 'lyrics'
  windows?: number
  extra?: Record<string, unknown>
}

export interface WaveStoredFeatureInput {
  ast?: WaveStoredResult | null
  lid?: (WaveStoredResult & { adapter: WaveLidAdapterId }) | null
  /** Lyric check state of the same file signature; 'absent' means no usable text. */
  lyricsState?: 'absent' | 'ambiguous' | 'confident'
}

function scoreMap(labels: readonly (readonly [number, number])[]): Map<number, number> {
  const scores = new Map<number, number>()
  for (const [id, score] of labels) {
    if (!Number.isFinite(score) || score <= 0) continue
    scores.set(id, Math.min(1, Math.max(scores.get(id) ?? 0, score)))
  }
  return scores
}

function thresholdConfidence(strength: number): WaveConfidence {
  const T = WAVE_CLASSIFIER_THRESHOLDS
  if (strength >= T.signalHigh) return 'high'
  if (strength >= T.signalMedium) return 'medium'
  if (strength >= T.signalLow) return 'low'
  return 'unknown'
}

function evidenceFromScores(
  ids: readonly number[],
  scores: ReadonlyMap<number, number>,
  kind: WaveClassifierEvidence['kind'],
): WaveClassifierEvidence[] {
  const evidence: WaveClassifierEvidence[] = []
  for (const id of ids) {
    const score = scores.get(id) ?? 0
    if (score <= 0) continue
    evidence.push({
      label: labelName(id),
      score: Math.round(score * 10_000) / 10_000,
      kind,
    })
  }
  return evidence.sort((a, b) => b.score - a.score)
}

function labelName(id: number): string {
  return AST_CLASS_LABELS[id] ?? `label:${id}`
}

function signalFromScores(
  ids: readonly number[],
  scores: ReadonlyMap<number, number>,
  kind: WaveClassifierEvidence['kind'],
  strength?: number,
): WaveSignal {
  const value =
    strength ??
    ids.reduce((max, id) => {
      const score = scores.get(id) ?? 0
      return score > max ? score : max
    }, 0)
  if (value < WAVE_CLASSIFIER_THRESHOLDS.signalLow) return emptySignal()
  return {
    strength: Math.round(value * 1000) / 1000,
    confidence: thresholdConfidence(value),
    evidence: evidenceFromScores(ids, scores, kind),
  }
}

function maxScore(scores: ReadonlyMap<number, number>, ids: readonly number[]): number {
  let max = 0
  for (const id of ids) {
    const score = scores.get(id) ?? 0
    if (score > max) max = score
  }
  return max
}

/** Language from one stored LID result; text-derived results win over audio. */
function languageFromStored(
  lid: (WaveStoredResult & { adapter: WaveLidAdapterId }) | null | undefined,
): WaveLanguageFeature | null {
  if (!lid) return null
  if (lid.state !== 'ok' || !lid.labels.length) return null
  const [labelId, score] = lid.labels[0] ?? [0, 0]
  const rule = WAVE_LID_RULES[lid.adapter]
  if (lid.source === 'lyrics') {
    const extraLanguage = lid.extra?.language
    if (extraLanguage === 'ru' || extraLanguage === 'foreign') {
      const code = typeof lid.extra?.code === 'string' ? lid.extra.code : undefined
      return { value: extraLanguage, confidence: 'high', source: 'text', ...(code ? { code } : {}) }
    }
    if (score < rule.score) return null
    const code = rule.codes[labelId] ?? ''
    if (!code) return null
    return { value: code === rule.russianCode ? 'ru' : 'foreign', confidence: 'high', source: 'text', code }
  }
  const second = lid.labels[1]?.[1] ?? 0
  if (score < rule.score || score - second < rule.margin) return null
  if ((lid.windows ?? 0) < rule.agreeingWindows) return null
  const code = rule.codes[labelId] ?? ''
  if (!code) return null
  return {
    value: code === rule.russianCode ? 'ru' : 'foreign',
    confidence: 'high',
    source: 'audio',
    code,
    adapter: lid.adapter,
  }
}

/**
 * Features from results stored in the Wave index (already averaged per track).
 * Missing results or unknown labels produce neutral axes; nothing is inferred
 * from the file name, title, genre tag or artist.
 */
export function waveFeaturesFromSummary(input: WaveStoredFeatureInput): WaveFeatures {
  const features = neutralWaveFeatures()
  const ast = input.ast && input.ast.state === 'ok' ? input.ast : null
  if (!ast) {
    const language = languageFromStored(input.lid)
    if (language) features.language = language
    features.windows.lid = input.lid?.windows ?? 0
    return features
  }
  const scores = scoreMap(ast.labels)
  const T = WAVE_CLASSIFIER_THRESHOLDS
  const silence = (scores.get(500) ?? 0) >= T.astSilence || ast.labels.length === 0
  const maxVocal = maxScore(scores, AST_VOCAL_LABEL_IDS)
  const musicConfident = maxScore(scores, AST_MUSIC_LABEL_IDS) >= T.astMusic
  const windows = ast.windows ?? 0
  const storedVocalWindows = Array.isArray(ast.extra?.vocalWindows) ? ast.extra.vocalWindows.length : null
  // Stored results are averaged across windows; two or more windows with
  // confident music and low vocal everywhere are the confident instrumental.
  const instrumental =
    !silence &&
    musicConfident &&
    maxVocal <= T.astVocalLow &&
    (storedVocalWindows === null || storedVocalWindows === 0) &&
    windows >= 2
  const vocal = !silence && !instrumental && (maxVocal >= T.astVocalHigh || (storedVocalWindows ?? 0) > 0)

  features.silence = silence
  features.instrumental = instrumental
  features.vocal = vocal
  features.windows = { ast: windows, lid: input.lid?.windows ?? 0 }

  if (!silence) {
    for (const mood of MOOD_KEYS) {
      features.moods[mood] = signalFromScores(AST_MOOD_GROUPS[mood], scores, 'mood')
    }
    const workoutIds = [...AST_ACTIVITY_GROUPS.workout.primary, ...(AST_ACTIVITY_GROUPS.workout.secondary ?? [])]
    const dance = maxScore(scores, AST_ACTIVITY_GROUPS.workout.primary)
    const energy = maxScore(scores, AST_ACTIVITY_GROUPS.workout.secondary ?? [])
    features.activities.workout = signalFromScores(workoutIds, scores, 'activity', Math.min(1, Math.max(dance, energy)))

    const sleepIds = [...AST_ACTIVITY_GROUPS.sleep.primary, ...(AST_ACTIVITY_GROUPS.sleep.secondary ?? [])]
    const lullaby = maxScore(scores, AST_ACTIVITY_GROUPS.sleep.primary)
    const calmForSleep = maxScore(scores, AST_ACTIVITY_GROUPS.sleep.secondary ?? [])
    const sleepStrength = Math.min(1, Math.max(0, Math.max(lullaby, 0.7 * calmForSleep) - 0.5 * energy))
    features.activities.sleep = signalFromScores(sleepIds, scores, 'activity', sleepStrength)

    const workIds = AST_ACTIVITY_GROUPS.work.secondary ?? []
    const calmForWork = maxScore(scores, workIds)
    const workStrength = vocal || !musicConfident ? 0 : calmForWork * 0.9
    features.activities.work = signalFromScores(workIds, scores, 'activity', workStrength)

    features.styles = AST_STYLE_LABEL_IDS.map((id) => ({ id, score: scores.get(id) ?? 0 }))
      .filter((style) => style.score > 0)
      .sort((a, b) => b.score - a.score || a.id - b.id)
      .slice(0, 3)
      .map((style) => ({
        id: style.id,
        label: labelName(style.id),
        score: Math.round(style.score * 10_000) / 10_000,
      }))
  }

  const textLanguage = input.lid?.source === 'lyrics' ? languageFromStored(input.lid) : null
  const audioLanguage = input.lid && input.lid.source !== 'lyrics' ? languageFromStored(input.lid) : null
  if (textLanguage) {
    features.language = textLanguage
  } else if (input.lyricsState === 'ambiguous') {
    features.language = { value: 'unknown', confidence: 'unknown', source: 'none' }
  } else if (instrumental) {
    features.language = { value: 'instrumental', confidence: 'high', source: 'instrumental' }
  } else if (vocal && audioLanguage) {
    features.language = audioLanguage
  } else if (input.lyricsState === 'confident' && input.lid?.source === 'lyrics') {
    const language = languageFromStored(input.lid)
    if (language) features.language = language
  }
  features.uncertain = !silence && !instrumental && !vocal && input.lyricsState !== 'confident'
  return features
}
