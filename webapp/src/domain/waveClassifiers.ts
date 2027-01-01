/**
 * Wave classifiers: the pinned adapter registry, compact results and the pure
 * signal builder for My wave. No Vue, storage, network or runtime import here:
 * audio models are loaded lazily in lib/waveModels.ts, text language is
 * detected locally with franc. Thresholds and mappings are fixed on real AST
 * and MMS outputs (docs/wave-classifiers.md).
 */
import { francAll } from 'franc'
import type { WaveActivityKey, WaveConfidence, WaveMoodKey } from './waveFeatures'

export const WAVE_MODEL_PACKAGE_FORMAT = 'wave-model-package'
export const WAVE_MODEL_PACKAGE_VERSION = 1
/** Same-origin versioned package, placed by `scripts/prepare-wave-models.mjs`. */
export const WAVE_MODEL_PACKAGE_DIR = 'models/wave-classifiers/v1/'

export type WaveClassifierAdapterId = 'ast-audioset' | WaveLidAdapterId
export type WaveLidAdapterId = 'mms-lid' | 'voxlingua-lid'
export type WaveRuntimeKind = 'transformers' | 'onnx'
export type WaveModelDtype = 'q8' | 'fp32'

export const WAVE_LID_ADAPTERS: readonly WaveLidAdapterId[] = ['mms-lid', 'voxlingua-lid']
/** MMS-LID-126 is the default adapter (owner decision 2027-01-02); lite packages use voxlingua. */
export const DEFAULT_WAVE_LID_ADAPTER: WaveLidAdapterId = 'mms-lid'

export function isWaveLidAdapter(id: unknown): id is WaveLidAdapterId {
  return id === 'mms-lid' || id === 'voxlingua-lid'
}

export interface WaveProcessorInfo {
  samplingRate: number
  featureSize: number
  maxSeconds: number
  doNormalize: boolean
  paddingValue: number
  returnAttentionMask: boolean
}

export interface WaveAdapterDescriptor {
  id: WaveClassifierAdapterId
  runtime: WaveRuntimeKind
  adapterRevision: number
  modelRepository: string
  modelRevision: string
  processorRepository: string
  processorRevision: string
  dtype: WaveModelDtype
  /** File relative to the package weights directory: weights/<repository>/<weightsFile>. */
  weightsFile: string
  weightsBytes: number
  weightsSha256: string
  configSha256?: string
  preprocessorSha256?: string
  /** Plain ONNX exports ship their label list separately (e.g. labels.json). */
  labelsFile?: string
  labelsBytes?: number
  labelsSha256?: string
  processor: WaveProcessorInfo
  labelCount: number
  input: 'audio-window'
  /** Pure description of when the caller should run this adapter. */
  runCondition: 'every-audio-window' | 'vocal-window-without-usable-lyrics'
  license: {
    id: string
    baseModel: string
    baseRevision: string
    sourceUrl: string
    nonCommercial?: boolean
    notice?: string
  }
}

/**
 * Pinned revisions and real files from the Hugging Face repositories, checked
 * on 2027-01-01/02:
 *  - AST q8 (`model_quantized.onnx`) is 90,807,386 bytes; processor 16 kHz,
 *    ASTFeatureExtractor 1024 mel frames (10.24 s), 527 AudioSet labels.
 *  - MMS-LID-126 q8 (`model_quantized.onnx`) is 973,919,443 bytes; processor
 *    16 kHz, Wav2Vec2FeatureExtractor with attention mask, 126 labels.
 *  - VoxLingua107 ECAPA ONNX (`model.onnx`, fp32) is 85,408,466 bytes with
 *    107 labels in labels.json; SpeechBrain 60-bin log-mel frames at 16 kHz.
 * The tests and the package manifest keep the exact hashes and licenses.
 */
export const WAVE_ADAPTERS: readonly WaveAdapterDescriptor[] = [
  {
    id: 'ast-audioset',
    runtime: 'transformers',
    adapterRevision: 1,
    modelRepository: 'Xenova/ast-finetuned-audioset-10-10-0.4593',
    modelRevision: '249a1fbf0286b40e7f1ed687a8ae396997bf7dc6',
    processorRepository: 'Xenova/ast-finetuned-audioset-10-10-0.4593',
    processorRevision: '249a1fbf0286b40e7f1ed687a8ae396997bf7dc6',
    dtype: 'q8',
    weightsFile: 'onnx/model_quantized.onnx',
    weightsBytes: 90_807_386,
    weightsSha256: '807d244b58a30eaa89f0a721fb841619c696857aabe4eac93769bd0b61497f61',
    configSha256: '49d0dce922da23685787c73a874d9b1ffa97297f8cc4dc0a4e8bef219725e44d',
    preprocessorSha256: '8d04ba5a9c6fca5d39d0de2b1fd05ecf79deb589fbba279728bbebac39934231',
    processor: {
      samplingRate: 16_000,
      featureSize: 1,
      maxSeconds: 10.24,
      doNormalize: true,
      paddingValue: 0,
      returnAttentionMask: false,
    },
    labelCount: 527,
    input: 'audio-window',
    runCondition: 'every-audio-window',
    license: {
      id: 'BSD-3-Clause',
      baseModel: 'MIT/ast-finetuned-audioset-10-10-0.4593',
      baseRevision: 'f826b80d28226b62986cc218e5cec390b1096902',
      sourceUrl: 'https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593',
    },
  },
  {
    id: 'mms-lid',
    runtime: 'transformers',
    adapterRevision: 1,
    modelRepository: 'Xenova/mms-lid-126',
    modelRevision: '0a867d6b271b76c068b2ce43f7ecebb76c58205d',
    processorRepository: 'Xenova/mms-lid-126',
    processorRevision: '0a867d6b271b76c068b2ce43f7ecebb76c58205d',
    dtype: 'q8',
    weightsFile: 'onnx/model_quantized.onnx',
    weightsBytes: 973_919_443,
    weightsSha256: '91518d5d1d91b224e21a16b55692d1cec28b18d2c0956f3031ff2dc1be42a03c',
    configSha256: 'c507c43ea3921d19733540442d7921c73caa756b14c99dfb80676a62f979a22c',
    preprocessorSha256: 'a2254a5b58f72cd4de3632f8eee64f3f098b7c1402128d2f419e7d00ae13e335',
    processor: {
      samplingRate: 16_000,
      featureSize: 1,
      maxSeconds: 10,
      doNormalize: true,
      paddingValue: 0,
      returnAttentionMask: true,
    },
    labelCount: 126,
    input: 'audio-window',
    runCondition: 'vocal-window-without-usable-lyrics',
    license: {
      id: 'CC-BY-NC-4.0',
      baseModel: 'facebook/mms-lid-126',
      baseRevision: '53da6e311f3ce48f324fe335924216187e3109a4',
      sourceUrl: 'https://huggingface.co/facebook/mms-lid-126',
      nonCommercial: true,
      notice: 'CC-BY-NC-4.0: non-commercial use only',
    },
  },
  {
    id: 'voxlingua-lid',
    runtime: 'onnx',
    adapterRevision: 1,
    modelRepository: 'beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx',
    modelRevision: '746b6a8f7ec7687f637470086a401e77414bf02e',
    processorRepository: 'beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx',
    processorRevision: '746b6a8f7ec7687f637470086a401e77414bf02e',
    dtype: 'fp32',
    weightsFile: 'model.onnx',
    weightsBytes: 85_408_466,
    weightsSha256: 'f7d7a3856eec4087dc39fbf5df06ce75a978b45db6121f8afb6fad4796d1d2ed',
    labelsFile: 'labels.json',
    labelsBytes: 6_241,
    labelsSha256: 'eb1be935da64b34ad70d57077b5458019593fad0ba195fb8ec8e838f2e765f41',
    processor: {
      samplingRate: 16_000,
      featureSize: 60,
      maxSeconds: 10,
      doNormalize: true,
      paddingValue: 0,
      returnAttentionMask: false,
    },
    labelCount: 107,
    input: 'audio-window',
    runCondition: 'vocal-window-without-usable-lyrics',
    license: {
      id: 'Apache-2.0',
      baseModel: 'speechbrain/lang-id-voxlingua107-ecapa',
      baseRevision: '0253049ae131d6a4be1c4f0d8b0ff483a0f8c8e9',
      sourceUrl: 'https://huggingface.co/speechbrain/lang-id-voxlingua107-ecapa',
    },
  },
]

export function waveAdapter(id: WaveClassifierAdapterId): WaveAdapterDescriptor {
  const found = WAVE_ADAPTERS.find((adapter) => adapter.id === id)
  if (!found) throw Error(`Unknown wave classifier adapter: ${id}`)
  return found
}

export const WAVE_COMPACT_LABELS: Readonly<Record<WaveClassifierAdapterId, number>> = {
  'ast-audioset': 12,
  'mms-lid': 8,
  'voxlingua-lid': 8,
}

export type WaveCompactLabel = readonly [id: number, score: number]

/** Compact per-window result: only the strongest labels, rounded scores, no raw vectors. */
export interface WaveCompactResult {
  adapter: WaveClassifierAdapterId
  modelRevision: string
  processorRevision: string
  adapterRevision: number
  dtype: WaveModelDtype
  window: number
  labels: readonly WaveCompactLabel[]
}

export type WaveCompactValidation = { ok: true; value: WaveCompactResult } | { ok: false; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function roundScore(score: number): number {
  return Math.round(score * 10_000) / 10_000
}

/** Validates a compact result before it is cached, merged or passed to the signal builder. */
export function validateWaveCompactResult(
  value: unknown,
  expected: { adapter?: WaveClassifierAdapterId; window?: number } = {},
): WaveCompactValidation {
  if (!isRecord(value)) return { ok: false, error: 'result is not an object' }
  const id = value.adapter
  if (id !== 'ast-audioset' && id !== 'mms-lid' && id !== 'voxlingua-lid')
    return { ok: false, error: 'unknown adapter' }
  if (expected.adapter && id !== expected.adapter) return { ok: false, error: 'adapter mismatch' }
  const descriptor = waveAdapter(id)
  if (value.modelRevision !== descriptor.modelRevision) return { ok: false, error: 'model revision mismatch' }
  if (value.processorRevision !== descriptor.processorRevision)
    return { ok: false, error: 'processor revision mismatch' }
  if (value.adapterRevision !== descriptor.adapterRevision) return { ok: false, error: 'adapter revision mismatch' }
  if (value.dtype !== descriptor.dtype) return { ok: false, error: 'dtype mismatch' }
  if (!Number.isInteger(value.window) || (value.window as number) < 0) return { ok: false, error: 'invalid window' }
  if (expected.window !== undefined && value.window !== expected.window) return { ok: false, error: 'window mismatch' }
  if (!Array.isArray(value.labels)) return { ok: false, error: 'labels is not an array' }
  const labels = value.labels
  if (!labels.length || labels.length > WAVE_COMPACT_LABELS[id])
    return { ok: false, error: 'labels length out of range' }
  const seen = new Set<number>()
  let previous = 1
  for (const entry of labels) {
    if (!Array.isArray(entry) || entry.length !== 2) return { ok: false, error: 'label entry is not a pair' }
    const [labelId, score] = entry as unknown[]
    if (!Number.isInteger(labelId) || (labelId as number) < 0 || (labelId as number) >= descriptor.labelCount)
      return { ok: false, error: 'label id out of range' }
    if (!Number.isFinite(score) || (score as number) < 0 || (score as number) > 1)
      return { ok: false, error: 'label score out of range' }
    if (seen.has(labelId as number)) return { ok: false, error: 'duplicate label id' }
    if ((score as number) > previous + 1e-9) return { ok: false, error: 'labels are not sorted' }
    seen.add(labelId as number)
    previous = score as number
  }
  return { ok: true, value: value as unknown as WaveCompactResult }
}

function compactFromScores(id: WaveClassifierAdapterId, window: number, scores: readonly number[]): WaveCompactResult {
  const descriptor = waveAdapter(id)
  if (!Number.isInteger(window) || window < 0) throw Error('Compact result window must be a non-negative integer')
  if (scores.length !== descriptor.labelCount)
    throw Error(`${id}: expected ${descriptor.labelCount} logits, got ${scores.length}`)
  const top = scores
    .map((score, labelId) => ({ labelId, score: roundScore(score) }))
    .sort((a, b) => b.score - a.score || a.labelId - b.labelId)
    .slice(0, WAVE_COMPACT_LABELS[id])
    .map(({ labelId, score }) => [labelId, score] as const)
  return {
    adapter: id,
    modelRevision: descriptor.modelRevision,
    processorRevision: descriptor.processorRevision,
    adapterRevision: descriptor.adapterRevision,
    dtype: descriptor.dtype,
    window,
    labels: top,
  }
}

export function sigmoid(value: number): number {
  if (value >= 0) {
    const z = Math.exp(-value)
    return 1 / (1 + z)
  }
  const z = Math.exp(value)
  return z / (1 + z)
}

export function softmax(logits: readonly number[]): number[] {
  if (!logits.length) return []
  let max = -Infinity
  for (const value of logits) if (value > max) max = value
  const exp = logits.map((value) => Math.exp(value - max))
  let total = 0
  for (const value of exp) total += value
  return exp.map((value) => value / total)
}

/** AST is multi-label AudioSet: independent sigmoid over all 527 logits. */
export function compactAstResult(logits: ArrayLike<number>, window = 0): WaveCompactResult {
  const values = Array.from(logits, sigmoid)
  if (values.length !== waveAdapter('ast-audioset').labelCount)
    throw Error(`AST expects ${waveAdapter('ast-audioset').labelCount} logits, got ${values.length}`)
  return compactFromScores('ast-audioset', window, values)
}

/** MMS-LID is single-label language identification: softmax over the 126 languages. */
export function compactMmsResult(logits: ArrayLike<number>, window = 0): WaveCompactResult {
  const values = softmax(Array.from(logits))
  if (values.length !== waveAdapter('mms-lid').labelCount)
    throw Error(`MMS expects ${waveAdapter('mms-lid').labelCount} logits, got ${values.length}`)
  return compactFromScores('mms-lid', window, values)
}

/** VoxLingua107 ONNX already returns softmax probabilities over the 107 languages. */
export function compactVoxlinguaResult(probabilities: ArrayLike<number>, window = 0): WaveCompactResult {
  const count = waveAdapter('voxlingua-lid').labelCount
  if (probabilities.length !== count)
    throw Error(`VoxLingua expects ${count} probabilities, got ${probabilities.length}`)
  const values = Array.from(probabilities, (value) => {
    if (!Number.isFinite(value)) throw Error('VoxLingua returned a non-finite probability')
    return Math.min(1, Math.max(0, value))
  })
  return compactFromScores('voxlingua-lid', window, values)
}

/** Relevant real AudioSet label ids (from Xenova/ast-finetuned-audioset-10-10-0.4593 config.json). */
export const AST_CLASS_LABELS: Readonly<Record<number, string>> = {
  0: 'Speech',
  1: 'Male speech, man speaking',
  2: 'Female speech, woman speaking',
  3: 'Child speech, kid speaking',
  4: 'Conversation',
  5: 'Narration, monologue',
  6: 'Babbling',
  7: 'Speech synthesizer',
  8: 'Shout',
  9: 'Bellow',
  10: 'Whoop',
  11: 'Yell',
  12: 'Battle cry',
  13: 'Children shouting',
  14: 'Screaming',
  15: 'Whispering',
  27: 'Singing',
  28: 'Choir',
  29: 'Yodeling',
  30: 'Chant',
  31: 'Mantra',
  32: 'Male singing',
  33: 'Female singing',
  34: 'Child singing',
  35: 'Synthetic singing',
  36: 'Rapping',
  37: 'Humming',
  137: 'Music',
  138: 'Musical instrument',
  216: 'Pop music',
  217: 'Hip hop music',
  219: 'Rock music',
  227: 'Soul music',
  230: 'Swing music',
  233: 'Folk music',
  234: 'Middle Eastern music',
  237: 'Classical music',
  239: 'Electronic music',
  240: 'House music',
  245: 'Electronic dance music',
  246: 'Ambient music',
  247: 'Trance music',
  248: 'Music of Latin America',
  249: 'Salsa music',
  252: 'Music for children',
  253: 'New-age music',
  254: 'Vocal music',
  255: 'A capella',
  256: 'Music of Africa',
  258: 'Christian music',
  259: 'Gospel music',
  260: 'Music of Asia',
  261: 'Carnatic music',
  262: 'Music of Bollywood',
  264: 'Traditional music',
  265: 'Independent music',
  267: 'Background music',
  268: 'Theme music',
  269: 'Jingle (music)',
  270: 'Soundtrack music',
  271: 'Lullaby',
  272: 'Video game music',
  273: 'Christmas music',
  274: 'Dance music',
  275: 'Wedding music',
  276: 'Happy music',
  277: 'Funny music',
  278: 'Sad music',
  279: 'Tender music',
  280: 'Exciting music',
  281: 'Angry music',
  282: 'Scary music',
  500: 'Silence',
}

export const AST_VOCAL_LABEL_IDS: readonly number[] = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 254, 255,
]

export const AST_STYLE_LABEL_IDS: readonly number[] = [
  216, 217, 219, 227, 230, 233, 234, 237, 239, 240, 245, 246, 247, 248, 249, 252, 253, 254, 256, 258, 259, 260, 261,
  262, 264, 265, 267, 268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281, 282,
]

export const AST_MUSIC_LABEL_IDS: readonly number[] = [137, ...AST_STYLE_LABEL_IDS]

export const AST_MOOD_GROUPS: Readonly<Record<WaveMoodKey, readonly number[]>> = {
  happy: [276],
  sad: [278],
  energetic: [280],
  calm: [279, 246, 253],
}

export const AST_ACTIVITY_GROUPS: Readonly<
  Record<WaveActivityKey, { readonly primary: readonly number[]; readonly secondary?: readonly number[] }>
> = {
  workout: { primary: [274, 245], secondary: [280] },
  sleep: { primary: [271], secondary: [279, 246, 253] },
  work: { primary: [], secondary: [279, 246, 253] },
}

export const AST_SILENCE_LABEL_ID = 500
export const MMS_RUS_LABEL_ID = 26

/** MMS-LID-126 labels in config.json order (126 entries). */
export const MMS_LANGUAGE_CODES: readonly string[] = [
  'ara',
  'cmn',
  'eng',
  'spa',
  'fra',
  'mlg',
  'swe',
  'por',
  'vie',
  'ful',
  'sun',
  'asm',
  'ben',
  'zlm',
  'kor',
  'ind',
  'hin',
  'tuk',
  'urd',
  'aze',
  'slv',
  'mon',
  'hau',
  'tel',
  'swh',
  'bod',
  'rus',
  'tur',
  'heb',
  'mar',
  'som',
  'tgl',
  'tat',
  'tha',
  'cat',
  'ron',
  'mal',
  'bel',
  'pol',
  'yor',
  'nld',
  'bul',
  'hat',
  'afr',
  'isl',
  'amh',
  'tam',
  'hun',
  'hrv',
  'lit',
  'cym',
  'fas',
  'mkd',
  'ell',
  'bos',
  'deu',
  'sqi',
  'jav',
  'nob',
  'uzb',
  'snd',
  'lat',
  'nya',
  'grn',
  'mya',
  'orm',
  'lin',
  'hye',
  'yue',
  'pan',
  'jpn',
  'kaz',
  'npi',
  'kat',
  'guj',
  'kan',
  'tgk',
  'ukr',
  'ces',
  'lav',
  'bak',
  'khm',
  'fao',
  'glg',
  'ltz',
  'lao',
  'mlt',
  'sin',
  'sna',
  'ita',
  'srp',
  'mri',
  'nno',
  'pus',
  'eus',
  'ory',
  'lug',
  'bre',
  'luo',
  'slk',
  'fin',
  'dan',
  'yid',
  'est',
  'ceb',
  'war',
  'san',
  'kir',
  'oci',
  'wol',
  'haw',
  'kam',
  'umb',
  'xho',
  'epo',
  'zul',
  'ibo',
  'abk',
  'ckb',
  'nso',
  'gle',
  'kea',
  'ast',
  'sco',
  'glv',
  'ina',
]

/** VoxLingua107 language codes in labels.json order (107 entries; old codes ru/en/iw/jw). */
export const VOXLINGUA_LANGUAGE_CODES: readonly string[] = [
  'ab',
  'af',
  'am',
  'ar',
  'as',
  'az',
  'ba',
  'be',
  'bg',
  'bn',
  'bo',
  'br',
  'bs',
  'ca',
  'ceb',
  'cs',
  'cy',
  'da',
  'de',
  'el',
  'en',
  'eo',
  'es',
  'et',
  'eu',
  'fa',
  'fi',
  'fo',
  'fr',
  'gl',
  'gn',
  'gu',
  'gv',
  'ha',
  'haw',
  'hi',
  'hr',
  'ht',
  'hu',
  'hy',
  'ia',
  'id',
  'is',
  'it',
  'iw',
  'ja',
  'jw',
  'ka',
  'kk',
  'km',
  'kn',
  'ko',
  'la',
  'lb',
  'ln',
  'lo',
  'lt',
  'lv',
  'mg',
  'mi',
  'mk',
  'ml',
  'mn',
  'mr',
  'ms',
  'mt',
  'my',
  'ne',
  'nl',
  'nn',
  'no',
  'oc',
  'pa',
  'pl',
  'ps',
  'pt',
  'ro',
  'ru',
  'sa',
  'sco',
  'sd',
  'si',
  'sk',
  'sl',
  'sn',
  'so',
  'sq',
  'sr',
  'su',
  'sv',
  'sw',
  'ta',
  'te',
  'tg',
  'th',
  'tk',
  'tl',
  'tr',
  'tt',
  'uk',
  'ur',
  'uz',
  'vi',
  'war',
  'yi',
  'yo',
  'zh',
]

/** Thresholds fixed on the real model outputs recorded in docs/wave-classifiers.md. */
export const WAVE_CLASSIFIER_THRESHOLDS = {
  astSilence: 0.5,
  astMusic: 0.35,
  astVocalHigh: 0.25,
  astVocalLow: 0.12,
  signalLow: 0.12,
  signalMedium: 0.2,
  signalHigh: 0.35,
  mmsScore: 0.6,
  mmsMargin: 0.25,
  mmsAgreeingWindows: 2,
  voxlinguaScore: 0.6,
  voxlinguaMargin: 0.25,
  voxlinguaAgreeingWindows: 2,
  lyricLetters: 20,
  lyricMargin: 0.08,
  francCyrillicMargin: 0.08,
  francLatinMargin: 0.05,
} as const

function scoreOf(result: WaveCompactResult, labelId: number): number {
  for (const [id, score] of result.labels) if (id === labelId) return score
  return 0
}

function maxScore(result: WaveCompactResult, ids: readonly number[]): number {
  let max = 0
  for (const id of ids) {
    const score = scoreOf(result, id)
    if (score > max) max = score
  }
  return max
}

function averageScores(results: readonly WaveCompactResult[], ids: readonly number[]): Map<number, number> {
  const sums = new Map<number, number>()
  for (const id of ids) sums.set(id, 0)
  for (const result of results) {
    for (const [id, score] of result.labels) {
      if (sums.has(id)) sums.set(id, (sums.get(id) ?? 0) + score)
    }
  }
  const out = new Map<number, number>()
  for (const [id, total] of sums) out.set(id, results.length ? total / results.length : 0)
  return out
}

function confidenceOf(strength: number): WaveConfidence {
  if (strength >= WAVE_CLASSIFIER_THRESHOLDS.signalHigh) return 'high'
  if (strength >= WAVE_CLASSIFIER_THRESHOLDS.signalMedium) return 'medium'
  if (strength >= WAVE_CLASSIFIER_THRESHOLDS.signalLow) return 'low'
  return 'unknown'
}

export interface WaveClassifierEvidence {
  label: string
  score: number
  kind: 'mood' | 'activity' | 'style' | 'vocal' | 'silence'
}

export interface WaveClassifierSignal {
  strength: number
  confidence: WaveConfidence
  evidence: WaveClassifierEvidence[]
}

export interface WaveClassifierLanguage {
  value: 'ru' | 'foreign' | 'instrumental' | 'unknown'
  confidence: WaveConfidence
  source: 'text' | 'audio' | 'instrumental' | 'none'
  code?: string
  adapter?: WaveLidAdapterId
}

export interface WaveClassifierStyle {
  id: number
  label: string
  score: number
}

export interface WaveClassifierSignals {
  moods: Record<WaveMoodKey, WaveClassifierSignal>
  activities: Record<WaveActivityKey, WaveClassifierSignal>
  language: WaveClassifierLanguage
  vocal: boolean
  instrumental: boolean
  silence: boolean
  uncertain: boolean
  styles: WaveClassifierStyle[]
  windows: { ast: number; lid: number }
}

const emptySignal = (): WaveClassifierSignal => ({ strength: 0, confidence: 'unknown', evidence: [] })

function evidenceOf(ids: readonly number[], scores: ReadonlyMap<number, number>, kind: WaveClassifierEvidence['kind']) {
  const evidence: WaveClassifierEvidence[] = []
  for (const id of ids) {
    const score = scores.get(id) ?? 0
    if (score <= 0) continue
    evidence.push({ label: AST_CLASS_LABELS[id] ?? String(id), score: roundScore(score), kind })
  }
  return evidence.sort((a, b) => b.score - a.score)
}

function signalFromEvidence(strength: number, evidence: WaveClassifierEvidence[]): WaveClassifierSignal {
  if (strength < WAVE_CLASSIFIER_THRESHOLDS.signalLow) return emptySignal()
  return { strength: Math.round(strength * 1000) / 1000, confidence: confidenceOf(strength), evidence }
}

/** Clean lyric markup: LRC timestamps, metadata tags, HTML, service/credit lines. */
export function cleanLyricText(text: string | null | undefined): string {
  if (typeof text !== 'string' || !text.trim()) return ''
  const lines = text
    .replace(/\r\n?/g, '\n')
    .replace(/<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g, ' ')
    .replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|quot|#39|lt|gt);/gi, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/(^|\s)[#@][\p{L}\p{N}_]+/gu, ' ')
    .split('\n')
  const prefix = String.raw`^\s*(?:[♪♫♬*\-–—•·.,:;()"'«»]+\s*)?`
  const service = new RegExp(
    prefix +
      String.raw`(?:текст(?:\s+песни)?(?:\s*[:：\-–—]|\s*$|\s+[«"'(])|(?:слова|музыка|исполнитель|артист|автор|композитор|аранжировщик|аранжировка|продюсер|режисс[её]р|lyrics?|words|music|artist|author|composer|arranger|producer)\s*[:：\-–—]|(?:written|mixed|master(?:ed)?|directed|produced|arranged)\s+by\b|(?:©|℗)\s*|copyright\b|all\s+rights\b|все\s+права\b|(?:спасибо|thanks|подпиш\S*|subscribe|feat\.?|ft\.?)\b)`,
    'i',
  )
  const kept = lines.filter((line) => {
    const trimmed = line.trim()
    if (!trimmed) return false
    if (service.test(trimmed)) return false
    if (!/[\p{L}\p{N}]/u.test(trimmed)) return false
    if (/^[\d\s:.,/-]+$/.test(trimmed)) return false
    return true
  })
  return kept.join(' ').replace(/\s+/g, ' ').trim()
}

const CYRILLIC_LANGUAGES = [
  'rus',
  'ukr',
  'bel',
  'bul',
  'srp',
  'mkd',
  'kaz',
  'tat',
  'bak',
  'kir',
  'tgk',
  'mon',
  'chv',
  'udm',
  'kbd',
  'krc',
  'tyv',
  'sah',
  'bua',
  'xal',
  'abk',
  'ce',
  'inh',
  'lez',
  'os',
  'rom',
  'rue',
] as const

export type LyricTextState =
  | { kind: 'absent'; text: string; letters: number }
  | { kind: 'ambiguous'; text: string; letters: number; reason: 'short' | 'mixed-script' | 'low-margin'; code?: string }
  | { kind: 'confident'; text: string; letters: number; language: 'ru' | 'foreign'; code: string; margin: number }

function letterCounts(text: string): { cyrillic: number; latin: number; other: number; total: number } {
  let cyrillic = 0
  let latin = 0
  let other = 0
  for (const char of text.normalize('NFKC')) {
    if (!/\p{L}/u.test(char)) continue
    if (/\p{Script=Cyrillic}/u.test(char)) cyrillic++
    else if (/\p{Script=Latin}/u.test(char)) latin++
    else other++
  }
  return { cyrillic, latin, other, total: cyrillic + latin + other }
}

function cyrillicMarker(text: string): string | null {
  const lower = text.toLowerCase()
  if (/ў/u.test(lower)) return 'bel'
  if (/[әғқңөұүһ]/u.test(lower)) return 'kaz'
  if (/[іїєґ]/u.test(lower)) return 'ukr'
  if (/[јљњћђ]/u.test(lower)) return 'srp'
  if (/[ќѓѕ]/u.test(lower)) return 'mkd'
  return null
}

const RUSSIAN_SPECIFIC = /[ыэёъ]/iu

/** Detects the language of cleaned lyric text: ru, another confidently recognised language, or unknown. */
export function detectLyricLanguage(lyrics: string | null | undefined): LyricTextState {
  const cleaned = cleanLyricText(lyrics)
  const counts = letterCounts(cleaned)
  if (!cleaned || counts.total === 0) return { kind: 'absent', text: cleaned, letters: 0 }
  if (counts.total < WAVE_CLASSIFIER_THRESHOLDS.lyricLetters)
    return { kind: 'ambiguous', text: cleaned, letters: counts.total, reason: 'short' }
  const topShare = Math.max(counts.cyrillic, counts.latin, counts.other) / counts.total
  if (topShare < 0.85) return { kind: 'ambiguous', text: cleaned, letters: counts.total, reason: 'mixed-script' }
  if (counts.cyrillic / counts.total >= 0.85) {
    const marker = cyrillicMarker(cleaned)
    const ranked = francAll(cleaned, { only: [...CYRILLIC_LANGUAGES], minLength: 10 })
    const scores = new Map<string, number>()
    for (const [code, score] of ranked) scores.set(code, score)
    if (marker) scores.set(marker, Math.max(scores.get(marker) ?? 0, 1.05))
    else if (RUSSIAN_SPECIFIC.test(cleaned)) scores.set('rus', (scores.get('rus') ?? 0) + 0.15)
    const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1])
    const top = sorted[0]
    const second = sorted[1]
    if (!top || top[0] === 'und')
      return { kind: 'ambiguous', text: cleaned, letters: counts.total, reason: 'low-margin' }
    const margin = roundScore(top[1] - (second?.[1] ?? 0))
    if (margin < WAVE_CLASSIFIER_THRESHOLDS.francCyrillicMargin)
      return { kind: 'ambiguous', text: cleaned, letters: counts.total, reason: 'low-margin', code: top[0] }
    return {
      kind: 'confident',
      text: cleaned,
      letters: counts.total,
      language: top[0] === 'rus' ? 'ru' : 'foreign',
      code: top[0],
      margin,
    }
  }
  const ranked = francAll(cleaned)
  const top = ranked[0]
  if (!top || top[0] === 'und') return { kind: 'ambiguous', text: cleaned, letters: counts.total, reason: 'low-margin' }
  const second = ranked[1]
  const margin = roundScore(top[1] - (second?.[1] ?? 0))
  if (margin < WAVE_CLASSIFIER_THRESHOLDS.francLatinMargin)
    return { kind: 'ambiguous', text: cleaned, letters: counts.total, reason: 'low-margin', code: top[0] }
  return {
    kind: 'confident',
    text: cleaned,
    letters: counts.total,
    language: 'foreign',
    code: top[0],
    margin,
  }
}

export interface WaveClassifierSignalsInput {
  ast: readonly WaveCompactResult[]
  /** Compact results from one LID adapter (mms-lid or voxlingua-lid); mixing adapters is rejected. */
  lid?: readonly WaveCompactResult[]
  lyrics?: string | null
}

function assertResults(results: readonly WaveCompactResult[], adapter: WaveClassifierAdapterId): WaveCompactResult[] {
  return results.map((result) => {
    const checked = validateWaveCompactResult(result, { adapter })
    if (!checked.ok) throw Error(`Invalid ${adapter} compact result: ${checked.error}`)
    return checked.value
  })
}

function windowVocalScore(result: WaveCompactResult): number {
  return maxScore(result, AST_VOCAL_LABEL_IDS)
}

function windowSilenceScore(result: WaveCompactResult): number {
  return scoreOf(result, AST_SILENCE_LABEL_ID)
}

function windowMusicScore(result: WaveCompactResult): number {
  return maxScore(result, AST_MUSIC_LABEL_IDS)
}

/** Windows needing audio LID: only vocal AST windows when the lyric text is absent (not ambiguous). */
export function selectLidWindowIndexes(ast: readonly WaveCompactResult[], lyrics: string | null | undefined): number[] {
  if (detectLyricLanguage(lyrics).kind !== 'absent') return []
  const results = assertResults(ast, 'ast-audioset')
  return results
    .filter(
      (result) =>
        windowSilenceScore(result) < WAVE_CLASSIFIER_THRESHOLDS.astSilence &&
        windowVocalScore(result) >= WAVE_CLASSIFIER_THRESHOLDS.astVocalHigh,
    )
    .map((result) => result.window)
}

export interface WaveLidRule {
  codes: readonly string[]
  russianCode: string
  score: number
  margin: number
  agreeingWindows: number
}

export const WAVE_LID_RULES: Readonly<Record<WaveLidAdapterId, WaveLidRule>> = {
  'mms-lid': {
    codes: MMS_LANGUAGE_CODES,
    russianCode: 'rus',
    score: WAVE_CLASSIFIER_THRESHOLDS.mmsScore,
    margin: WAVE_CLASSIFIER_THRESHOLDS.mmsMargin,
    agreeingWindows: WAVE_CLASSIFIER_THRESHOLDS.mmsAgreeingWindows,
  },
  'voxlingua-lid': {
    codes: VOXLINGUA_LANGUAGE_CODES,
    russianCode: 'ru',
    score: WAVE_CLASSIFIER_THRESHOLDS.voxlinguaScore,
    margin: WAVE_CLASSIFIER_THRESHOLDS.voxlinguaMargin,
    agreeingWindows: WAVE_CLASSIFIER_THRESHOLDS.voxlinguaAgreeingWindows,
  },
}

function aggregateLidLanguage(
  adapter: WaveLidAdapterId,
  results: readonly WaveCompactResult[],
): { value: 'ru' | 'foreign'; code: string } | null {
  const rule = WAVE_LID_RULES[adapter]
  const votes: { value: 'ru' | 'foreign'; code: string; window: number }[] = []
  for (const result of results) {
    if (result.adapter !== adapter) throw Error(`Cannot mix LID adapters: expected ${adapter}, got ${result.adapter}`)
    const top = result.labels[0]
    const second = result.labels[1]
    if (!top) continue
    const score = top[1]
    const margin = score - (second?.[1] ?? 0)
    if (score < rule.score || margin < rule.margin) continue
    const code = rule.codes[top[0]] ?? String(top[0])
    votes.push({ value: code === rule.russianCode ? 'ru' : 'foreign', code, window: result.window })
  }
  if (votes.length < rule.agreeingWindows) return null
  const first = votes[0]
  if (!first) return null
  if (votes.some((vote) => vote.value !== first.value)) return null
  return { value: first.value, code: first.code }
}

/** Pure signal builder: AST compact windows + optional single-adapter LID compact windows + lyric text. */
export function buildWaveClassifierSignals(input: WaveClassifierSignalsInput): WaveClassifierSignals {
  const ast = assertResults(input.ast, 'ast-audioset')
  let lidAdapter: WaveLidAdapterId | undefined
  const lid = (input.lid ?? []).map((result) => {
    if (!isWaveLidAdapter(result.adapter)) throw Error('Expected a LID adapter compact result')
    if (lidAdapter && lidAdapter !== result.adapter)
      throw Error(`Cannot mix LID adapters: ${lidAdapter} and ${result.adapter}`)
    lidAdapter = result.adapter
    const checked = validateWaveCompactResult(result, { adapter: result.adapter })
    if (!checked.ok) throw Error(`Invalid ${result.adapter} compact result: ${checked.error}`)
    return checked.value
  })
  const lyricState = detectLyricLanguage(input.lyrics)
  const T = WAVE_CLASSIFIER_THRESHOLDS
  const silenceScores = ast.map(windowSilenceScore)
  const nonSilent = ast.filter((result) => windowSilenceScore(result) < T.astSilence)
  const silence = ast.length > 0 && nonSilent.length === 0 && silenceScores.every((score) => score >= T.astSilence)
  const vocalScores = ast.map((result) => ({
    window: result.window,
    score: windowVocalScore(result),
    silent: windowSilenceScore(result) >= T.astSilence,
  }))
  const activeVocal = vocalScores.filter((entry) => !entry.silent)
  const maxVocal = activeVocal.reduce((max, entry) => Math.max(max, entry.score), 0)
  const instrumentalWindows = activeVocal.filter((entry) => {
    const result = ast.find((item) => item.window === entry.window)
    return result !== undefined && windowMusicScore(result) >= T.astMusic && entry.score <= T.astVocalLow
  })
  const nonAdjacentMusic = instrumentalWindows.some((left) =>
    instrumentalWindows.some((right) => Math.abs(left.window - right.window) >= 2),
  )
  const lowVocalEverywhere = activeVocal.length > 0 && activeVocal.every((entry) => entry.score <= T.astVocalLow)
  const instrumental = !silence && nonAdjacentMusic && lowVocalEverywhere
  const vocal = !silence && !instrumental && maxVocal >= T.astVocalHigh

  let moods: Record<WaveMoodKey, WaveClassifierSignal>
  if (silence || !ast.length) {
    moods = { energetic: emptySignal(), happy: emptySignal(), calm: emptySignal(), sad: emptySignal() }
  } else {
    moods = {
      energetic: emptySignal(),
      happy: emptySignal(),
      calm: emptySignal(),
      sad: emptySignal(),
    }
    for (const mood of Object.keys(moods) as WaveMoodKey[]) {
      const ids = AST_MOOD_GROUPS[mood]
      const averages = averageScores(ast, ids)
      const strength = Math.max(0, ...averages.values())
      moods[mood] = signalFromEvidence(strength, evidenceOf(ids, averages, 'mood'))
    }
  }

  let activities: Record<WaveActivityKey, WaveClassifierSignal>
  if (silence || !ast.length) {
    activities = { workout: emptySignal(), sleep: emptySignal(), work: emptySignal() }
  } else {
    const workoutIds = [...AST_ACTIVITY_GROUPS.workout.primary, ...(AST_ACTIVITY_GROUPS.workout.secondary ?? [])]
    const workoutAverages = averageScores(ast, workoutIds)
    const dance = Math.max(0, ...AST_ACTIVITY_GROUPS.workout.primary.map((id) => workoutAverages.get(id) ?? 0))
    const energy = Math.max(
      0,
      ...(AST_ACTIVITY_GROUPS.workout.secondary ?? []).map((id) => workoutAverages.get(id) ?? 0),
    )
    const workout = signalFromEvidence(
      Math.min(1, Math.max(dance, energy)),
      evidenceOf(workoutIds, workoutAverages, 'activity'),
    )

    const sleepIds = [...AST_ACTIVITY_GROUPS.sleep.primary, ...(AST_ACTIVITY_GROUPS.sleep.secondary ?? [])]
    const sleepAverages = averageScores(ast, sleepIds)
    const lullaby = Math.max(0, ...AST_ACTIVITY_GROUPS.sleep.primary.map((id) => sleepAverages.get(id) ?? 0))
    const calmAverage = Math.max(
      0,
      ...(AST_ACTIVITY_GROUPS.sleep.secondary ?? []).map((id) => sleepAverages.get(id) ?? 0),
    )
    const penalty = 0.5 * energy
    const sleepStrength = Math.min(1, Math.max(0, Math.max(lullaby, 0.7 * calmAverage) - penalty))
    const sleep = signalFromEvidence(sleepStrength, evidenceOf(sleepIds, sleepAverages, 'activity'))

    const workIds = AST_ACTIVITY_GROUPS.work.secondary ?? []
    const workAverages = averageScores(ast, workIds)
    const calmForWork = Math.max(0, ...workIds.map((id) => workAverages.get(id) ?? 0))
    const musicConfident = nonSilent.some((result) => windowMusicScore(result) >= T.astMusic)
    const workStrength = lowVocalEverywhere && musicConfident ? calmForWork * 0.9 : 0
    const work = signalFromEvidence(workStrength, evidenceOf(workIds, workAverages, 'activity'))
    activities = { workout, sleep, work }
  }

  const styleAverages = averageScores(ast, AST_STYLE_LABEL_IDS)
  const styles: WaveClassifierStyle[] = silence
    ? []
    : [...styleAverages.entries()]
        .filter(([, score]) => score > 0)
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, 3)
        .map(([id, score]) => ({ id, label: AST_CLASS_LABELS[id] ?? String(id), score: roundScore(score) }))

  let language: WaveClassifierLanguage
  let lidUsedCount = 0
  if (lyricState.kind === 'confident') {
    language = { value: lyricState.language, confidence: 'high', source: 'text', code: lyricState.code }
  } else if (lyricState.kind === 'ambiguous') {
    language = { value: 'unknown', confidence: 'unknown', source: 'none' }
  } else if (instrumental) {
    language = { value: 'instrumental', confidence: 'high', source: 'instrumental' }
  } else if (vocal) {
    const vocalWindowIds = new Set(
      vocalScores.filter((entry) => !entry.silent && entry.score >= T.astVocalHigh).map((entry) => entry.window),
    )
    const relevantLid = lid.filter((result) => vocalWindowIds.has(result.window))
    lidUsedCount = relevantLid.length
    const audioLanguage = lidAdapter ? aggregateLidLanguage(lidAdapter, relevantLid) : null
    language =
      audioLanguage && lidAdapter
        ? {
            value: audioLanguage.value,
            confidence: 'high',
            source: 'audio',
            code: audioLanguage.code,
            adapter: lidAdapter,
          }
        : { value: 'unknown', confidence: 'unknown', source: 'none' }
  } else {
    language = { value: 'unknown', confidence: 'unknown', source: 'none' }
  }

  const uncertain = !silence && !instrumental && !vocal && lyricState.kind !== 'confident'
  return {
    moods,
    activities,
    language,
    vocal,
    instrumental,
    silence,
    uncertain,
    styles,
    windows: { ast: ast.length, lid: lidUsedCount },
  }
}
