<script setup lang="ts">
import CollectionTabs from '../layout/CollectionTabs.vue'
import UiPageHeading from '../ui/UiPageHeading.vue'

defineProps<{ title: string; meta?: string | null }>()
</script>

<template>
  <UiPageHeading :title="title" :meta="meta">
    <template #tabs><CollectionTabs /></template>
    <template v-if="$slots.default" #default><slot /></template>
  </UiPageHeading>
</template>
