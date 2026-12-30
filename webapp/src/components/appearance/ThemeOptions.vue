<script setup lang="ts">
/** Three appearance choices with miniature app swatches in the chosen palettes (reference theme dialog). */
import UiChoiceGroup from '../../ui/UiChoiceGroup.vue'
import { computed } from 'vue'
import type { Swatch } from '../../domain/palettes'
import type { Appearance } from '../../domain/preferences'

const props = defineProps<{
  label: string
  value: Appearance
  labels: Record<Appearance, string>
  light: Swatch
  dark: Swatch
}>()
const emit = defineEmits<{ choose: [value: Appearance] }>()
const options = computed(() =>
  (['light', 'dark', 'system'] as const).map((value) => ({ value, text: props.labels[value] })),
)
const backgrounds = computed(() => ({
  light: `linear-gradient(90deg, ${props.light.surface} 20%, ${props.light.paper} 20%)`,
  dark: `linear-gradient(90deg, ${props.dark.surface} 20%, ${props.dark.paper} 20%)`,
  system: `linear-gradient(115deg, ${props.light.paper} 50%, ${props.dark.paper} 50%)`,
}))
</script>

<template>
  <UiChoiceGroup
    v-slot="{ value: id }"
    class="my-26"
    variant="cards"
    :label="label"
    :options="options"
    :model-value="value"
    @update:model-value="emit('choose', $event)"
  >
    <span
      aria-hidden="true"
      class="relative mb-10 block aspect-[1.3] overflow-hidden rounded-6 border border-[#80808040] after:absolute after:top-[20%] after:left-[28%] after:h-[55%] after:w-[59%] after:rounded-4 after:bg-[#8a8a8a55] after:content-['']"
      :style="{ background: backgrounds[id] }"
    />
  </UiChoiceGroup>
</template>
