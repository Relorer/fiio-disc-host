<script setup lang="ts">
/** The text size steps as a row of samples, each drawn at its own body size; the pressed one is in use. */
import UiChoiceGroup from '../../ui/UiChoiceGroup.vue'
import { TEXT_SIZE_SAMPLE, TEXT_SIZES, type TextSize } from '../../domain/preferences'

defineProps<{ label: string; value: TextSize; names: Record<TextSize, string> }>()
const emit = defineEmits<{ choose: [value: TextSize] }>()
</script>

<template>
  <UiChoiceGroup
    v-slot="{ value: size }"
    variant="samples"
    :label="label"
    :options="TEXT_SIZES.map((value) => ({ value, text: names[value] }))"
    :model-value="value"
    @update:model-value="emit('choose', $event)"
  >
    <span
      aria-hidden="true"
      class="leading-none font-semibold text-ink"
      :style="{ fontSize: `${TEXT_SIZE_SAMPLE[size] + 6}px` }"
      >Aa</span
    >
  </UiChoiceGroup>
</template>
