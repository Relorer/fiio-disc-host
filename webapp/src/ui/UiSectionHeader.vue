<script setup lang="ts">
import UiIcon from './UiIcon.vue'
defineProps<{ title: string; to?: string | undefined; count?: number | undefined; hideTitleOnPhone?: boolean }>()
</script>
<template>
  <div class="ui-section-head">
    <h2 class="flex items-center gap-8 text-title2 font-semibold" :class="{ 'phone:sr-only': hideTitleOnPhone }">
      <RouterLink v-if="to" :to="to" class="inline-flex items-center gap-6 hover:underline"
        >{{ title }}<UiIcon name="arrow" class="size-16"
      /></RouterLink>
      <template v-else>{{ title }}</template>
      <span v-if="count !== undefined" class="text-footnote font-normal text-muted tabular-nums">{{ count }}</span>
    </h2>
    <slot />
  </div>
</template>
