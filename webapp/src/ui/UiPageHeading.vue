<script setup lang="ts">
import UiSkeleton from './UiSkeleton.vue'

defineProps<{ title: string; meta?: string | null }>()
</script>

<template>
  <div class="ui-title">
    <h1 :title="title">{{ title }}</h1>
    <p v-if="meta" :title="meta">{{ meta }}</p>
    <UiSkeleton v-else-if="meta === null" class="h-12 w-110" />
  </div>
  <div class="ui-stack-gap"><slot name="tabs" /></div>
  <div v-if="$slots.default" class="ui-stack-gap"><slot /></div>
</template>
