<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { coverColours, fromLch, hex, type CoverColours } from '../../domain/coverColours'
import { drawWaveSleeve } from './waveSleeve'

const props = defineProps<{ cover: Blob | null; playing: boolean }>()
const sleeve = ref<HTMLCanvasElement>()
const colours = shallowRef<CoverColours>()
const tones = computed(() => {
  const pair = colours.value
  if (!pair || pair.grey) return
  return { '--cover-a': hex(fromLch(pair.first)), '--cover-b': hex(fromLch(pair.second)) }
})

// A square crop preserves the proportions of non-square scans. Sample just that
// part, so a border outside the printed area cannot dominate the background.
function printCover(ctx: CanvasRenderingContext2D, image: ImageBitmap): CoverColours | undefined {
  const side = Math.min(image.width, image.height)
  const x = (image.width - side) / 2
  const y = (image.height - side) / 2
  ctx.clearRect(0, 0, 48, 48)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, x, y, side, side, 0, 0, 48, 48)
  const samples = ctx.getImageData(0, 0, 48, 48).data
  // Some files carry an entirely blank image in place of artwork.
  if (samples.every((value, i) => value === samples[i % 4])) return
  const size = ctx.canvas.width
  ctx.clearRect(0, 0, size, size)
  ctx.drawImage(image, x, y, side, side, 0, 0, size, size)
  return coverColours(samples)
}

// Keep one fixed-resolution print and release the decoded image even if a
// different track arrived first. Resizing and theme changes only affect CSS.
watch([sleeve, () => props.cover], async ([canvas, blob], _, cleanup) => {
  const ctx = canvas?.getContext('2d')
  if (!ctx) return
  if (blob) {
    const request = new AbortController()
    cleanup(() => request.abort())
    let image: ImageBitmap | undefined
    try {
      image = await createImageBitmap(blob)
      if (request.signal.aborted) return
      colours.value = printCover(ctx, image)
      if (colours.value) return
    } catch {
      if (request.signal.aborted) return
    } finally {
      image?.close()
    }
  }
  colours.value = undefined
  drawWaveSleeve(ctx)
})
</script>

<template>
  <div class="home-backdrop" aria-hidden="true" :style="tones">
    <svg viewBox="0 0 1200 400" preserveAspectRatio="none" fill="none" class="wave-lines">
      <path
        v-for="i in 28"
        :key="i"
        :d="`M-20 ${290 + i * 6} C280 ${520 - i * 4} 370 ${85 + i * 12} 645 ${220 + i * 5} S980 ${430 - i * 14} 1240 ${100 + i * 5}`"
      />
    </svg>
    <div class="record" :class="{ 'is-playing': playing }">
      <div class="vinyl" />
      <div class="sleeve">
        <canvas ref="sleeve" width="800" height="800" :data-cover="colours ? 'album' : 'wave'" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.home-backdrop {
  --cover-a: #f57955;
  --cover-b: #52577d;
  grid-area: 1 / 1;
  align-self: center;
  justify-self: end;
  width: min(28cqw, 360px);
  margin-block: min(4.5cqw, 58px);
  margin-right: 20cqw;
  pointer-events: none;
}
.home-backdrop::before,
.wave-lines {
  position: absolute;
  inset: 0;
  z-index: -1;
  width: 100%;
  height: 100%;
}
.home-backdrop::before {
  content: '';
  background:
    linear-gradient(
      105deg,
      color-mix(in srgb, var(--paper) 86%, transparent) 5%,
      color-mix(in srgb, var(--paper) 76%, transparent) 35%,
      transparent 76%
    ),
    radial-gradient(ellipse 66% 135% at 75% 100%, color-mix(in srgb, var(--cover-a) 70%, transparent), transparent 82%),
    radial-gradient(ellipse 56% 125% at 95% 0%, color-mix(in srgb, var(--cover-b) 56%, transparent), transparent),
    color-mix(in srgb, var(--cover-a) 28%, var(--soft));
}
.wave-lines {
  stroke: var(--ink);
  stroke-width: 1;
  opacity: 0.14;
  mask-image: linear-gradient(120deg, transparent 31%, black 56%);
}
.record {
  position: relative;
  aspect-ratio: 1;
  transform: rotate(-6deg);
}
.sleeve {
  position: absolute;
  inset: 0;
  overflow: hidden;
  border-radius: 2.2%;
  background: #e9e5d9;
  box-shadow:
    0 1px 1px #0006,
    1px 4px 6px -2px #100b0b66,
    6px 18px 26px -9px #160d1166,
    10px 24px 54px -14px #1a10143d;
}
.sleeve canvas {
  width: 100%;
  height: 100%;
}
.sleeve::after {
  content: '';
  position: absolute;
  inset: 0;
  box-shadow:
    inset 0 1px 1px #fff6,
    inset 0 -1px 1px #0004,
    inset 1px 0 3px #0002;
  background:
    linear-gradient(90deg, #0002, #fff4 0.7%, #0002 1.6%, #fff2 2.5%, transparent 4%),
    linear-gradient(120deg, #fff2, transparent 35%, transparent 70%, #0001);
}
.vinyl {
  position: absolute;
  inset: 2%;
  transform: translate(48%, 3%);
  border-radius: 50%;
  background:
    repeating-radial-gradient(circle closest-side, #ffffff12, #07070925 1px, transparent 2px, #0004 3px),
    repeating-conic-gradient(
      from 25deg,
      #101013,
      #3e3d40 23deg,
      #131315 47deg,
      #08080b 80deg,
      #262629 121deg,
      #545459 134deg,
      #151517 155deg,
      #101013 180deg
    );
  box-shadow:
    inset 0 0 0 2px #111,
    inset 0 0 0 3px #ffffff38,
    inset 0 0 0 6px #101012,
    0 2px 3px #0007,
    4px 14px 24px -8px #120f1366;
  transition: transform 650ms cubic-bezier(0.22, 0.61, 0.36, 1);
}
.is-playing .vinyl {
  transform: translate(57%, 3%);
}
.vinyl::before,
.vinyl::after {
  content: '';
  position: absolute;
  border-radius: 50%;
}
.vinyl::before {
  inset: 11%;
  border: 2px solid #0606077a;
  box-shadow:
    0 0 0 1px #fff1,
    inset 0 0 0 1px #fff1;
}
.vinyl::after {
  inset: 32%;
  background:
    radial-gradient(circle closest-side, #0d0d10 7%, transparent 8% 49%, #1112 50%, #fff3 52%, transparent 54%),
    var(--cover-a);
  box-shadow:
    0 0 0 3px #08080b,
    0 0 0 4px #fff2,
    0 0 0 9px #08080bb3;
}
@container (max-width: 720px) {
  .home-backdrop {
    width: 26cqw;
    margin-right: 19cqw;
    margin-block: 36px;
  }
}
@container (max-width: 590px) {
  .home-backdrop {
    width: min(56cqw, 250px);
    justify-self: center;
    margin: 36px min(25cqw, 112px) 30px 0;
  }
  .home-backdrop::before {
    background:
      linear-gradient(0deg, var(--soft), color-mix(in srgb, var(--soft) 86%, transparent) 32%, transparent 70%),
      radial-gradient(ellipse 88% 70% at 0% 50%, color-mix(in srgb, var(--cover-a) 70%, transparent), transparent),
      color-mix(in srgb, var(--cover-b) 40%, var(--soft));
  }
  .wave-lines {
    height: 62%;
    opacity: 0.2;
    mask-image: linear-gradient(0deg, transparent, black 20%);
  }
}
@media (prefers-contrast: more), (forced-colors: active) {
  .home-backdrop {
    display: none;
  }
}
</style>
