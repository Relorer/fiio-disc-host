import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watch } from 'vue'

const KEY = 'fiio-disc-host.wave-preferences.v2'
const LEGACY_KEY = 'fiio-disc-host.wave-preferences.v1'

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
  }
}

async function load() {
  vi.resetModules()
  return import('../../src/stores/wavePreferences')
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('wave preferences store', () => {
  it('starts from the defaults with automatic language and empty storage', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'any',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(store.effectiveWavePreferences.value).toEqual({
      mood: 'any',
      language: 'foreign',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(store.autoWaveLanguage.value).toBe('foreign')
    expect(values.size).toBe(0)
    expect(store.WAVE_PREFERENCES_KEY).toBe(KEY)
    expect(store.LEGACY_WAVE_PREFERENCES_KEY).toBe(LEGACY_KEY)
  })

  it('restores every axis after a reload', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    let store = await load()
    store.setWavePreference('mood', 'calm')
    store.setWavePreference('language', 'ru')
    store.setWavePreference('familiarity', 'discovery')
    store.setWavePreference('activity', 'sleep')

    store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'calm',
      language: 'ru',
      familiarity: 'discovery',
      activity: 'sleep',
    })
    // Only the stored settings are in v2, keyed exactly as specified.
    expect([...values.keys()]).toEqual([KEY])
    expect(JSON.parse(values.get(KEY) ?? 'null')).toEqual({
      mood: 'calm',
      language: 'ru',
      familiarity: 'discovery',
      activity: 'sleep',
    })
  })

  it('resolves the effective profile reactively from the interface locale and player language', async () => {
    const { storage } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    const i18n = await import('../../src/i18n')
    expect(i18n.locale.value).toBe('en')
    expect(store.autoWaveLanguage.value).toBe('foreign')
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')

    // Other axes leave automatic language untouched.
    store.setWavePreference('mood', 'calm')
    store.setWavePreference('familiarity', 'discovery')
    store.setWavePreference('activity', 'sleep')
    expect(store.wavePreferences.value.language).toBe('auto')
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')

    // Adopting the player's language moves the automatic choice.
    i18n.adoptPlayerLanguage('ru')
    expect(i18n.locale.value).toBe('ru')
    expect(store.autoWaveLanguage.value).toBe('ru')
    expect(store.effectiveWavePreferences.value.language).toBe('ru')
    expect(store.wavePreferences.value.language).toBe('auto')

    // Pinning the current computed language saves it even though the effective value is unchanged,
    // then it no longer follows the interface.
    expect(store.setWavePreference('language', 'ru')).toBe(true)
    expect(store.wavePreferences.value.language).toBe('ru')
    expect(store.effectiveWavePreferences.value.language).toBe('ru')
    i18n.chooseLocale('en')
    expect(store.autoWaveLanguage.value).toBe('foreign')
    expect(store.effectiveWavePreferences.value.language).toBe('ru')

    // Choosing automatic again follows the interface.
    expect(store.setWavePreference('language', 'auto')).toBe(true)
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')
    i18n.chooseLocale('ru')
    expect(store.effectiveWavePreferences.value.language).toBe('ru')
  })

  it('compares the stored language mode so pinning the computed value notifies and persists', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')
    const seen: string[] = []
    watch(store.wavePreferences, (value) => seen.push(value.language), { flush: 'sync' })

    expect(store.setWavePreference('language', 'foreign')).toBe(true)
    expect(seen).toEqual(['foreign'])
    expect(store.wavePreferences.value.language).toBe('foreign')
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')
    expect(JSON.parse(values.get(KEY) ?? 'null')).toMatchObject({ language: 'foreign' })
    expect(store.setWavePreference('language', 'foreign')).toBe(false)
    expect(seen).toEqual(['foreign'])
  })

  it('replaces the profile atomically and ignores a repeated choice without notifying', async () => {
    const { storage } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    const seen: string[] = []
    watch(store.wavePreferences, (value) => seen.push(value.mood), { flush: 'sync' })

    expect(store.setWavePreference('mood', 'happy')).toBe(true)
    expect(seen).toEqual(['happy'])
    const first = store.wavePreferences.value
    expect(store.setWavePreference('mood', 'happy')).toBe(false)
    expect(seen).toEqual(['happy'])
    expect(store.wavePreferences.value).toBe(first)
  })

  it('ignores unknown values without touching state or storage', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    const seen: string[] = []
    watch(store.wavePreferences, (value) => seen.push(value.mood), { flush: 'sync' })

    expect(store.setWavePreference('mood', 'angry' as never)).toBe(false)
    expect(store.setWavePreference('language', 'bogus' as never)).toBe(false)
    expect(seen).toEqual([])
    expect(values.size).toBe(0)
    expect(store.wavePreferences.value.mood).toBe('any')
    expect(store.wavePreferences.value.language).toBe('auto')
  })

  it('resets to defaults, clears v2 and v1 and does not resurrect the old key after reload', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    let store = await load()
    store.setWavePreference('mood', 'sad')
    store.setWavePreference('language', 'ru')
    store.setWavePreference('activity', 'workout')
    values.set(LEGACY_KEY, JSON.stringify({ mood: 'calm', language: 'foreign' }))
    expect(values.has(KEY)).toBe(true)

    const seen: string[] = []
    watch(store.wavePreferences, (value) => seen.push(value.mood), { flush: 'sync' })
    store.resetWavePreferences()
    expect(seen).toEqual(['any'])
    expect(store.wavePreferences.value).toEqual({
      mood: 'any',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(values.has(KEY)).toBe(false)
    expect(values.has(LEGACY_KEY)).toBe(false)

    store = await load()
    expect(store.wavePreferences.value.mood).toBe('any')
    expect(store.wavePreferences.value.language).toBe('auto')
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')
  })

  it('clears both keys even when the profile is already the default', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    const defaults = JSON.stringify({
      mood: 'any',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    values.set(KEY, defaults)
    values.set(LEGACY_KEY, JSON.stringify({ mood: 'calm', language: 'ru' }))
    store.resetWavePreferences()
    expect(values.has(KEY)).toBe(false)
    expect(values.has(LEGACY_KEY)).toBe(false)
  })

  it('migrates v1 axes, pins explicit languages and treats v1 any as automatic', async () => {
    const explicit = memoryStorage({
      [LEGACY_KEY]: JSON.stringify({
        mood: 'energetic',
        language: 'ru',
        familiarity: 'discovery',
        activity: 'work',
      }),
    })
    vi.stubGlobal('localStorage', explicit.storage)
    let store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'energetic',
      language: 'ru',
      familiarity: 'discovery',
      activity: 'work',
    })
    expect(store.effectiveWavePreferences.value.language).toBe('ru')
    expect(JSON.parse(explicit.values.get(KEY) ?? 'null')).toEqual({
      mood: 'energetic',
      language: 'ru',
      familiarity: 'discovery',
      activity: 'work',
    })
    expect(explicit.values.has(LEGACY_KEY)).toBe(true)

    for (const language of ['foreign', 'instrumental'] as const) {
      const legacy = memoryStorage({ [LEGACY_KEY]: JSON.stringify({ language }) })
      vi.stubGlobal('localStorage', legacy.storage)
      store = await load()
      expect(store.wavePreferences.value.language).toBe(language)
      expect(store.effectiveWavePreferences.value.language).toBe(language)
    }

    const any = memoryStorage({
      [LEGACY_KEY]: JSON.stringify({ mood: 'calm', language: 'any', familiarity: 'favorites', activity: 'sleep' }),
    })
    vi.stubGlobal('localStorage', any.storage)
    store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'calm',
      language: 'auto',
      familiarity: 'favorites',
      activity: 'sleep',
    })
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')
    expect(JSON.parse(any.values.get(KEY) ?? 'null')).toMatchObject({ language: 'auto' })
  })

  it('prefers v2 over v1 and normalizes stored data, surviving broken JSON', async () => {
    const both = memoryStorage({
      [KEY]: JSON.stringify({ mood: 'happy', language: 'auto' }),
      [LEGACY_KEY]: JSON.stringify({ mood: 'sad', language: 'ru' }),
    })
    vi.stubGlobal('localStorage', both.storage)
    let store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'happy',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })

    const partial = memoryStorage({ [KEY]: JSON.stringify({ mood: 'energetic', language: 'bogus' }) })
    vi.stubGlobal('localStorage', partial.storage)
    store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'energetic',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })

    const broken = memoryStorage({
      [KEY]: '{not json',
      [LEGACY_KEY]: JSON.stringify({ mood: 'calm', language: 'ru' }),
    })
    vi.stubGlobal('localStorage', broken.storage)
    store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'any',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    // The broken value does not stop a new choice from being saved.
    store.setWavePreference('mood', 'calm')
    expect(JSON.parse(broken.values.get(KEY) ?? 'null')).toMatchObject({ mood: 'calm', language: 'auto' })

    const brokenLegacy = memoryStorage({ [LEGACY_KEY]: '{not json' })
    vi.stubGlobal('localStorage', brokenLegacy.storage)
    store = await load()
    expect(store.wavePreferences.value.language).toBe('auto')
  })

  it('falls back to defaults when storage is absent or reading throws', async () => {
    vi.stubGlobal('localStorage', undefined)
    let store = await load()
    expect(store.wavePreferences.value.mood).toBe('any')
    expect(store.wavePreferences.value.language).toBe('auto')
    store.setWavePreference('language', 'ru')
    expect(store.wavePreferences.value.language).toBe('ru')
    expect(store.effectiveWavePreferences.value.language).toBe('ru')

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
      removeItem: () => {
        throw new Error('denied')
      },
    })
    store = await load()
    expect(store.wavePreferences.value.language).toBe('auto')
    expect(store.effectiveWavePreferences.value.language).toBe('foreign')
  })

  it('keeps in-memory changes when storage refuses writes', async () => {
    const { storage, values } = memoryStorage()
    storage.setItem = () => {
      throw new Error('quota')
    }
    storage.removeItem = () => {
      throw new Error('quota')
    }
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    const seen: string[] = []
    watch(store.wavePreferences, (value) => seen.push(value.mood), { flush: 'sync' })

    expect(store.setWavePreference('mood', 'calm')).toBe(true)
    expect(store.wavePreferences.value.mood).toBe('calm')
    expect(seen).toEqual(['calm'])
    expect(values.has(KEY)).toBe(false)

    store.resetWavePreferences()
    expect(store.wavePreferences.value.mood).toBe('any')
    expect(store.wavePreferences.value.language).toBe('auto')
    expect(seen).toEqual(['calm', 'any'])
  })
})
