<script setup lang="ts">
/**
 * A page's views as tabs in its heading (the Card section's since round 16;
 * Settings' since 2026-10-02, owner: more settings will come): links, so each
 * view has its address and Back returns to it.
 */
import type { RouteLocationRaw } from 'vue-router'

defineProps<{ label: string; tabs: readonly { to: RouteLocationRaw; text: string; current: boolean }[] }>()
</script>

<template>
  <nav :aria-label="label" class="ui-tabs">
    <RouterLink
      v-for="tab in tabs"
      :key="tab.text"
      :to="tab.to"
      class="ui-chip"
      :aria-current="tab.current ? 'page' : undefined"
      >{{ tab.text }}</RouterLink
    >
  </nav>
</template>
