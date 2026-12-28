<script setup lang="ts">
import { computed } from 'vue'
import MixCover from '../components/home/MixCover.vue'
import { playlistCover } from '../domain/generatedMixes'
import { generatedMixes } from '../stores/generatedMixes'
const props = defineProps<{ name: string; paths?: readonly string[]; mixId?: string }>()
const lettering = computed(() => {
  const words = props.name.trim().split(/\s+/)
  if (props.name.length <= 20 && words.every((word) => word.length <= 9)) return props.name
  const letters = words.length === 1 ? Array.from(props.name) : words.map((word) => Array.from(word)[0])
  return letters.slice(0, 3).join('').toUpperCase()
})
const art = computed(() => {
  const mix = props.mixId ? generatedMixes.value.find((m) => m.id === props.mixId) : undefined
  if (mix) return { coverStyle: mix.coverStyle, coverPaths: mix.coverPaths, seed: mix.seed, palette: mix.palette }
  return { ...playlistCover(props.name), coverStyle: 'combined' as const, coverPaths: props.paths?.slice(0, 8) ?? [] }
})
</script>
<template>
  <MixCover aria-hidden="true" v-bind="art" :title="lettering" class="[&_p]:line-clamp-4 [&_p]:wrap-anywhere" />
</template>
