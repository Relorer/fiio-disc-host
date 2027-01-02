import { readFileSync } from 'node:fs'
import { VOXLINGUA_LANGUAGE_CODES, MMS_LANGUAGE_CODES } from '../../src/domain/waveClassifiers'
import {
  currentWaveAdapterVersions,
  encodeWaveIndexMap,
  encodeWaveLocalRecord,
  makeWaveFileSignature,
  quantizeWaveScore,
  waveLyricsFingerprint,
  type WaveAdapterResult,
  type WaveIndexSnapshot,
  type WaveLyricsCheck,
  type WaveTrackRecord,
} from '../../src/stores/waveIndex'

export type WaveLidAdapter = 'mms-lid' | 'voxlingua-lid'
export type WaveSeedLyrics = 'absent' | 'ambiguous' | 'confident'

export interface WaveSeedEntry {
  path: string
  durationMs: number | null
  addedAt: number | null
  /** AST AudioSet label id -> score (0..1), for example { 137: 0.8, 280: 0.7 }. */
  ast?: Record<number, number>
  /** LID language outcome and optional adapter/source override. */
  language?: 'ru' | 'foreign'
  lidAdapter?: WaveLidAdapter
  lidSource?: 'audio' | 'lyrics'
  windows?: number
  lyrics?: WaveSeedLyrics
}

function quantizedSorted(labels: Record<number, number>, limit: number): [number, number][] {
  return Object.entries(labels)
    .map(([id, score]) => [Number(id), quantizeWaveScore(score)] as [number, number])
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, limit)
}

function astResult(entry: WaveSeedEntry): WaveAdapterResult | null {
  if (!entry.ast) return null
  const labels = quantizedSorted(entry.ast, 12)
  if (!labels.length) return null
  const top = labels[0]?.[1] ?? 0
  return {
    state: 'ok',
    labels,
    confidence: top >= 3500 ? 'high' : top >= 2000 ? 'medium' : 'low',
    source: 'audio',
    at: 1000,
    windows: entry.windows ?? 3,
  }
}

function lidResult(entry: WaveSeedEntry): WaveAdapterResult | null {
  if (!entry.language) return null
  const adapter = entry.lidAdapter ?? 'mms-lid'
  const codes = adapter === 'mms-lid' ? MMS_LANGUAGE_CODES : VOXLINGUA_LANGUAGE_CODES
  const russian = adapter === 'mms-lid' ? 'rus' : 'ru'
  const foreign = adapter === 'mms-lid' ? 'eng' : 'en'
  const code = entry.language === 'ru' ? russian : foreign
  const labelId = Math.max(0, codes.indexOf(code))
  const source = entry.lidSource ?? (entry.lyrics === 'confident' ? 'lyrics' : 'audio')
  const labels: [number, number][] = [
    [labelId, quantizeWaveScore(source === 'lyrics' ? 1 : 0.98)],
    [labelId === 0 ? 1 : 0, quantizeWaveScore(0.01)],
  ]
  return {
    state: 'ok',
    labels,
    confidence: 'high',
    source,
    at: 1100,
    ...(source === 'lyrics' ? { windows: 0 } : { windows: entry.windows ?? 3 }),
    ...(source === 'lyrics' ? { extra: { language: entry.language, code } } : {}),
  }
}

function lyricsCheck(entry: WaveSeedEntry): WaveLyricsCheck | undefined {
  if (!entry.lyrics) return undefined
  return {
    fp: waveLyricsFingerprint(entry.lyrics === 'absent' ? null : `${entry.path}:${entry.lyrics}`),
    state: entry.lyrics,
    at: 900,
  }
}

function snapshotFor(entries: readonly WaveSeedEntry[]): WaveIndexSnapshot {
  const tracks = new Map<string, WaveTrackRecord>()
  for (const entry of entries) {
    const results = new Map<string, WaveAdapterResult>()
    const ast = astResult(entry)
    if (ast) results.set('ast-audioset', ast)
    const lid = lidResult(entry)
    if (lid) results.set(entry.lidAdapter ?? 'mms-lid', lid)
    const lyrics = lyricsCheck(entry)
    if (!results.size && !lyrics) continue
    tracks.set(entry.path, {
      sig: makeWaveFileSignature(entry.durationMs, entry.addedAt),
      at: 2000,
      results,
      ...(lyrics ? { lyrics } : {}),
    })
  }
  return { adapters: currentWaveAdapterVersions(), tracks }
}

/** Local IndexedDB value (`wave-index-v1`) with complete card results. */
export function waveLocalRecord(entries: readonly WaveSeedEntry[]): unknown {
  return encodeWaveLocalRecord({
    card: { etag: null, snapshot: snapshotFor(entries) },
    pending: new Map(),
    errors: new Map(),
  })
}

/** Shared player index JSON (`.fiio-disc-host/wave-index.json`). */
export function waveIndexJson(entries: readonly WaveSeedEntry[]): string {
  return JSON.stringify(encodeWaveIndexMap(snapshotFor(entries)))
}

/** Valid same-origin package manifest matching the pinned adapters (no weights are served). */
export function waveModelManifest(): Record<string, unknown> {
  const source = JSON.parse(
    readFileSync(new URL('../../scripts/wave-models.manifest.json', import.meta.url), 'utf8'),
  ) as Record<string, unknown>
  return {
    format: source.format,
    version: source.version,
    runtime: source.runtime,
    profile: 'full',
    defaultLidAdapter: 'mms-lid',
    models: source.models,
  }
}
