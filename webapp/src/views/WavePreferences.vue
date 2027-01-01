<script setup lang="ts">
/**
 * My Wave tuning: four preference axes (mood, language, familiarity, activity)
 * as native radio chips. Changes apply at once, Reset restores the defaults.
 */
import {
  ACTIVITIES,
  FAMILIARITIES,
  LANGUAGES,
  MOODS,
  type WaveActivity,
  type WaveFamiliarity,
  type WaveLanguage,
  type WaveMood,
} from '../domain/wavePreferences'
import { t, type MessageKey } from '../i18n'
import { resetWavePreferences, setWavePreference, wavePreferences } from '../stores/wavePreferences'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'

const MOOD_KEYS: Record<WaveMood, MessageKey> = {
  any: 'wave_pref_mood_any',
  energetic: 'wave_pref_mood_energetic',
  happy: 'wave_pref_mood_happy',
  calm: 'wave_pref_mood_calm',
  sad: 'wave_pref_mood_sad',
}
const LANGUAGE_KEYS: Record<WaveLanguage, MessageKey> = {
  any: 'wave_pref_language_any',
  ru: 'wave_pref_language_ru',
  foreign: 'wave_pref_language_foreign',
  instrumental: 'wave_pref_language_instrumental',
}
const FAMILIARITY_KEYS: Record<WaveFamiliarity, MessageKey> = {
  balanced: 'wave_pref_familiarity_balanced',
  favorites: 'wave_pref_familiarity_favorites',
  discovery: 'wave_pref_familiarity_discovery',
}
const ACTIVITY_KEYS: Record<WaveActivity, MessageKey> = {
  any: 'wave_pref_activity_any',
  workout: 'wave_pref_activity_workout',
  sleep: 'wave_pref_activity_sleep',
  work: 'wave_pref_activity_work',
}

function chooseMood(value: WaveMood): void {
  setWavePreference('mood', value)
}
function chooseLanguage(value: WaveLanguage): void {
  setWavePreference('language', value)
}
function chooseFamiliarity(value: WaveFamiliarity): void {
  setWavePreference('familiarity', value)
}
function chooseActivity(value: WaveActivity): void {
  setWavePreference('activity', value)
}
</script>

<template>
  <details
    class="wave-prefs group rounded-16 mb-24 border border-line bg-raised px-16 py-12"
    open
    data-testid="wave-preferences"
  >
    <summary
      class="wave-prefs-toggle flex min-h-(--ui-control) cursor-pointer list-none items-center gap-8 rounded-10 text-body font-semibold text-ink [&::-webkit-details-marker]:hidden"
    >
      <UiIcon name="sliders" class="size-16 rotate-90 text-muted" />
      <span>{{ t('wave_pref_title') }}</span>
      <UiIcon name="chevron" class="ml-auto size-16 text-muted transition-transform group-open:rotate-180" />
    </summary>
    <p class="mt-10 text-footnote text-muted">{{ t('wave_pref_hint') }}</p>
    <div class="mt-12 grid grid-cols-2 gap-x-24 gap-y-14 sheet:grid-cols-1">
      <fieldset class="min-w-0">
        <legend class="mb-6 p-0 text-footnote font-medium text-secondary">{{ t('wave_pref_mood') }}</legend>
        <div class="flex flex-wrap gap-6">
          <label
            v-for="value in MOODS"
            :key="value"
            class="wave-pref-chip inline-flex min-h-(--ui-control) cursor-pointer items-center justify-center rounded-full border px-14 py-6 text-footnote font-medium transition-colors duration-150 motion-reduce:transition-none"
            :class="
              wavePreferences.mood === value
                ? 'border-chip-on bg-chip-on text-chip-on-ink'
                : 'border-line text-secondary hover:bg-hover hover:text-ink'
            "
          >
            <input
              type="radio"
              class="sr-only"
              name="wave-mood"
              :value="value"
              :checked="wavePreferences.mood === value"
              @change="chooseMood(value)"
            />
            {{ t(MOOD_KEYS[value]) }}
          </label>
        </div>
      </fieldset>
      <fieldset class="min-w-0">
        <legend class="mb-6 p-0 text-footnote font-medium text-secondary">{{ t('wave_pref_language') }}</legend>
        <div class="flex flex-wrap gap-6">
          <label
            v-for="value in LANGUAGES"
            :key="value"
            class="wave-pref-chip inline-flex min-h-(--ui-control) cursor-pointer items-center justify-center rounded-full border px-14 py-6 text-footnote font-medium transition-colors duration-150 motion-reduce:transition-none"
            :class="
              wavePreferences.language === value
                ? 'border-chip-on bg-chip-on text-chip-on-ink'
                : 'border-line text-secondary hover:bg-hover hover:text-ink'
            "
          >
            <input
              type="radio"
              class="sr-only"
              name="wave-language"
              :value="value"
              :checked="wavePreferences.language === value"
              @change="chooseLanguage(value)"
            />
            {{ t(LANGUAGE_KEYS[value]) }}
          </label>
        </div>
      </fieldset>
      <fieldset class="min-w-0">
        <legend class="mb-6 p-0 text-footnote font-medium text-secondary">{{ t('wave_pref_familiarity') }}</legend>
        <div class="flex flex-wrap gap-6">
          <label
            v-for="value in FAMILIARITIES"
            :key="value"
            class="wave-pref-chip inline-flex min-h-(--ui-control) cursor-pointer items-center justify-center rounded-full border px-14 py-6 text-footnote font-medium transition-colors duration-150 motion-reduce:transition-none"
            :class="
              wavePreferences.familiarity === value
                ? 'border-chip-on bg-chip-on text-chip-on-ink'
                : 'border-line text-secondary hover:bg-hover hover:text-ink'
            "
          >
            <input
              type="radio"
              class="sr-only"
              name="wave-familiarity"
              :value="value"
              :checked="wavePreferences.familiarity === value"
              @change="chooseFamiliarity(value)"
            />
            {{ t(FAMILIARITY_KEYS[value]) }}
          </label>
        </div>
      </fieldset>
      <fieldset class="min-w-0">
        <legend class="mb-6 p-0 text-footnote font-medium text-secondary">{{ t('wave_pref_activity') }}</legend>
        <div class="flex flex-wrap gap-6">
          <label
            v-for="value in ACTIVITIES"
            :key="value"
            class="wave-pref-chip inline-flex min-h-(--ui-control) cursor-pointer items-center justify-center rounded-full border px-14 py-6 text-footnote font-medium transition-colors duration-150 motion-reduce:transition-none"
            :class="
              wavePreferences.activity === value
                ? 'border-chip-on bg-chip-on text-chip-on-ink'
                : 'border-line text-secondary hover:bg-hover hover:text-ink'
            "
          >
            <input
              type="radio"
              class="sr-only"
              name="wave-activity"
              :value="value"
              :checked="wavePreferences.activity === value"
              @change="chooseActivity(value)"
            />
            {{ t(ACTIVITY_KEYS[value]) }}
          </label>
        </div>
      </fieldset>
    </div>
    <div class="mt-14 flex flex-wrap items-center gap-12">
      <UiPillButton variant="secondary" icon="refresh" @click="resetWavePreferences">{{
        t('wave_pref_reset')
      }}</UiPillButton>
    </div>
  </details>
</template>

<style scoped>
.wave-prefs-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.wave-pref-chip:has(input:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
fieldset {
  border: 0;
  margin: 0;
  padding: 0;
}
</style>
