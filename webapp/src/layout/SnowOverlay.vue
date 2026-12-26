<script setup lang="ts">
/**
 * Subtle, non-intrusive ambient snowfall overlay.
 * Only a handful of small soft flakes drift near the top and side margins so
 * the center reading area stays clean. Respects prefers-reduced-motion.
 */
const FLAKES = [
  { left: '3%', size: 4, dur: 11, delay: -2, opacity: 0.42 },
  { left: '8%', size: 3, dur: 14, delay: -7, opacity: 0.3 },
  { left: '14%', size: 5, dur: 16, delay: -4, opacity: 0.36 },
  { left: '22%', size: 3, dur: 12, delay: -9, opacity: 0.24 },
  { left: '34%', size: 2.5, dur: 15, delay: -3, opacity: 0.2 },
  { left: '48%', size: 3, dur: 13, delay: -8, opacity: 0.18 },
  { left: '63%', size: 2.5, dur: 17, delay: -5, opacity: 0.2 },
  { left: '76%', size: 3, dur: 12, delay: -1, opacity: 0.26 },
  { left: '84%', size: 4, dur: 15, delay: -6, opacity: 0.34 },
  { left: '90%', size: 3, dur: 11, delay: -10, opacity: 0.32 },
  { left: '95%', size: 5, dur: 14, delay: -3, opacity: 0.42 },
  { left: '98%', size: 3, dur: 13, delay: -8, opacity: 0.28 },
]
</script>

<template>
  <div
    aria-hidden="true"
    class="pointer-events-none fixed inset-x-0 top-0 z-25 h-[42vh] overflow-hidden motion-reduce:hidden"
  >
    <span
      v-for="(flake, idx) in FLAKES"
      :key="idx"
      class="snow-flake absolute -top-8 rounded-full bg-[#dcebff] shadow-[0_0_6px_rgba(255,255,255,0.5)] dark:bg-white"
      :style="{
        left: flake.left,
        width: `${flake.size}px`,
        height: `${flake.size}px`,
        opacity: flake.opacity,
        animationDuration: `${flake.dur}s`,
        animationDelay: `${flake.delay}s`,
      }"
    />
  </div>
</template>

<style scoped>
.snow-flake {
  animation-name: gentle-snow;
  animation-timing-function: linear;
  animation-iteration-count: infinite;
}
@keyframes gentle-snow {
  0% {
    transform: translate3d(0, -10px, 0);
  }
  50% {
    transform: translate3d(14px, 22vh, 0);
  }
  100% {
    transform: translate3d(-10px, 46vh, 0);
    opacity: 0;
  }
}
</style>
