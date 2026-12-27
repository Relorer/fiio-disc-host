/**
 * Reactive store for generated streaming-style mixes (inspired by `musik`).
 *
 * Persists mixes in localStorage, refreshes them automatically when the
 * daily/weekly period rolls over (or when the user clicks Refresh), and
 * optionally enriches titles with Chrome's built-in local AI model.
 */
import { computed, ref } from 'vue'
import { buildGeneratedMixes, mixPeriodKey, type GeneratedMix } from '../domain/generatedMixes'
import { locale } from '../i18n'
import { generateMixTitleWithLocalAi, isLocalAiActive, probeLocalAi } from '../lib/localAi'
import { getClapVector, hydrateClapIndex } from './clap'
import { dislikedSet, likedSet } from './hostState'
import { tracks } from './library'
import { listeningStats } from './stats'

const STORAGE_KEY = 'fiio-disc-host.generated-mixes.v1'

interface StoredMixes {
  version: number
  seedOffset: number
  mixes: GeneratedMix[]
}

const mixesRef = ref<GeneratedMix[]>([])
const refreshingRef = ref(false)
const seedOffsetRef = ref(0)
let loaded = false
let aiTitleRunning = false

function loadStored(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const data = JSON.parse(raw) as Partial<StoredMixes>
    if (Array.isArray(data.mixes)) mixesRef.value = data.mixes
    if (typeof data.seedOffset === 'number') seedOffsetRef.value = data.seedOffset
  } catch {
    // Ignore corrupt cache.
  }
}

function saveStored(): void {
  try {
    const payload: StoredMixes = {
      version: 1,
      seedOffset: seedOffsetRef.value,
      mixes: mixesRef.value,
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore quota errors.
  }
}

export const generatedMixes = computed(() => mixesRef.value)
export const mixesRefreshing = computed(() => refreshingRef.value)

function isStale(mixes: readonly GeneratedMix[]): boolean {
  if (!mixes.length) return true
  const now = new Date()
  for (const mix of mixes) {
    if (mix.periodKey !== mixPeriodKey(mix.kind, now)) return true
  }
  return false
}

function langCode(): 'ru' | 'en' {
  return locale.value.toLowerCase().startsWith('ru') ? 'ru' : 'en'
}

export async function generateAiTitlesForMixes(): Promise<void> {
  if (aiTitleRunning) return
  await probeLocalAi()
  if (!isLocalAiActive()) return
  aiTitleRunning = true
  try {
    const lang = langCode()
    const byPath = new Map(tracks.value.flatMap((t) => (t.path ? [[t.path, t] as const] : [])))
    const updated: GeneratedMix[] = []
    let changed = false
    for (const mix of mixesRef.value) {
      if (mix.aiTitle) {
        updated.push(mix)
        continue
      }
      const artistSet = new Set<string>()
      const genreSet = new Set<string>()
      for (const p of mix.paths.slice(0, 12)) {
        const t = byPath.get(p)
        if (t?.artist) artistSet.add(t.artist)
        if (t?.genre) genreSet.add(t.genre)
      }
      const title = await generateMixTitleWithLocalAi({
        kind: mix.kind,
        defaultTitle: mix.title,
        artists: [...artistSet],
        genres: [...genreSet],
        lang,
      })
      if (title) {
        updated.push({ ...mix, aiTitle: title })
        changed = true
      } else {
        updated.push(mix)
      }
    }
    if (changed) {
      mixesRef.value = updated
      saveStored()
    }
  } finally {
    aiTitleRunning = false
  }
}

export function refreshGeneratedMixes(force = false): void {
  loadStored()
  if (!tracks.value.length) return
  if (!force && !isStale(mixesRef.value)) {
    void generateAiTitlesForMixes()
    return
  }
  refreshingRef.value = true
  try {
    if (force) seedOffsetRef.value += 1
    void hydrateClapIndex()
    mixesRef.value = buildGeneratedMixes({
      tracks: tracks.value,
      stats: listeningStats.byPath,
      likes: likedSet.value,
      dislikes: dislikedSet.value,
      getVector: getClapVector,
      lang: langCode(),
      seedOffset: seedOffsetRef.value,
    })
    saveStored()
    void generateAiTitlesForMixes()
  } finally {
    refreshingRef.value = false
  }
}

export function ensureGeneratedMixes(): void {
  loadStored()
  if (tracks.value.length && isStale(mixesRef.value)) refreshGeneratedMixes(false)
  else if (mixesRef.value.length) void generateAiTitlesForMixes()
}
