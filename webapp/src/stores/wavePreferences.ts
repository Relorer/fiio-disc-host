/**
 * The listener's My wave profile: one saved set of axes (mood, language,
 * familiarity, activity). Read synchronously at load time, before the first
 * prepareWave; storage failures never block an in-memory choice.
 */
import { readonly, ref } from 'vue'
import { normalizeWavePreferences, type WavePreferences } from '../domain/wavePreferences'
import { readPreference, writePreference } from '../lib/storage'

export const WAVE_PREFERENCES_KEY = 'fiio-disc-host.wave-preferences.v1'

function loadWavePreferences(): WavePreferences {
  const raw = readPreference(WAVE_PREFERENCES_KEY)
  if (raw === null) return normalizeWavePreferences(null)
  try {
    return normalizeWavePreferences(JSON.parse(raw))
  } catch {
    return normalizeWavePreferences(null)
  }
}

const profile = ref<WavePreferences>(loadWavePreferences())
/** The current profile; changes only through setWavePreference and resetWavePreferences. */
export const wavePreferences = readonly(profile)

/**
 * Sets one axis. Unknown values are ignored; choosing the current value again
 * touches neither the ref nor storage and does not notify subscribers.
 */
export function setWavePreference<K extends keyof WavePreferences>(axis: K, value: WavePreferences[K]): boolean {
  const candidate = normalizeWavePreferences({ ...profile.value, [axis]: value })
  if (candidate[axis] !== value) return false
  if (candidate[axis] === profile.value[axis]) return false
  profile.value = { ...profile.value, [axis]: candidate[axis] }
  writePreference(WAVE_PREFERENCES_KEY, JSON.stringify(candidate))
  return true
}

/** Restores the defaults and drops the saved key; works without storage. */
export function resetWavePreferences(): void {
  const next = normalizeWavePreferences(null)
  const current = profile.value
  const unchanged =
    current.mood === next.mood &&
    current.language === next.language &&
    current.familiarity === next.familiarity &&
    current.activity === next.activity
  if (unchanged) {
    writePreference(WAVE_PREFERENCES_KEY, null)
    return
  }
  profile.value = next
  writePreference(WAVE_PREFERENCES_KEY, null)
}
