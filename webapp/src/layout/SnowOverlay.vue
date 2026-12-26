<script setup lang="ts">
/**
 * Subtle, non-intrusive ambient snowfall rendered on a lightweight canvas.
 * Completely isolated from theme CSS rules so it never interferes with light
 * or dark palettes. Stops when the tab is hidden or prefers-reduced-motion
 * is active.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { darkActive } from '../stores/appearance'
import { isPageVisible, onPageVisibilityChange } from '../lib/visibility'

interface Flake {
  x: number
  y: number
  r: number
  vy: number
  vx: number
  phase: number
  angle: number
  spin: number
  alpha: number
}

const canvasRef = ref<HTMLCanvasElement | null>(null)
let raf = 0
let stopVis: (() => void) | null = null
let flakes: Flake[] = []

function initFlakes(width: number, height: number): void {
  const count = 24
  flakes = Array.from({ length: count }, (_, i) => {
    // Concentrate softly along the left/right edges and top band so the center stays quiet.
    const edge = i % 3 !== 0
    const x = edge
      ? i % 2 === 0
        ? Math.random() * width * 0.24
        : width - Math.random() * width * 0.24
      : Math.random() * width
    return {
      x,
      y: Math.random() * height,
      r: 5 + Math.random() * 5.5,
      vy: 0.35 + Math.random() * 0.55,
      vx: (Math.random() - 0.5) * 0.25,
      phase: Math.random() * Math.PI * 2,
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * 0.018,
      alpha: 0.5 + Math.random() * 0.38,
    }
  })
}

function drawSnowflake(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, angle: number): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(angle)
  ctx.beginPath()
  for (let i = 0; i < 6; ++i) {
    const a = (i * Math.PI) / 3
    const cos = Math.cos(a)
    const sin = Math.sin(a)
    // Main arm
    ctx.moveTo(0, 0)
    ctx.lineTo(cos * r, sin * r)
    // Small side branches near the tip
    const bx = cos * (r * 0.62)
    const by = sin * (r * 0.62)
    const bl = r * 0.3
    ctx.moveTo(bx, by)
    ctx.lineTo(bx + Math.cos(a + 0.65) * bl, by + Math.sin(a + 0.65) * bl)
    ctx.moveTo(bx, by)
    ctx.lineTo(bx + Math.cos(a - 0.65) * bl, by + Math.sin(a - 0.65) * bl)
  }
  ctx.stroke()
  ctx.restore()
}

function draw(): void {
  const canvas = canvasRef.value
  if (!canvas || !isPageVisible()) {
    raf = 0
    return
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const width = canvas.clientWidth || window.innerWidth
  const height = canvas.clientHeight || Math.round(window.innerHeight * 0.65)
  ctx.clearRect(0, 0, width, height)

  const dark = darkActive.value
  ctx.strokeStyle = dark ? '#e8f1ff' : '#3b82f6'
  ctx.lineCap = 'round'
  ctx.lineWidth = 1.25
  for (const f of flakes) {
    f.phase += 0.015
    f.angle += f.spin
    f.y += f.vy
    f.x += f.vx + Math.sin(f.phase) * 0.25
    if (f.y > height + 14) {
      f.y = -14
      f.x = Math.random() * width
    }
    if (f.x < -14) f.x = width + 14
    else if (f.x > width + 14) f.x = -14

    // Gentle fade-out toward the bottom of the overlay.
    const fade = f.y > height * 0.7 ? Math.max(0, 1 - (f.y - height * 0.7) / (height * 0.3)) : 1
    ctx.globalAlpha = f.alpha * fade
    drawSnowflake(ctx, f.x, f.y, f.r, f.angle)
  }
  ctx.globalAlpha = 1
  raf = requestAnimationFrame(draw)
}

function resize(): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = window.innerWidth
  const h = Math.round(window.innerHeight * 0.65)
  canvas.width = Math.max(1, Math.round(w * dpr))
  canvas.height = Math.max(1, Math.round(h * dpr))
  canvas.style.width = `${w}px`
  canvas.style.height = `${h}px`
  const ctx = canvas.getContext('2d')
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  initFlakes(w, h)
}

onMounted(() => {
  // User explicitly opted into snowfall via checkbox, so render regardless of OS motion setting.
  resize()
  window.addEventListener('resize', resize)
  stopVis = onPageVisibilityChange(() => {
    if (isPageVisible() && !raf) raf = requestAnimationFrame(draw)
    else if (!isPageVisible() && raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
  })
  raf = requestAnimationFrame(draw)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', resize)
  stopVis?.()
  if (raf) cancelAnimationFrame(raf)
})
</script>

<template>
  <canvas ref="canvasRef" aria-hidden="true" class="pointer-events-none fixed top-0 left-0 z-60" />
</template>
