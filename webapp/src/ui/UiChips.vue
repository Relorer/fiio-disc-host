<script setup lang="ts" generic="T extends string">
/** A group of pressable chips (reference .chip); one value is active. */
const model = defineModel<T>({ required: true })
defineProps<{ label: string; options: readonly { value: T; text: string }[] }>()
</script>

<template>
  <div role="group" :aria-label="label" class="ui-tabs">
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      :aria-pressed="model === option.value"
      class="ui-chip"
      @click="model = option.value"
    >
      {{ option.text }}
    </button>
  </div>
</template>
