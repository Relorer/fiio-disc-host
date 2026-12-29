<script setup lang="ts">
import { computed } from 'vue'
const props = defineProps<{ id: string; name: string }>()
const animals = ['fox', 'panda', 'cat', 'bear', 'koala', 'rabbit', 'tiger', 'dog'] as const
const animal = computed(() => animals[parseInt(props.id.slice(4, 6), 16) % animals.length] ?? 'fox')
const fur = {
  fox: '#f17a31',
  panda: '#fff',
  cat: '#f6bb45',
  bear: '#b46b3e',
  koala: '#9eafbf',
  rabbit: '#fff',
  tiger: '#ff9c32',
  dog: '#f9dc9e',
}
</script>

<template>
  <svg class="avatar" viewBox="0 0 40 40" role="img" :aria-label="name">
    <title>{{ name }}</title>
    <circle cx="20" cy="20" r="20" :fill="'hsl(' + String(parseInt(id.slice(0, 4), 16) % 360) + ' 65% 82%)'" />
    <g :fill="fur[animal]">
      <g v-for="side in [1, -1]" :key="side" :transform="side === 1 ? '' : 'translate(40 0) scale(-1 1)'">
        <template v-if="animal === 'rabbit'">
          <ellipse cx="14" cy="12" rx="4" ry="10" transform="rotate(-12 14 12)" />
          <ellipse cx="14" cy="11" rx="2" ry="6" fill="#ffb5bb" />
        </template>
        <path v-else-if="animal === 'dog'" d="M15 10Q4 6 3 21Q4 29 12 23Z" fill="#975534" />
        <template v-else-if="animal === 'cat' || animal === 'fox'">
          <path d="M7 21 6 5Q14 7 18 14Z" />
          <path d="M9 15 8 8 14 12Z" fill="#944139" />
        </template>
        <template v-else>
          <circle
            cx="10"
            cy="13"
            :r="animal === 'koala' ? 8 : 6"
            :fill="animal === 'panda' ? '#272636' : fur[animal]"
          />
          <circle v-if="animal !== 'panda'" cx="10" cy="13" r="3.5" fill="#492739" opacity=".45" />
        </template>
      </g>
      <path v-if="animal === 'fox'" d="M4 23Q7 10 20 10T36 23L20 35Z" />
      <ellipse v-else cx="20" cy="22.5" rx="14" ry="12.5" />
    </g>
    <path
      v-if="animal === 'tiger' || animal === 'cat'"
      d="M14 11l3 5 1-6h4l1 6 3-5M6 22l6 2-6 2m28-4-6 2 6 2"
      fill="#7b4026"
    />
    <path v-if="animal === 'fox'" fill="#fff5df" d="M4 23Q14 20 20 28 26 20 36 23L20 35Z" />
    <ellipse v-else-if="animal !== 'koala'" cx="20" cy="28" rx="7" ry="5.5" fill="#fff7e7" />
    <ellipse v-if="animal === 'dog'" cx="13" cy="21" rx="5" ry="6" fill="#ac6e43" />
    <g v-for="x in [14, 26]" :key="x">
      <ellipse v-if="animal === 'panda'" :cx="x" cy="21.5" rx="4.3" ry="5" fill="#292638" />
      <circle :cx="x" cy="21" r="1.85" fill="#211e2c" />
      <circle :cx="x - 0.45" cy="20.5" r=".65" fill="white" />
    </g>
    <ellipse
      cx="20"
      cy="25.5"
      :rx="animal === 'koala' ? 3.2 : 2.4"
      :ry="animal === 'koala' ? 4 : 1.75"
      :fill="animal === 'rabbit' ? '#e68487' : '#302332'"
    />
    <path
      v-if="animal !== 'koala'"
      d="M20 27v1q-2 2-3 0m3 0q2 2 3 0"
      fill="none"
      stroke="#432938"
      stroke-width="1.1"
      stroke-linecap="round"
    />
  </svg>
</template>
