<script setup lang="ts" generic="T extends string">
import UiChips from './UiChips.vue'
const model = defineModel<T>({ required: true })
defineProps<{ label: string; options: readonly { value: T; text: string }[] }>()
</script>

<template>
  <div class="min-w-0">
    <UiChips v-model="model" class="phone:hidden" :label="label" :options="options" />
    <select v-model="model" class="ui-action hidden w-full bg-surface phone:block" :aria-label="label">
      <option v-for="option in options" :key="option.value" :value="option.value">{{ option.text }}</option>
    </select>
  </div>
</template>
