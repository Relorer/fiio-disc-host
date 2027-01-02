/**
 * The listener's My wave profile: one saved set of axes (mood, language,
 * familiarity, activity). The stored language is a mode (`auto` follows the
 * interface locale); tuning reads a separate effective profile. Read
 * synchronously at load time, before the first prepareWave; storage failures
 * never block an in-memory choice.
 */
import { computed, readonly, ref } from 'vue'
import {
  migrateWavePreferencesV1,
  normalizeWavePreferenceSettings,
  resolveWaveLanguage,
  resolveWavePreferences,
  type WaveLanguage,
  type WavePreferenceSettings,
  type WavePreferences,
} from '../domain/wavePreferences'
import { locale } from '../i18n'
import { readPreference, writePreference } from '../lib/storage'

export const WAVE_PREFERENCES_KEY = 'fiio-disc-host.wave-preferences.v2'
export const LEGACY_WAVE_PREFERENCES_KEY = 'fiio-disc-host.wave-preferences.v1'

function loadWavePreferences(): WavePreferenceSettings {
  const raw = readPreference(WAVE_PREFERENCES_KEY)
  if (raw !== null) {
    try {
      return normalizeWavePreferenceSettings(JSON.parse(raw))
    } catch {
      return normalizeWavePreferenceSettings(null)
    }
  }
  const legacyRaw = readPreference(LEGACY_WAVE_PREFERENCES_KEY)
  if (legacyRaw === null) return normalizeWavePreferenceSettings(null)
  let migrated: WavePreferenceSettings
  try {
    migrated = migrateWavePreferencesV1(JSON.parse(legacyRaw))
  } catch {
    migrated = normalizeWavePreferenceSettings(null)
  }
  // Keep v1 until Reset clears both keys: v2 now takes precedence on every load.
  writePreference(WAVE_PREFERENCES_KEY, JSON.stringify(migrated))
  return migrated
}

const profile = ref<WavePreferenceSettings>(loadWavePreferences())
/** The stored profile, including whether language is still automatic. */
export const wavePreferences = readonly(profile)

/** What automatic language currently resolves to for the reactive interface locale. */
export const autoWaveLanguage = computed<WaveLanguage>(() => resolveWaveLanguage('auto', locale.value))

/** The effective profile for tuning: `auto` is resolved against the reactive interface locale. */
export const effectiveWavePreferences = computed<WavePreferences>(() =>
  resolveWavePreferences(profile.value, locale.value),
)

/**
 * Sets one axis. Unknown values are ignored; choosing the stored value again
 * touches neither the ref nor storage and does not notify subscribers. The
 * comparison uses the stored mode, so pinning the current effective language
 * still saves the explicit choice; other axes never pin language.
 */
export function setWavePreference<K extends keyof WavePreferenceSettings>(
  axis: K,
  value: WavePreferenceSettings[K],
): boolean {
  const candidate = normalizeWavePreferenceSettings({ ...profile.value, [axis]: value })
  if (candidate[axis] !== value) return false
  if (candidate[axis] === profile.value[axis]) return false
  profile.value = candidate
  writePreference(WAVE_PREFERENCES_KEY, JSON.stringify(candidate))
  return true
}

/** Restores the defaults (automatic language) and drops both saved keys; works without storage. */
export function resetWavePreferences(): void {
  const next = normalizeWavePreferenceSettings(null)
  const current = profile.value
  const unchanged =
    current.mood === next.mood &&
    current.language === next.language &&
    current.familiarity === next.familiarity &&
    current.activity === next.activity
  writePreference(WAVE_PREFERENCES_KEY, null)
  writePreference(LEGACY_WAVE_PREFERENCES_KEY, null)
  if (unchanged) return
  profile.value = next
}
