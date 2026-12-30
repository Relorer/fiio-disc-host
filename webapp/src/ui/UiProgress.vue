<script setup lang="ts">
defineProps<{ label: string; max: number; value?: number | undefined; variant?: 'thin' | 'standard' }>()
</script>
<template>
  <progress
    :class="variant === 'thin' ? 'block h-4 w-full accent-current' : 'ui-progress'"
    :aria-label="label"
    :max="max || 1"
    :value="value"
  />
</template>
