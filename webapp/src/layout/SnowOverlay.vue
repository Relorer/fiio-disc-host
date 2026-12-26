<script setup lang="ts">
/**
 * Subtle, non-intrusive ambient snowfall overlay.
 * Soft flakes drift gently along the top and side margins so the center
 * content stays calm and readable. Uses data-theme selectors so flakes stay
 * clearly visible on both light Snow and dark Frost palettes.
 */
const FLAKES = [
  { left: '2%', size: 6, dur: 11, delay: -2, opacity: 0.72 },
  { left: '6%', size: 4, dur: 14, delay: -7, opacity: 0.55 },
  { left: '11%', size: 7, dur: 16, delay: -4, opacity: 0.65 },
  { left: '17%', size: 4, dur: 12, delay: -9, opacity: 0.48 },
  { left: '24%', size: 5, dur: 15, delay: -3, opacity: 0.42 },
  { left: '36%', size: 4, dur: 13, delay: -8, opacity: 0.32 },
  { left: '52%', size: 4, dur: 17, delay: -5, opacity: 0.3 },
  { left: '68%', size: 4, dur: 12, delay: -1, opacity: 0.36 },
  { left: '78%', size: 5, dur: 15, delay: -6, opacity: 0.48 },
  { left: '84%', size: 6, dur: 11, delay: -10, opacity: 0.6 },
  { left: '90%', size: 5, dur: 14, delay: -3, opacity: 0.68 },
  { left: '94%', size: 7, dur: 16, delay: -8, opacity: 0.75 },
  { left: '97%', size: 4, dur: 13, delay: -4, opacity: 0.56 },
  { left: '44%', size: 3.5, dur: 18, delay: -11, opacity: 0.28 },
  { left: '14%', size: 5, dur: 13, delay: -1, opacity: 0.52 },
  { left: '87%', size: 4, dur: 12, delay: -5, opacity: 0.54 },
]
</script>

<template>
  <div
    aria-hidden="true"
    class="pointer-events-none fixed inset-x-0 top-0 z-40 h-[55vh] overflow-hidden motion-reduce:hidden"
  >
    <span
      v-for="(flake, idx) in FLAKES"
      :key="idx"
      class="snow-flake absolute -top-12 rounded-full"
      :style="{
        left: flake.left,
        width: `${flake.size}px`,
        height: `${flake.size}px`,
        '--flake-opa': String(flake.opacity),
        animationDuration: `${flake.dur}s`,
        animationDelay: `${flake.delay}s`,
      }"
    />
  </div>
</template>

<style scoped>
.snow-flake {
  background: radial-gradient(circle, #60a5fa 0%, #93c5fd 60%, rgba(147, 197, 253, 0) 100%);
  box-shadow: 0 0 8px rgba(96, 165, 250, 0.35);
  opacity: var(--flake-opa, 0.6);
  animation-name: gentle-snow;
  animation-timing-function: linear;
  animation-iteration-count: infinite;
}
:global(html[data-theme='dark']) .snow-flake {
  background: radial-gradient(circle, #ffffff 0%, #dbeafe 60%, rgba(219, 234, 254, 0) 100%);
  box-shadow: 0 0 8px rgba(255, 255, 255, 0.55);
}
@keyframes gentle-snow {
  0% {
    transform: translate3d(0, -12px, 0);
    opacity: 0;
  }
  12% {
    opacity: var(--flake-opa, 0.6);
  }
  50% {
    transform: translate3d(18px, 28vh, 0);
    opacity: var(--flake-opa, 0.6);
  }
  88% {
    opacity: calc(var(--flake-opa, 0.6) * 0.45);
  }
  100% {
    transform: translate3d(-12px, 56vh, 0);
    opacity: 0;
  }
}
</style>
