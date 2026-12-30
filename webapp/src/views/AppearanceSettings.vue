<script setup lang="ts">
/**
 * The Settings page's appearance (owner, 2026-09-30/10-01: from the dialog to
 * the page): theme and its tone, text size and the interface language, kept
 * in this browser. The player's own language is set on the player.
 */
import { computed } from 'vue'
import UiChoiceGroup from '../ui/UiChoiceGroup.vue'
import PaletteOptions from '../components/appearance/PaletteOptions.vue'
import TextSizeOptions from '../components/appearance/TextSizeOptions.vue'
import ThemeOptions from '../components/appearance/ThemeOptions.vue'
import { DARK_PALETTES, LIGHT_PALETTES, SWATCHES } from '../domain/palettes'
import { chooseLocale, locale, t, type Locale } from '../i18n'
import {
  appearance,
  chooseAppearance,
  chooseDarkPalette,
  chooseLightPalette,
  chooseSnowfall,
  chooseTextSize,
  darkActive,
  darkPalette,
  lightPalette,
  snowfall,
  textSize,
} from '../stores/appearance'

const lightNames = computed(() => ({
  sage: t('palette_sage'),
  paper: t('palette_paper'),
  mist: t('palette_mist'),
  snow: t('palette_snow'),
  white: t('palette_white'),
}))
const sizeNames = computed(() => ({
  compact: t('text_size_compact'),
  standard: t('text_size_standard'),
  large: t('text_size_large'),
  'extra-large': t('text_size_extra_large'),
}))
/** Each language by its own name. */
const LANGUAGES = [
  { value: 'en', text: 'English', lang: 'en' },
  { value: 'ru', text: 'Русский', lang: 'ru' },
] as const satisfies readonly { value: Locale; text: string; lang: Locale }[]
const darkNames = computed(() => ({
  charcoal: t('palette_charcoal'),
  olive: t('palette_olive'),
  graphite: t('palette_graphite'),
  frost: t('palette_snow'),
  espresso: t('palette_espresso'),
}))
</script>

<template>
  <div class="grid max-w-560 gap-0" data-testid="settings-appearance">
    <ThemeOptions
      :label="t('appearance')"
      :value="appearance"
      :labels="{ light: t('light'), dark: t('dark'), system: t('system') }"
      :light="SWATCHES[lightPalette]"
      :dark="SWATCHES[darkPalette]"
      @choose="chooseAppearance"
    />
    <!-- Tones of the theme in effect only (owner, round 10). -->
    <template v-if="darkActive">
      <h3 class="mt-4 mb-10 text-body font-semibold">{{ t('palette_tone_dark') }}</h3>
      <PaletteOptions
        :label="t('palette_tone_dark')"
        :options="DARK_PALETTES"
        :value="darkPalette"
        :names="darkNames"
        @choose="chooseDarkPalette"
      />
    </template>
    <template v-else>
      <h3 class="mt-4 mb-10 text-body font-semibold">{{ t('palette_tone_light') }}</h3>
      <PaletteOptions
        :label="t('palette_tone_light')"
        :options="LIGHT_PALETTES"
        :value="lightPalette"
        :names="lightNames"
        @choose="chooseLightPalette"
      />
    </template>
    <h3 class="mt-22 mb-10 text-body font-semibold">{{ t('text_size') }}</h3>
    <TextSizeOptions :label="t('text_size')" :value="textSize" :names="sizeNames" @choose="chooseTextSize" />
    <label class="mt-20 flex cursor-pointer items-center gap-10 rounded-10 border border-line bg-surface px-14 py-10">
      <input
        type="checkbox"
        :checked="snowfall"
        class="size-16 accent-accent"
        @change="chooseSnowfall(($event.target as HTMLInputElement).checked)"
      />
      <span class="min-w-0">
        <span class="block text-body font-medium text-ink">{{ t('snowfall_label') }}</span>
        <span class="block text-caption text-muted">{{ t('snowfall_hint') }}</span>
      </span>
    </label>
    <h3 class="mt-22 mb-10 text-body font-semibold">{{ t('language') }}</h3>
    <UiChoiceGroup
      variant="tiles"
      :label="t('language')"
      :model-value="locale"
      :options="LANGUAGES"
      @update:model-value="chooseLocale"
    />
  </div>
</template>
