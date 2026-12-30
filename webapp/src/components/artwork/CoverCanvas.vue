<script setup lang="ts">
/**
 * Observed cover art drawn on a canvas. The gateway CSP allows no blob: or
 * data: image URLs, so the bytes are decoded with createImageBitmap and drawn
 * with object-fit: cover semantics at the device pixel ratio. The drawing
 * fades in once decoded; with `tone`, the image's two colours are emitted
 * for tinting around it.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { coverColours, type CoverColours } from '../../domain/coverColours'

const props = withDefaults(defineProps<{ blob: Blob; tone?: boolean }>(), { tone: false })
const emit = defineEmits<{ tone: [colours: CoverColours]; error: [] }>()
const canvas = ref<HTMLCanvasElement | null>(null)
const drawn = ref(false)
let bitmap: ImageBitmap | null = null
let resizeObserver: ResizeObserver | null = null
let visibilityObserver: IntersectionObserver | null = null
let visible = typeof IntersectionObserver !== 'function'
let pendingDecode = false
let decodeVersion = 0

/** Bucket target thumbnail dimensions (64, 96, 256, 512) to keep decoded GPU memory small. */
function targetBitmapSize(element: HTMLCanvasElement | null): number | null {
  if (!element) return null
  const ratio = Math.min(2, devicePixelRatio || 1)
  const needed = Math.max(element.clientWidth, element.clientHeight) * ratio
  if (needed <= 0) return null
  if (needed <= 64) return 64
  if (needed <= 96) return 96
  if (needed <= 256) return 256
  if (needed <= 512) return 512
  return null
}

function draw(): void {
  const element = canvas.value
  const context = element?.getContext('2d')
  if (!element || !context || !bitmap) return
  const ratio = Math.min(2, devicePixelRatio || 1)
  const width = Math.max(1, Math.round(element.clientWidth * ratio))
  const height = Math.max(1, Math.round(element.clientHeight * ratio))
  element.width = width
  element.height = height
  const scale = Math.max(width / bitmap.width, height / bitmap.height)
  const w = bitmap.width * scale
  const h = bitmap.height * scale
  context.imageSmoothingQuality = 'high'
  context.drawImage(bitmap, (width - w) / 2, (height - h) / 2, w, h)
  drawn.value = true
}

/** The cover's two colours for the page's backgrounds (domain/coverColours.ts), from a 48×48 copy. */
function sampleColours(image: ImageBitmap): CoverColours | null {
  const probe = document.createElement('canvas')
  probe.width = probe.height = 48
  const context = probe.getContext('2d', { willReadFrequently: true })
  if (!context) return null
  context.drawImage(image, 0, 0, 48, 48)
  return coverColours(context.getImageData(0, 0, 48, 48).data)
}

async function decode(blob: Blob): Promise<void> {
  const version = ++decodeVersion
  if (!visible) {
    pendingDecode = true
    return
  }
  pendingDecode = false
  try {
    const size = targetBitmapSize(canvas.value)
    const next = size
      ? await createImageBitmap(blob, { resizeWidth: size, resizeHeight: size, resizeQuality: 'medium' }).catch(() =>
          createImageBitmap(blob),
        )
      : await createImageBitmap(blob)
    if (version !== decodeVersion) {
      next.close()
      return
    }
    bitmap?.close()
    bitmap = next
    draw()
    if (props.tone) {
      const colours = sampleColours(next)
      if (colours) emit('tone', colours)
    }
  } catch {
    if (version !== decodeVersion) return
    bitmap?.close()
    bitmap = null
    drawn.value = false
    emit('error')
  }
}

onMounted(() => {
  const element = canvas.value
  if (element) {
    resizeObserver = new ResizeObserver(draw)
    resizeObserver.observe(element)
    // Decode right away if the element is near the viewport (avoid staying stuck at opacity-0).
    const rect = element.getBoundingClientRect()
    const nearViewport =
      rect.width > 0 && rect.height > 0 && rect.bottom >= -300 && rect.top <= (window.innerHeight || 900) + 300
    if (nearViewport || typeof IntersectionObserver !== 'function') {
      visible = true
    } else {
      visibilityObserver = new IntersectionObserver(
        (entries) => {
          const nowVisible = entries.some((entry) => entry.isIntersecting)
          if (nowVisible && !visible) {
            visible = true
            if (pendingDecode || !bitmap) void decode(props.blob)
          }
        },
        { rootMargin: '300px 0px' },
      )
      visibilityObserver.observe(element)
    }
  }
  void decode(props.blob)
})
watch(
  () => props.blob,
  (blob) => void decode(blob),
)
onBeforeUnmount(() => {
  decodeVersion++
  visibilityObserver?.disconnect()
  resizeObserver?.disconnect()
  bitmap?.close()
})
</script>

<template>
  <canvas
    ref="canvas"
    aria-hidden="true"
    class="block size-full will-change-transform [transition:opacity_400ms_ease-out,scale_800ms_cubic-bezier(.22,.61,.36,1)] motion-reduce:transition-none"
    :class="drawn ? 'opacity-100' : 'opacity-0'"
  />
</template>
