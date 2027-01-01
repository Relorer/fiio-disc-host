import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watch } from 'vue'

const KEY = 'fiio-disc-host.wave-preferences.v1'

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
  it('starts from the defaults with empty storage', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'any',
      language: 'any',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(values.size).toBe(0)
    expect(store.WAVE_PREFERENCES_KEY).toBe(KEY)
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
    // Only the four axes are stored, keyed exactly as specified.
    expect([...values.keys()]).toEqual([KEY])
    expect(JSON.parse(values.get(KEY) ?? 'null')).toEqual({
      mood: 'calm',
      language: 'ru',
      familiarity: 'discovery',
      activity: 'sleep',
    })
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
    expect(seen).toEqual([])
    expect(values.size).toBe(0)
    expect(store.wavePreferences.value.mood).toBe('any')
  })

  it('resets to defaults, clears the key and stays default after reload', async () => {
    const { storage, values } = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    let store = await load()
    store.setWavePreference('mood', 'sad')
    store.setWavePreference('activity', 'workout')
    expect(values.has(KEY)).toBe(true)

    const seen: string[] = []
    watch(store.wavePreferences, (value) => seen.push(value.mood), { flush: 'sync' })
    store.resetWavePreferences()
    expect(seen).toEqual(['any'])
    expect(store.wavePreferences.value).toEqual({
      mood: 'any',
      language: 'any',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(values.has(KEY)).toBe(false)

    store = await load()
    expect(store.wavePreferences.value.mood).toBe('any')
    expect(store.wavePreferences.value.activity).toBe('any')
  })

  it('normalizes stored data and survives broken JSON', async () => {
    const partial = memoryStorage({ [KEY]: JSON.stringify({ mood: 'energetic', language: 'bogus' }) })
    vi.stubGlobal('localStorage', partial.storage)
    let store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'energetic',
      language: 'any',
      familiarity: 'balanced',
      activity: 'any',
    })

    const broken = memoryStorage({ [KEY]: '{not json' })
    vi.stubGlobal('localStorage', broken.storage)
    store = await load()
    expect(store.wavePreferences.value).toEqual({
      mood: 'any',
      language: 'any',
      familiarity: 'balanced',
      activity: 'any',
    })
    // The broken value does not stop a new choice from being saved.
    store.setWavePreference('mood', 'calm')
    expect(JSON.parse(broken.values.get(KEY) ?? 'null')).toMatchObject({ mood: 'calm' })
  })

  it('falls back to defaults when storage is absent or reading throws', async () => {
    vi.stubGlobal('localStorage', undefined)
    let store = await load()
    expect(store.wavePreferences.value.mood).toBe('any')
    store.setWavePreference('language', 'ru')
    expect(store.wavePreferences.value.language).toBe('ru')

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
    expect(store.wavePreferences.value.language).toBe('any')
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
    expect(seen).toEqual(['calm', 'any'])
  })
})
