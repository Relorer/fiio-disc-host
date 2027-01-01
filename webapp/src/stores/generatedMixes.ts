/**
 * Reactive store for generated streaming-style mixes (inspired by `musik`).
 *
 * Runs 100% client-side in browser RAM with chunked async yielding so the UI
 * and USB servicing never stall. Shows live progress while generating, syncs
 * generated mixes into real player playlists (`hostState.playlists`) marked
 * with `generated: true`, and optionally enriches titles via Chrome's local AI.
 */
import { computed, ref } from 'vue'
import { buildGeneratedMixes, mixPeriodKey, type GeneratedMix } from '../domain/generatedMixes'
import { cardTransport } from '../gateway/address'
import { locale } from '../i18n'
import { generateMixTitleWithLocalAi, isLocalAiActive, probeLocalAi } from '../lib/localAi'
import { ensureClapIndexLoaded, getClapVector } from './clap'
import { dislikedSet, likedSet, syncGeneratedHostPlaylists } from './hostState'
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
const progressTextRef = ref('')
const progressPctRef = ref(0)
const seedOffsetRef = ref(0)
let loaded = false
let aiTitleRunning = false
let refreshInFlight = false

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
export const mixesProgressText = computed(() => progressTextRef.value)
export const mixesProgressPct = computed(() => progressPctRef.value)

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

const yieldFrame = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function syncToPlayerPlaylists(): Promise<void> {
  if (!cardTransport() || !mixesRef.value.length) return
  await syncGeneratedHostPlaylists(
    mixesRef.value.map((m) => ({
      id: m.id,
      title: m.aiTitle || m.title,
      paths: m.paths,
    })),
  )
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
      await yieldFrame()
    }
    if (changed) {
      mixesRef.value = updated
      saveStored()
      await syncToPlayerPlaylists()
    }
  } finally {
    aiTitleRunning = false
  }
}

export function refreshGeneratedMixes(force = false): void {
  loadStored()
  if (!tracks.value.length || refreshInFlight) return
  if (!force && !isStale(mixesRef.value)) {
    void generateAiTitlesForMixes()
    return
  }
  refreshInFlight = true
  refreshingRef.value = true
  const isRu = langCode() === 'ru'
  progressPctRef.value = 10
  progressTextRef.value = isRu ? 'Подготовка данных в памяти…' : 'Preparing track map in RAM…'

  void (async () => {
    try {
      if (force) seedOffsetRef.value += 1
      await yieldFrame()
      await ensureClapIndexLoaded()
      progressPctRef.value = 40
      progressTextRef.value = isRu ? 'Подбор треков для миксов…' : 'Building personalized mixes…'
      await yieldFrame()

      // Build entirely client-side from in-memory snapshot.
      const built = buildGeneratedMixes({
        tracks: tracks.value,
        stats: listeningStats.byPath,
        likes: likedSet.value,
        dislikes: dislikedSet.value,
        getVector: getClapVector,
        lang: langCode(),
        seedOffset: seedOffsetRef.value,
      })
      mixesRef.value = built
      saveStored()

      progressPctRef.value = 80
      progressTextRef.value = isRu ? 'Синхронизация с плейлистами…' : 'Syncing to Playlists…'
      await yieldFrame()
      await syncToPlayerPlaylists()

      progressPctRef.value = 100
      progressTextRef.value = ''
      void generateAiTitlesForMixes()
    } finally {
      refreshingRef.value = false
      refreshInFlight = false
    }
  })()
}

export function ensureGeneratedMixes(): void {
  loadStored()
  if (tracks.value.length && isStale(mixesRef.value)) refreshGeneratedMixes(false)
  else if (mixesRef.value.length) {
    void syncToPlayerPlaylists()
    void generateAiTitlesForMixes()
  }
}
