<script setup lang="ts">
import ArtworkSleeve from '../artwork/ArtworkSleeve.vue'
import CoverCanvas from '../artwork/CoverCanvas.vue'

defineProps<{ trackKey?: string | null; title: string; cover: Blob | null }>()
</script>

<template>
  <div class="wave-cover" aria-hidden="true" data-testid="wave-cover">
    <Transition name="wave-cover">
      <div :key="trackKey ?? title" class="wave-cover-layer">
        <ArtworkSleeve :title="title" />
        <CoverCanvas v-if="cover" :blob="cover" class="absolute inset-0" />
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.wave-cover {
  position: absolute;
  inset: 0;
  z-index: -1;
  isolation: isolate;
  overflow: hidden;
  background: var(--hero);
}
.wave-cover::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 2;
  background: linear-gradient(0deg, #0d1113ed, #0d111388 32%, transparent 76%);
  pointer-events: none;
}
.wave-cover-layer {
  position: absolute;
  inset: 0;
}
@media (prefers-reduced-motion: no-preference) {
  .wave-cover-enter-active {
    z-index: 1;
    transition: opacity 600ms ease;
  }
  .wave-cover-enter-from {
    opacity: 0;
  }
  .wave-cover-leave-active {
    z-index: 0;
    transition: opacity 1ms 600ms;
  }
  .wave-cover-leave-to {
    opacity: 0;
  }
}
</style>
