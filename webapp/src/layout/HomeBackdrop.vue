<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch, watchEffect } from 'vue'
import { sleeve, SLEEVE_TONES } from '../domain/artwork'
import { browserIsWave, browserTrack } from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import { nowPlaying } from '../stores/output'
import { prepareWave, upcomingTracks } from '../stores/wavePlayback'

const canvas = ref<HTMLCanvasElement>()
const bitmap = shallowRef<ImageBitmap>()
const size = ref({ width: 0, height: 0 })
const resize = new ResizeObserver(([entry]) => {
  if (entry) size.value = entry.contentRect
})
onMounted(() => {
  prepareWave()
  if (canvas.value) resize.observe(canvas.value)
})
onUnmounted(() => resize.disconnect())

const track = computed(() => {
  const now = nowPlaying.value
  if (now.state === 'playing' && now.track) return now.track
  if (browserTrack.value && browserIsWave()) return browserTrack.value
  return upcomingTracks.value[0]
})
const cover = computed(() => (track.value ? coverFor(track.value) : null))
watch(
  cover,
  async (blob, _, cleanup) => {
    bitmap.value = undefined
    if (!blob) return
    const request = new AbortController()
    let image: ImageBitmap | undefined
    cleanup(() => {
      request.abort()
      image?.close()
    })
    try {
      image = await createImageBitmap(blob)
      if (request.signal.aborted) image.close()
      else bitmap.value = image
    } catch {
      // Missing or unreadable art uses the record below.
    }
  },
  { immediate: true },
)

function record(ctx: CanvasRenderingContext2D, side: number, colour: string) {
  ctx.fillStyle = colour
  ctx.fillRect(0, 0, side, side)
  ctx.translate(side / 2, side / 2)
  const vinyl = ctx.createConicGradient(0, 0, 0)
  ;['#101016', '#44444a', '#121219', '#292931', '#101016', '#44444a', '#121219', '#292931', '#101016'].forEach((c, i) =>
    vinyl.addColorStop(i / 8, c),
  )
  ctx.fillStyle = vinyl
  ctx.beginPath()
  ctx.arc(0, 0, side * 0.46, 0, Math.PI * 2)
  ctx.fill()
  ctx.strokeStyle = '#ffffff10'
  for (let r = side * 0.19; r < side * 0.46; r += 5) {
    ctx.beginPath()
    ctx.arc(0, 0, r, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.fillStyle = colour
  ctx.beginPath()
  ctx.arc(0, 0, side * 0.17, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = '#111'
  ctx.beginPath()
  ctx.arc(0, 0, side * 0.014, 0, Math.PI * 2)
  ctx.fill()
}

// Cross-section of one cylindrical rib. Trace a ray through the curved
// front and the flat back to the artwork, in units of one rib width.
function glassProfile(pitch: number) {
  const index = 1.52
  const radius = 0.502
  return Array.from({ length: pitch }, (_, i) => {
    const x = (i + 0.5) / pitch - 0.5
    const angle = Math.asin(x / radius)
    const inside = angle - Math.asin(Math.sin(angle) / index)
    const thickness = 0.19 + radius * Math.cos(angle)
    const exitSin = index * Math.sin(inside)
    // Beyond the critical angle the back face reflects the surroundings.
    const exit = Math.asin(Math.max(-0.98, Math.min(0.98, exitSin)))
    const offset = -pitch * (thickness * Math.tan(inside) + 0.065 * Math.tan(exit))
    const reflectance = 0.043 + 0.957 * (1 - Math.cos(angle)) ** 5
    const rim = Math.min(1, Math.max(0, (Math.abs(exitSin) - 0.93) / 0.07))
    // Oblique view through the bevel: the artwork rises at the edge.
    const lift = pitch * (1 - Math.cos(angle)) * (0.17 + 0.26 * x)
    return { offset, lift, reflectance, rim, reflection: 2 * angle }
  })
}

// Refract the cover once on resize or track change. Only the light moves.
watchEffect(() => {
  const target = canvas.value
  const { width, height } = size.value
  if (!target || !width || !height) return
  const scale = Math.min(devicePixelRatio, 2, 1920 / width)
  const w = (target.width = Math.round(width * scale))
  const h = (target.height = Math.round(height * scale))
  const image = bitmap.value
  const pitch = Math.round(Math.max(44, Math.min(104, width / 13)) * scale)
  const aspect = image ? Math.min(1.6, Math.max(1, image.width / image.height)) : 1
  const side = Math.ceil(Math.max(h + pitch, (w * 0.74) / aspect))
  const source = document.createElement('canvas')
  source.width = Math.round(side * aspect)
  source.height = side
  const src = source.getContext('2d')
  const ctx = target.getContext('2d')
  if (!src || !ctx) return
  if (image) {
    const zoom = Math.max(source.width / image.width, side / image.height)
    const dw = image.width * zoom
    const dh = image.height * zoom
    src.drawImage(image, (source.width - dw) / 2, (side - dh) / 2, dw, dh)
  } else {
    const title = track.value?.album || track.value?.title || null
    record(src, side, SLEEVE_TONES[sleeve(title).palette] ?? SLEEVE_TONES[0])
  }
  src.resetTransform()
  src.filter = `blur(${pitch * 0.013}px)`
  src.drawImage(source, 0, 0)
  const left = Math.round(Math.max(w - source.width, w * 0.66 - source.width / 2))
  const top = (side - h) / 2
  const profile = glassProfile(pitch)
  const pixels = src.getImageData(0, 0, source.width, side).data
  const result = ctx.createImageData(w, h)
  const out = result.data
  // Fixed grain keeps the etched surface still while highlights move.
  let seed = 173
  for (let y = 0; y < h; y++) {
    const v = y / h
    for (let x = Math.max(0, left); x < w; x++) {
      const rib = profile[x % pitch]
      if (!rib) continue
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const grain = seed / 4294967296 - 0.5
      const sample = Math.min(source.width - 1, Math.max(0, x - left + rib.offset + grain * scale * 1.6))
      const sx = Math.floor(sample)
      const frac = sample - sx
      const sy = Math.floor(top + y + rib.lift + (seed & 255) / 256)
      const pos = (sy * source.width + sx) * 4
      const next = sx + 1 < source.width ? pos + 4 : pos
      // An angled softbox reflected in each flute, with a dark return edge.
      const ray = rib.reflection + (x / w - 0.65) * 0.85 + (v - 0.4) * 0.46
      const delta = ray + 1.72
      const strip = 1 / (1 + delta * delta * 62)
      const broad = 1 / (1 + (ray - 0.96) ** 2 * 4)
      const light = 10 + strip * 175 + broad * 92 + (ray < 0 ? 190 : 6) * rib.rim
      const reflection = rib.reflectance + (1 - rib.reflectance) * (0.52 * strip + 0.22 * broad + 0.72 * rib.rim)
      const dest = (y * w + x) * 4
      for (let c = 0; c < 3; c++) {
        const colour = (pixels[pos + c] ?? 0) * (1 - frac) + (pixels[next + c] ?? 0) * frac
        out[dest + c] = colour * (1 - reflection) + light * reflection + grain * 10
      }
      out[dest + 3] = 255
    }
  }
  ctx.putImageData(result, 0, 0)
  target.parentElement?.style.setProperty('--pitch', `${(pitch * width) / w}px`)
})
</script>
<template>
  <div class="home-backdrop" aria-hidden="true">
    <canvas ref="canvas" />
  </div>
</template>
<style scoped>
.home-backdrop {
  position: absolute;
  inset: 0 0 auto;
  height: calc(var(--ui-topbar) + var(--wave-height) + 145px);
  z-index: -1;
  pointer-events: none;
  overflow: hidden;
  mask-image: linear-gradient(transparent, #0005 10%, black 28%, black 46%, transparent 98%);
}
canvas {
  width: 100%;
  height: 100%;
  mask-image: linear-gradient(90deg, transparent 26%, #0001 35%, black 62%);
}
.home-backdrop::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent 6%, #e8faff15 14%, #fff6 18%, #d7efff19 21%, transparent 42%) 0 0 /
    var(--pitch) 100%;
  mask-image: radial-gradient(ellipse 32% 62% at 75% 38%, black, transparent);
  mix-blend-mode: screen;
}
@media (prefers-reduced-motion: no-preference) {
  .home-backdrop::after {
    animation: sheen 12s ease-in-out infinite alternate;
  }
}
@keyframes sheen {
  from {
    transform: translateX(calc(var(--pitch) * -0.07));
    opacity: 0.32;
  }
  55% {
    opacity: 0.8;
  }
  to {
    transform: translateX(calc(var(--pitch) * 0.44));
    opacity: 0.18;
  }
}
@media (max-width: 680px) {
  canvas {
    mask-image: linear-gradient(90deg, transparent, #0003 46%, #000b 78%, black);
  }
}
@media (prefers-contrast: more), (forced-colors: active) {
  .home-backdrop {
    display: none;
  }
}
</style>
