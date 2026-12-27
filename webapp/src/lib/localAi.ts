/**
 * Integration with Chrome's built-in local AI model (Prompt API / Gemini Nano).
 *
 * Supports both the standard `globalThis.LanguageModel` API and the earlier
 * `globalThis.ai.languageModel` namespace. Never makes any network calls.
 *
 * Preference modes:
 *  - 'auto' (default): automatically used when the model is immediately available
 *  - 'on': enabled explicitly (attempts to use downloadable/available model)
 *  - 'off': disabled explicitly
 */
import { readonly, ref } from 'vue'

export type LocalAiPref = 'auto' | 'on' | 'off'
export type LocalAiAvailability = 'available' | 'downloadable' | 'downloading' | 'unavailable' | 'checking'

interface ChromeLanguageModelSession {
  prompt(input: string, opts?: { signal?: AbortSignal }): Promise<string>
  destroy?: () => void
}

interface ChromeLanguageModelApi {
  availability?: () => Promise<string>
  capabilities?: () => Promise<{ available?: string }>
  create(opts?: {
    systemPrompt?: string
    initialPrompts?: { role: string; content: string }[]
    signal?: AbortSignal
  }): Promise<ChromeLanguageModelSession>
}

const STORAGE_KEY = 'fiio-disc-host.local-ai.v1'

function getApi(): ChromeLanguageModelApi | null {
  const g = globalThis as unknown as {
    LanguageModel?: ChromeLanguageModelApi
    ai?: { languageModel?: ChromeLanguageModelApi }
  }
  if (g.LanguageModel && typeof g.LanguageModel.create === 'function') return g.LanguageModel
  if (g.ai?.languageModel && typeof g.ai.languageModel.create === 'function') return g.ai.languageModel
  return null
}

function loadPref(): LocalAiPref {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === 'on' || raw === 'off' || raw === 'auto') return raw
  } catch {
    // Ignore storage errors.
  }
  return 'auto'
}

const prefRef = ref<LocalAiPref>(loadPref())
const availabilityRef = ref<LocalAiAvailability>('checking')
const detailRef = ref('')
const apiSourceRef = ref<'LanguageModel' | 'ai.languageModel' | 'none'>('none')
const rawStatusRef = ref('')

export const localAiPref = readonly(prefRef)
export const localAiAvailability = readonly(availabilityRef)
export const localAiDetail = readonly(detailRef)
export const localAiApiSource = readonly(apiSourceRef)
export const localAiRawStatus = readonly(rawStatusRef)

export function setLocalAiPref(pref: LocalAiPref): void {
  prefRef.value = pref
  try {
    localStorage.setItem(STORAGE_KEY, pref)
  } catch {
    // Ignore storage errors.
  }
}

export function isLocalAiActive(): boolean {
  if (prefRef.value === 'off') return false
  if (prefRef.value === 'on') {
    return availabilityRef.value === 'available' || availabilityRef.value === 'downloadable'
  }
  // 'auto': turn on automatically when the model is immediately available.
  return availabilityRef.value === 'available'
}

function normalizeAvailability(raw: string | undefined): LocalAiAvailability {
  const val = (raw ?? '').toLowerCase()
  if (val === 'available' || val === 'readily') return 'available'
  if (val === 'downloading') return 'downloading'
  if (val === 'downloadable' || val === 'after-download') return 'downloadable'
  return 'unavailable'
}

let probed: Promise<LocalAiAvailability> | null = null

export async function probeLocalAi(force = false): Promise<LocalAiAvailability> {
  if (probed && !force) return probed
  probed = (async () => {
    const g = globalThis as unknown as {
      LanguageModel?: ChromeLanguageModelApi
      ai?: { languageModel?: ChromeLanguageModelApi }
    }
    const isSecure = typeof window !== 'undefined' ? window.isSecureContext : true
    const api = getApi()
    apiSourceRef.value = g.LanguageModel && typeof g.LanguageModel.create === 'function'
      ? 'LanguageModel'
      : g.ai?.languageModel && typeof g.ai.languageModel.create === 'function'
        ? 'ai.languageModel'
        : 'none'
    if (!isSecure) {
      rawStatusRef.value = 'insecure-context'
      detailRef.value = 'Requires HTTPS (or localhost) secure context.'
      availabilityRef.value = 'unavailable'
      return 'unavailable'
    }
    if (!api) {
      rawStatusRef.value = 'api-missing'
      detailRef.value = 'Prompt API not exposed by this browser. Enable Gemini Nano flags in Chrome 138+.'
      availabilityRef.value = 'unavailable'
      return 'unavailable'
    }
    try {
      if (typeof api.availability === 'function') {
        const raw = await api.availability()
        rawStatusRef.value = String(raw)
        availabilityRef.value = normalizeAvailability(raw)
      } else if (typeof api.capabilities === 'function') {
        const cap = await api.capabilities()
        rawStatusRef.value = String(cap?.available ?? '')
        availabilityRef.value = normalizeAvailability(cap?.available)
      } else {
        rawStatusRef.value = 'present'
        availabilityRef.value = 'available'
      }
      detailRef.value =
        availabilityRef.value === 'available'
          ? 'Ready to generate playlist titles locally.'
          : availabilityRef.value === 'downloadable'
            ? 'Model is supported and needs to be downloaded in Chrome.'
            : availabilityRef.value === 'downloading'
              ? 'Chrome is currently downloading the local model.'
              : `Chrome reported status: "${rawStatusRef.value || 'unavailable'}".`
    } catch (err) {
      rawStatusRef.value = 'error'
      detailRef.value = err instanceof Error ? err.message : String(err)
      availabilityRef.value = 'unavailable'
    }
    return availabilityRef.value
  })()
  return probed
}

/** Trigger Chrome to download/initialize the local model when supported. */
export async function triggerLocalAiDownload(): Promise<LocalAiAvailability> {
  const api = getApi()
  if (!api) return probeLocalAi(true)
  availabilityRef.value = 'downloading'
  detailRef.value = 'Requesting Chrome to download the local model…'
  try {
    const session = await api.create()
    try {
      session.destroy?.()
    } catch {
      // Ignore cleanup errors.
    }
  } catch (err) {
    detailRef.value = err instanceof Error ? err.message : String(err)
  }
  return probeLocalAi(true)
}

function cleanTitle(raw: string): string | null {
  const firstLine = (raw.split(/\r?\n/)[0] ?? '').trim()
  const stripped = firstLine
    .replace(/^["'«»“”`*\-•\d.\s]+/, '')
    .replace(/["'«»“”`.,!?;:\s]+$/, '')
    .trim()
  if (!stripped || stripped.length < 2 || stripped.length > 42) return null
  return stripped
}

export interface MixTitlePromptInput {
  kind: string
  defaultTitle: string
  artists: string[]
  genres: string[]
  lang: 'ru' | 'en'
}

/**
 * Ask Chrome's local model for a short, evocative 2–4 word playlist title.
 * Returns null on unavailability, timeout, or invalid output.
 */
export async function generateMixTitleWithLocalAi(input: MixTitlePromptInput): Promise<string | null> {
  const avail = await probeLocalAi()
  if (prefRef.value === 'off') return null
  if (prefRef.value === 'auto' && avail !== 'available') return null
  if (avail !== 'available' && avail !== 'downloadable') return null

  const api = getApi()
  if (!api) return null

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  let session: ChromeLanguageModelSession | null = null
  try {
    session = await api.create({
      systemPrompt:
        input.lang === 'ru'
          ? 'Ты придумываешь короткие красивые названия для музыкальных плейлистов в стиле стримингового сервиса. Отвечай ТОЛЬКО названием из 2–4 слов, без кавычек и пояснений.'
          : 'You invent short, evocative titles for music streaming playlists. Reply ONLY with a 2–4 word title, no quotes or explanations.',
      signal: controller.signal,
    })
    const artists = input.artists.slice(0, 4).join(', ')
    const genres = input.genres.slice(0, 3).join(', ')
    const prompt =
      input.lang === 'ru'
        ? `Тип подборки: ${input.defaultTitle}. Жанры: ${genres || 'разные'}. Исполнители: ${artists || 'разные'}. Придумай название:`
        : `Mix kind: ${input.defaultTitle}. Genres: ${genres || 'mixed'}. Artists: ${artists || 'various'}. Invent a title:`
    const out = await session.prompt(prompt, { signal: controller.signal })
    return cleanTitle(out)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    try {
      session?.destroy?.()
    } catch {
      // Ignore cleanup errors.
    }
  }
}
