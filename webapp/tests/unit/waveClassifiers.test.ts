import { describe, expect, it } from 'vitest'
import {
  AST_CLASS_LABELS,
  DEFAULT_WAVE_LID_ADAPTER,
  MMS_LANGUAGE_CODES,
  VOXLINGUA_LANGUAGE_CODES,
  WAVE_CLASSIFIER_THRESHOLDS,
  WAVE_COMPACT_LABELS,
  WAVE_LID_ADAPTERS,
  WAVE_LID_RULES,
  buildWaveClassifierSignals,
  cleanLyricText,
  compactAstResult,
  compactMmsResult,
  compactVoxlinguaResult,
  detectLyricLanguage,
  isWaveLidAdapter,
  selectLidWindowIndexes,
  sigmoid,
  softmax,
  validateWaveCompactResult,
  waveAdapter,
} from '../../src/domain/waveClassifiers'

const astLogits = (scores: Record<number, number>) => {
  const logits = new Array<number>(waveAdapter('ast-audioset').labelCount).fill(-12)
  for (const [rawId, probability] of Object.entries(scores)) {
    const p = Math.min(0.9999, Math.max(0.0001, probability))
    logits[Number(rawId)] = Math.log(p / (1 - p))
  }
  return logits
}

const mmsLogits = (scores: Record<number, number>) => {
  const logits = new Array<number>(waveAdapter('mms-lid').labelCount).fill(-100)
  for (const [rawId, probability] of Object.entries(scores))
    logits[Number(rawId)] = Math.log(Math.max(1e-9, probability))
  return logits
}

const voxProbabilities = (scores: Record<number, number>) => {
  const values = new Array<number>(waveAdapter('voxlingua-lid').labelCount).fill(0)
  for (const [rawId, probability] of Object.entries(scores)) values[Number(rawId)] = probability
  return values
}

const astWindow = (window: number, scores: Record<number, number>) => compactAstResult(astLogits(scores), window)
const mmsWindow = (window: number, scores: Record<number, number>) => compactMmsResult(mmsLogits(scores), window)
const voxWindow = (window: number, scores: Record<number, number>) =>
  compactVoxlinguaResult(voxProbabilities(scores), window)

const RUSSIAN_TEXT = [
  '[ar:Some Artist]',
  '[00:01.00]Я помню чудное мгновенье: передо мной явилась ты,',
  '[00:05.50]Как мимолётное виденье, как гений чистой красоты.',
  '[00:09.00]В томленьях грусти безнадежной, в тревогах шумной суеты.',
].join('\n')

const UKRAINIAN_TEXT =
  'Київ — столиця України, місто на березі Дніпра. Тут живуть люди, які розмовляють українською мовою щодня.'

const ENGLISH_TEXT =
  'We are walking home beneath the quiet morning sky, every street is waking up and every bird is flying high.'

describe('wave classifier registry', () => {
  it('pins real AST and MMS files, revisions, dtypes, sample rates and licenses', () => {
    const ast = waveAdapter('ast-audioset')
    expect(ast.runtime).toBe('transformers')
    expect(ast.modelRepository).toBe('Xenova/ast-finetuned-audioset-10-10-0.4593')
    expect(ast.modelRevision).toBe('249a1fbf0286b40e7f1ed687a8ae396997bf7dc6')
    expect(ast.processorRevision).toBe(ast.modelRevision)
    expect(ast.dtype).toBe('q8')
    expect(ast.weightsFile).toBe('onnx/model_quantized.onnx')
    expect(ast.weightsBytes).toBe(90_807_386)
    expect(ast.weightsSha256).toBe('807d244b58a30eaa89f0a721fb841619c696857aabe4eac93769bd0b61497f61')
    expect(ast.processor.samplingRate).toBe(16_000)
    expect(ast.processor.maxSeconds).toBeCloseTo(10.24)
    expect(ast.labelCount).toBe(527)
    expect(ast.license.id).toBe('BSD-3-Clause')
    expect(ast.runCondition).toBe('every-audio-window')

    const mms = waveAdapter('mms-lid')
    expect(mms.runtime).toBe('transformers')
    expect(mms.modelRepository).toBe('Xenova/mms-lid-126')
    expect(mms.modelRevision).toBe('0a867d6b271b76c068b2ce43f7ecebb76c58205d')
    expect(mms.processorRevision).toBe(mms.modelRevision)
    expect(mms.dtype).toBe('q8')
    expect(mms.weightsBytes).toBe(973_919_443)
    expect(mms.weightsSha256).toBe('91518d5d1d91b224e21a16b55692d1cec28b18d2c0956f3031ff2dc1be42a03c')
    expect(mms.processor.samplingRate).toBe(16_000)
    expect(mms.processor.returnAttentionMask).toBe(true)
    expect(mms.labelCount).toBe(126)
    expect(mms.license.id).toBe('CC-BY-NC-4.0')
    expect(mms.license.baseRevision).toBe('53da6e311f3ce48f324fe335924216187e3109a4')
    expect(mms.license.nonCommercial).toBe(true)
    expect(mms.license.notice).toContain('non-commercial')
    expect(mms.runCondition).toBe('vocal-window-without-usable-lyrics')
    expect(MMS_LANGUAGE_CODES).toHaveLength(126)
    expect(MMS_LANGUAGE_CODES[26]).toBe('rus')
    expect(MMS_LANGUAGE_CODES[2]).toBe('eng')
    expect(AST_CLASS_LABELS[276]).toBe('Happy music')
    expect(AST_CLASS_LABELS[500]).toBe('Silence')
  })

  it('pins the permissive lightweight VoxLingua107 ONNX adapter as the alternative LID', () => {
    const vox = waveAdapter('voxlingua-lid')
    expect(vox.runtime).toBe('onnx')
    expect(vox.modelRepository).toBe('beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx')
    expect(vox.modelRevision).toBe('746b6a8f7ec7687f637470086a401e77414bf02e')
    expect(vox.dtype).toBe('fp32')
    expect(vox.weightsFile).toBe('model.onnx')
    expect(vox.weightsBytes).toBe(85_408_466)
    expect(vox.weightsSha256).toBe('f7d7a3856eec4087dc39fbf5df06ce75a978b45db6121f8afb6fad4796d1d2ed')
    expect(vox.labelsFile).toBe('labels.json')
    expect(vox.labelsBytes).toBe(6_241)
    expect(vox.labelsSha256).toBe('eb1be935da64b34ad70d57077b5458019593fad0ba195fb8ec8e838f2e765f41')
    expect(vox.processor.samplingRate).toBe(16_000)
    expect(vox.processor.featureSize).toBe(60)
    expect(vox.processor.maxSeconds).toBe(10)
    expect(vox.labelCount).toBe(107)
    expect(vox.license.id).toBe('Apache-2.0')
    expect(vox.license.baseModel).toBe('speechbrain/lang-id-voxlingua107-ecapa')
    expect(vox.license.baseRevision).toBe('0253049ae131d6a4be1c4f0d8b0ff483a0f8c8e9')
    expect(vox.runCondition).toBe('vocal-window-without-usable-lyrics')
    expect(VOXLINGUA_LANGUAGE_CODES).toHaveLength(107)
    expect(VOXLINGUA_LANGUAGE_CODES[77]).toBe('ru')
    expect(VOXLINGUA_LANGUAGE_CODES[20]).toBe('en')
    expect(WAVE_LID_ADAPTERS).toEqual(['mms-lid', 'voxlingua-lid'])
    expect(DEFAULT_WAVE_LID_ADAPTER).toBe('mms-lid')
    expect(isWaveLidAdapter('mms-lid')).toBe(true)
    expect(isWaveLidAdapter('voxlingua-lid')).toBe(true)
    expect(isWaveLidAdapter('ast-audioset')).toBe(false)
    expect(WAVE_LID_RULES['mms-lid'].russianCode).toBe('rus')
    expect(WAVE_LID_RULES['voxlingua-lid'].russianCode).toBe('ru')
  })
})

describe('compact results', () => {
  it('uses independent sigmoid for AST, softmax for MMS and direct probabilities for VoxLingua', () => {
    expect(sigmoid(0)).toBe(0.5)
    expect(softmax([0, 0]).map((v) => Number(v.toFixed(4)))).toEqual([0.5, 0.5])
    const ast = compactAstResult(astLogits({ 137: 0.8, 276: 0.6, 500: 0.001, 0: 0.9 }), 2)
    expect(ast.adapter).toBe('ast-audioset')
    expect(ast.window).toBe(2)
    expect(ast.labels.length).toBeLessThanOrEqual(WAVE_COMPACT_LABELS['ast-audioset'])
    expect(ast.labels[0]).toEqual([0, 0.9])
    expect(ast.labels.find(([id]) => id === 137)?.[1]).toBeCloseTo(0.8, 3)
    expect(ast.labels.find(([id]) => id === 276)?.[1]).toBeCloseTo(0.6, 3)

    const mms = compactMmsResult(mmsLogits({ 26: 0.992, 37: 0.007, 2: 0.001 }), 1)
    expect(mms.adapter).toBe('mms-lid')
    expect(mms.labels[0]?.[0]).toBe(26)
    expect(mms.labels[0]?.[1]).toBeCloseTo(0.992, 2)
    expect(mms.labels[1]?.[0]).toBe(37)

    const vox = compactVoxlinguaResult(voxProbabilities({ 77: 0.4, 20: 0.3, 7: 0.05 }), 1)
    expect(vox.adapter).toBe('voxlingua-lid')
    expect(vox.window).toBe(1)
    expect(vox.labels[0]).toEqual([77, 0.4])
    expect(vox.labels[1]).toEqual([20, 0.3])
    expect(vox.labels.length).toBeLessThanOrEqual(WAVE_COMPACT_LABELS['voxlingua-lid'])
    expect(() => compactVoxlinguaResult([1, 2, 3])).toThrow(/107/)
    expect(() => compactVoxlinguaResult(voxProbabilities({ 77: Number.NaN }))).toThrow(/non-finite/)
  })

  it('validates compact results strictly for both LID adapters', () => {
    const ast = astWindow(0, { 137: 0.7, 276: 0.4 })
    expect(validateWaveCompactResult(ast, { adapter: 'ast-audioset', window: 0 })).toEqual({ ok: true, value: ast })
    expect(validateWaveCompactResult({ ...ast, modelRevision: 'main' }).ok).toBe(false)
    expect(validateWaveCompactResult({ ...ast, dtype: 'fp32' }).ok).toBe(false)
    expect(
      validateWaveCompactResult({
        ...ast,
        labels: [
          [137, 0.4],
          [276, 0.7],
        ],
      }).ok,
    ).toBe(false)
    expect(
      validateWaveCompactResult({
        ...ast,
        labels: [
          [137, 0.7],
          [137, 0.4],
        ],
      }).ok,
    ).toBe(false)
    expect(validateWaveCompactResult({ ...ast, labels: [[137, 1.2]] }).ok).toBe(false)
    expect(validateWaveCompactResult({ ...ast, labels: [[527, 0.2]] }).ok).toBe(false)
    expect(validateWaveCompactResult({ ...ast, labels: [] }).ok).toBe(false)
    expect(validateWaveCompactResult({ ...ast, adapter: 'mms-lid' }).ok).toBe(false)
    expect(validateWaveCompactResult(null).ok).toBe(false)
    expect(() => compactAstResult([1, 2, 3])).toThrow(/527/)
    expect(() => compactMmsResult([1, 2, 3])).toThrow(/126/)

    const vox = voxWindow(0, { 77: 0.93, 7: 0.06 })
    expect(validateWaveCompactResult(vox, { adapter: 'voxlingua-lid', window: 0 })).toEqual({ ok: true, value: vox })
    expect(validateWaveCompactResult({ ...vox, adapter: 'mms-lid' }).ok).toBe(false)
    expect(validateWaveCompactResult({ ...vox, labels: [[107, 0.5]] }).ok).toBe(false)
    expect(validateWaveCompactResult({ ...vox, labels: [[77, 1.2]] }).ok).toBe(false)
  })
})

describe('lyric text cleaning and language', () => {
  it('strips LRC times, metadata, markup and service lines but keeps lyric content', () => {
    const raw = [
      '[ar:Some Artist]',
      '[ti:Song]',
      '[00:01.00]Я помню чудное мгновенье',
      '<00:03.50>передо мной явилась ты',
      '**Как мимолётное виденье**',
      '[Куплет 1]',
      'Текст песни: народная',
      'Слова: автор',
      'Музыка: композитор',
      'Producer: someone',
      '© 2027 Label',
      'https://example.com/lyrics',
      '♪ ♪ ♪',
      'Музыка нас связала, и мы танцуем до утра',
    ].join('\n')
    const cleaned = cleanLyricText(raw)
    expect(cleaned).toContain('Я помню чудное мгновенье')
    expect(cleaned).toContain('передо мной явилась ты')
    expect(cleaned).toContain('Как мимолётное виденье')
    expect(cleaned).toContain('Музыка нас связала')
    expect(cleaned).not.toContain('00:01')
    expect(cleaned).not.toContain('Some Artist')
    expect(cleaned).not.toContain('Текст песни')
    expect(cleaned).not.toContain('Producer')
    expect(cleaned).not.toContain('example.com')
    expect(cleaned).not.toContain('♪')
    expect(cleanLyricText('  [00:01.00]\nТекст песни: ...\n[00:02.00]\n© Label')).toBe('')
  })

  it('detects confident Russian, other Cyrillic and foreign text, and keeps doubtful text unknown', () => {
    const ru = detectLyricLanguage(RUSSIAN_TEXT)
    expect(ru).toMatchObject({ kind: 'confident', language: 'ru', code: 'rus' })
    expect(cleanedText(ru)).not.toContain('[00:01')

    const uk = detectLyricLanguage(UKRAINIAN_TEXT)
    expect(uk).toMatchObject({ kind: 'confident', language: 'foreign', code: 'ukr' })

    const be = detectLyricLanguage(
      'Беларусь — дзяржава ў Цэнтральнай Еўропе. Мінск — сталіца Беларусі. Беларуская мова мае шмат агульнага з рускай і ўкраінскай мовамі.',
    )
    expect(be).toMatchObject({ kind: 'confident', language: 'foreign', code: 'bel' })

    const kk = detectLyricLanguage(
      'Қазақстан — Орталық Азиядағы мемлекет. Астана — Қазақстанның астанасы. Қазақ тілі түркі тілдеріне жатады.',
    )
    expect(kk).toMatchObject({ kind: 'confident', language: 'foreign', code: 'kaz' })

    const en = detectLyricLanguage(ENGLISH_TEXT)
    expect(en).toMatchObject({ kind: 'confident', language: 'foreign', code: 'eng' })

    const fr = detectLyricLanguage('Bonjour, je suis un voyageur qui vient de loin et je cherche la route vers la mer.')
    expect(fr).toMatchObject({ kind: 'confident', language: 'foreign', code: 'fra' })

    expect(detectLyricLanguage('')).toMatchObject({ kind: 'absent' })
    expect(detectLyricLanguage('[00:00.00]\n[ar:Artist]\n♪')).toMatchObject({ kind: 'absent' })
    expect(detectLyricLanguage('Привет, как дела?')).toMatchObject({ kind: 'ambiguous', reason: 'short' })
    expect(detectLyricLanguage('Привет мир hello world это текст')).toMatchObject({
      kind: 'ambiguous',
      reason: 'mixed-script',
    })
  })

  it('leaves a contentful ambiguous Cyrillic text unknown instead of guessing', () => {
    const text = 'Я тебя люблю, и сердце бьется, и душа поет, и мир вокруг становится светлее.'
    expect(detectLyricLanguage(text)).toMatchObject({ kind: 'ambiguous' })
  })
})

function cleanedText(state: ReturnType<typeof detectLyricLanguage>): string {
  return state.text
}

describe('wave signal builder', () => {
  it('maps AST mood and activity labels and keeps the strongest style classes', () => {
    const windows = [
      astWindow(0, { 0: 0.6, 137: 0.8, 276: 0.5, 280: 0.4, 274: 0.6, 271: 0.2 }),
      astWindow(1, { 0: 0.6, 137: 0.85, 276: 0.55, 280: 0.3, 274: 0.5, 271: 0.25 }),
      astWindow(2, { 0: 0.6, 137: 0.8, 276: 0.45, 280: 0.5, 274: 0.55, 271: 0.3 }),
    ]
    const signals = buildWaveClassifierSignals({ ast: windows, lyrics: RUSSIAN_TEXT })
    expect(signals.silence).toBe(false)
    expect(signals.vocal).toBe(true)
    expect(signals.instrumental).toBe(false)
    expect(signals.moods.happy.strength).toBeGreaterThanOrEqual(WAVE_CLASSIFIER_THRESHOLDS.signalLow)
    expect(signals.moods.happy.confidence).toBe('high')
    expect(signals.moods.happy.evidence[0]?.label).toBe('Happy music')
    expect(signals.moods.energetic.strength).toBeGreaterThanOrEqual(WAVE_CLASSIFIER_THRESHOLDS.signalLow)
    expect(signals.moods.calm.strength).toBe(0)
    expect(signals.moods.sad.strength).toBe(0)
    expect(signals.activities.workout.confidence).toBe('high')
    expect(signals.language).toMatchObject({ value: 'ru', confidence: 'high', source: 'text' })
    expect(signals.styles[0]?.label).toBeTruthy()
    expect(signals.styles.length).toBeLessThanOrEqual(3)
  })

  it('maps Sad, Exciting and Tender music and calm music with low vocal to work', () => {
    const sad = buildWaveClassifierSignals({ ast: [astWindow(0, { 137: 0.8, 278: 0.6 })], lyrics: RUSSIAN_TEXT })
    expect(sad.moods.sad.confidence).toBe('high')
    const exciting = buildWaveClassifierSignals({ ast: [astWindow(0, { 137: 0.8, 280: 0.6 })], lyrics: RUSSIAN_TEXT })
    expect(exciting.moods.energetic.confidence).toBe('high')
    expect(exciting.activities.workout.strength).toBeGreaterThan(0)
    const tender = buildWaveClassifierSignals({
      ast: [astWindow(0, { 137: 0.8, 279: 0.6 }), astWindow(2, { 137: 0.8, 279: 0.6 })],
      lyrics: RUSSIAN_TEXT,
    })
    expect(tender.moods.calm.confidence).toBe('high')
    expect(tender.activities.sleep.strength).toBeGreaterThan(0)
    expect(tender.activities.work.strength).toBeGreaterThan(0)
    const lullaby = buildWaveClassifierSignals({
      ast: [astWindow(0, { 137: 0.8, 271: 0.6 }), astWindow(2, { 137: 0.8, 271: 0.55 })],
      lyrics: RUSSIAN_TEXT,
    })
    expect(lullaby.activities.sleep.confidence).toBe('high')
  })

  it('treats silence and doubt as unknown', () => {
    const silent = buildWaveClassifierSignals({
      ast: [astWindow(0, { 500: 0.7 }), astWindow(2, { 500: 0.65 })],
      lyrics: null,
    })
    expect(silent.silence).toBe(true)
    expect(silent.instrumental).toBe(false)
    expect(silent.vocal).toBe(false)
    expect(silent.language).toMatchObject({ value: 'unknown', confidence: 'unknown' })
    expect(Object.values(silent.moods).every((signal) => signal.strength === 0)).toBe(true)
    expect(Object.values(silent.activities).every((signal) => signal.strength === 0)).toBe(true)
    expect(silent.styles).toEqual([])

    const doubtful = buildWaveClassifierSignals({ ast: [astWindow(0, { 500: 0.2, 137: 0.15 })], lyrics: null })
    expect(doubtful.silence).toBe(false)
    expect(doubtful.instrumental).toBe(false)
    expect(doubtful.vocal).toBe(false)
    expect(doubtful.uncertain).toBe(true)
    expect(doubtful.language.value).toBe('unknown')
  })

  it('requires confident music and low vocal in non-adjacent windows for instrumental', () => {
    const strong = [
      astWindow(0, { 137: 0.71, 276: 0.01 }),
      astWindow(1, { 137: 0.72, 276: 0.01 }),
      astWindow(2, { 137: 0.77, 276: 0.01 }),
    ]
    const good = buildWaveClassifierSignals({ ast: strong, lyrics: null })
    expect(good.instrumental).toBe(true)
    expect(good.vocal).toBe(false)
    expect(good.language).toMatchObject({ value: 'instrumental', confidence: 'high', source: 'instrumental' })

    const adjacentOnly = buildWaveClassifierSignals({
      ast: [astWindow(0, { 137: 0.71 }), astWindow(1, { 137: 0.72 })],
      lyrics: null,
    })
    expect(adjacentOnly.instrumental).toBe(false)
    expect(adjacentOnly.uncertain).toBe(true)

    const doubtfulMusic = buildWaveClassifierSignals({
      ast: [astWindow(0, { 137: 0.24 }), astWindow(2, { 137: 0.24 })],
      lyrics: null,
    })
    expect(doubtfulMusic.instrumental).toBe(false)

    const oneVocalWindow = buildWaveClassifierSignals({
      ast: [astWindow(0, { 137: 0.71 }), astWindow(1, { 137: 0.72, 27: 0.6 }), astWindow(2, { 137: 0.77 })],
      lyrics: null,
    })
    expect(oneVocalWindow.instrumental).toBe(false)
    expect(oneVocalWindow.vocal).toBe(true)
  })

  it('runs MMS only for vocal windows without usable text and requires agreement and margin', () => {
    const vocalWindows = [
      astWindow(0, { 0: 0.78, 7: 0.7, 137: 0.01 }),
      astWindow(1, { 0: 0.8, 7: 0.72, 137: 0.01 }),
      astWindow(2, { 0: 0.77, 7: 0.68, 137: 0.01 }),
    ]
    expect(selectLidWindowIndexes(vocalWindows, null)).toEqual([0, 1, 2])
    expect(selectLidWindowIndexes(vocalWindows, RUSSIAN_TEXT)).toEqual([])
    expect(selectLidWindowIndexes(vocalWindows, 'Привет, как дела?')).toEqual([])
    expect(selectLidWindowIndexes([astWindow(0, { 137: 0.8 })], null)).toEqual([])

    const ruMms = [mmsWindow(0, { 26: 0.992, 37: 0.007 }), mmsWindow(2, { 26: 0.985, 37: 0.01 })]
    const ru = buildWaveClassifierSignals({ ast: vocalWindows, lid: ruMms, lyrics: null })
    expect(ru.vocal).toBe(true)
    expect(ru.windows.lid).toBe(2)
    expect(ru.language).toMatchObject({
      value: 'ru',
      code: 'rus',
      source: 'audio',
      confidence: 'high',
      adapter: 'mms-lid',
    })

    const enMms = [mmsWindow(0, { 2: 0.985, 26: 0.005 }), mmsWindow(1, { 2: 0.98, 26: 0.01 })]
    const en = buildWaveClassifierSignals({ ast: vocalWindows, lid: enMms, lyrics: null })
    expect(en.language).toMatchObject({ value: 'foreign', code: 'eng', source: 'audio', adapter: 'mms-lid' })

    const disagree = buildWaveClassifierSignals({
      ast: vocalWindows,
      lid: [mmsWindow(0, { 26: 0.99 }), mmsWindow(1, { 2: 0.99 })],
      lyrics: null,
    })
    expect(disagree.language.value).toBe('unknown')

    const lowMargin = buildWaveClassifierSignals({
      ast: vocalWindows,
      lid: [mmsWindow(0, { 26: 0.55, 2: 0.44 }), mmsWindow(1, { 26: 0.55, 2: 0.44 })],
      lyrics: null,
    })
    expect(lowMargin.language.value).toBe('unknown')

    const oneWindow = buildWaveClassifierSignals({
      ast: vocalWindows,
      lid: [mmsWindow(0, { 26: 0.99 })],
      lyrics: null,
    })
    expect(oneWindow.language.value).toBe('unknown')

    const nonVocalMms = buildWaveClassifierSignals({
      ast: [astWindow(0, { 137: 0.8 }), astWindow(2, { 137: 0.8 })],
      lid: [mmsWindow(0, { 26: 0.99 }), mmsWindow(2, { 26: 0.99 })],
      lyrics: null,
    })
    expect(nonVocalMms.language.value).toBe('instrumental')
    expect(nonVocalMms.windows.lid).toBe(0)
  })

  it('maps VoxLingua probabilities (ru/en) with the same agreement and margin rules', () => {
    const vocalWindows = [
      astWindow(0, { 0: 0.78, 7: 0.7, 137: 0.01 }),
      astWindow(1, { 0: 0.8, 7: 0.72, 137: 0.01 }),
      astWindow(2, { 0: 0.77, 7: 0.68, 137: 0.01 }),
    ]
    const ruVox = [voxWindow(0, { 77: 0.93, 7: 0.06 }), voxWindow(2, { 77: 0.94, 7: 0.05 })]
    const ru = buildWaveClassifierSignals({ ast: vocalWindows, lid: ruVox, lyrics: null })
    expect(ru.windows.lid).toBe(2)
    expect(ru.language).toMatchObject({
      value: 'ru',
      code: 'ru',
      source: 'audio',
      confidence: 'high',
      adapter: 'voxlingua-lid',
    })

    const enVox = [voxWindow(0, { 20: 0.999, 26: 0.0001 }), voxWindow(1, { 20: 0.998, 26: 0.0001 })]
    const en = buildWaveClassifierSignals({ ast: vocalWindows, lid: enVox, lyrics: null })
    expect(en.language).toMatchObject({ value: 'foreign', code: 'en', source: 'audio', adapter: 'voxlingua-lid' })

    const otherVox = [voxWindow(0, { 7: 0.91, 77: 0.04 }), voxWindow(1, { 7: 0.9, 77: 0.05 })]
    const other = buildWaveClassifierSignals({ ast: vocalWindows, lid: otherVox, lyrics: null })
    expect(other.language).toMatchObject({ value: 'foreign', code: 'be', source: 'audio', adapter: 'voxlingua-lid' })

    const lowScore = buildWaveClassifierSignals({
      ast: vocalWindows,
      lid: [voxWindow(0, { 77: 0.55, 7: 0.2 }), voxWindow(1, { 77: 0.55, 7: 0.2 })],
      lyrics: null,
    })
    expect(lowScore.language.value).toBe('unknown')

    const lowMargin = buildWaveClassifierSignals({
      ast: vocalWindows,
      lid: [voxWindow(0, { 77: 0.45, 7: 0.35 }), voxWindow(1, { 77: 0.45, 7: 0.35 })],
      lyrics: null,
    })
    expect(lowMargin.language.value).toBe('unknown')

    const disagree = buildWaveClassifierSignals({
      ast: vocalWindows,
      lid: [voxWindow(0, { 77: 0.99 }), voxWindow(1, { 20: 0.99 })],
      lyrics: null,
    })
    expect(disagree.language.value).toBe('unknown')

    expect(() =>
      buildWaveClassifierSignals({
        ast: vocalWindows,
        lid: [mmsWindow(0, { 26: 0.99 }), voxWindow(1, { 77: 0.99 })],
        lyrics: null,
      }),
    ).toThrow(/mix LID adapters/)
  })

  it('prefers confident text over audio, leaves ambiguous text unknown, and accepts text with vocal audio', () => {
    const vocals = [astWindow(0, { 0: 0.8 }), astWindow(1, { 0: 0.8 })]
    const lid = [mmsWindow(0, { 26: 0.99 }), mmsWindow(1, { 26: 0.99 })]
    const text = buildWaveClassifierSignals({ ast: vocals, lid, lyrics: ENGLISH_TEXT })
    expect(text.language).toMatchObject({ value: 'foreign', source: 'text' })
    expect(text.windows.lid).toBe(0)

    const ambiguous = buildWaveClassifierSignals({ ast: vocals, lid, lyrics: 'Привет, как дела?' })
    expect(ambiguous.language).toMatchObject({ value: 'unknown', source: 'none' })
    expect(ambiguous.windows.lid).toBe(0)

    const voxText = buildWaveClassifierSignals({
      ast: vocals,
      lid: [voxWindow(0, { 77: 0.99 }), voxWindow(1, { 77: 0.99 })],
      lyrics: ENGLISH_TEXT,
    })
    expect(voxText.language).toMatchObject({ value: 'foreign', source: 'text' })
    expect(voxText.windows.lid).toBe(0)
  })
})
