<script setup lang="ts">
/**
 * Subtle, non-intrusive ambient snowfall rendered on a lightweight canvas.
 * Each snowflake has its own randomized symmetric 6-fold crystal shape.
 * Completely isolated from theme CSS rules.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { darkActive } from '../stores/appearance'
import { isPageVisible, onPageVisibilityChange } from '../lib/visibility'

interface BranchSpec {
  pos: number
  len: number
  spread: number
}

interface Flake {
  x: number
  y: number
  fadeEndY: number
  r: number
  vy: number
  vx: number
  phase: number
  angle: number
  spin: number
  alpha: number
  hexCore: number | null
  forkTip: boolean
  branches: BranchSpec[]
}

const canvasRef = ref<HTMLCanvasElement | null>(null)
let raf = 0
let stopVis: (() => void) | null = null
let flakes: Flake[] = []
let width = 0
let height = 0
let initialDpr = 1

function makeShape(): Pick<Flake, 'hexCore' | 'forkTip' | 'branches'> {
  const branchCount = 1 + Math.floor(Math.random() * 3)
  const branches: BranchSpec[] = []
  for (let i = 0; i < branchCount; ++i) {
    branches.push({
      pos: 0.34 + i * 0.2 + Math.random() * 0.08,
      len: 0.2 + Math.random() * 0.2,
      spread: 0.55 + Math.random() * 0.35,
    })
  }
  return {
    hexCore: Math.random() > 0.35 ? 0.22 + Math.random() * 0.14 : null,
    forkTip: Math.random() > 0.45,
    branches,
  }
}

function randomFadeEnd(height: number): number {
  // Favor longer falls while keeping fade-out possible at any height.
  return Math.sqrt(Math.random()) * Math.max(0, height - 12)
}

function initFlakes(width: number, height: number): void {
  const count = 26
  flakes = Array.from({ length: count }, (_, i) => {
    const edge = i % 3 !== 0
    const x = edge
      ? i % 2 === 0
        ? Math.random() * width * 0.24
        : width - Math.random() * width * 0.24
      : Math.random() * width
    const fadeEndY = randomFadeEnd(height)
    return {
      x,
      y: Math.random() * fadeEndY,
      fadeEndY,
      r: 3.5 + Math.random() * 3.3,
      vy: 0.3 + Math.random() * 0.45,
      vx: (Math.random() - 0.5) * 0.2,
      phase: Math.random() * Math.PI * 2,
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * 0.014,
      alpha: 0.22 + Math.random() * 0.26,
      ...makeShape(),
    }
  })
}

function drawSnowflake(ctx: CanvasRenderingContext2D, f: Flake): void {
  ctx.save()
  ctx.translate(f.x, f.y)
  ctx.rotate(f.angle)
  ctx.beginPath()

  // Optional inner hexagon plate
  if (f.hexCore !== null) {
    const hr = f.r * f.hexCore
    for (let i = 0; i < 6; ++i) {
      const a = (i * Math.PI) / 3
      const px = Math.cos(a) * hr
      const py = Math.sin(a) * hr
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.closePath()
  }

  for (let i = 0; i < 6; ++i) {
    const a = (i * Math.PI) / 3
    const cos = Math.cos(a)
    const sin = Math.sin(a)
    // Primary crystal arm
    ctx.moveTo(0, 0)
    ctx.lineTo(cos * f.r, sin * f.r)
    // Randomized symmetric side dendrites
    for (const b of f.branches) {
      if (b.pos > 0.92) continue
      const bx = cos * (f.r * b.pos)
      const by = sin * (f.r * b.pos)
      const bl = f.r * b.len
      ctx.moveTo(bx, by)
      ctx.lineTo(bx + Math.cos(a + b.spread) * bl, by + Math.sin(a + b.spread) * bl)
      ctx.moveTo(bx, by)
      ctx.lineTo(bx + Math.cos(a - b.spread) * bl, by + Math.sin(a - b.spread) * bl)
    }
    // Optional delicate forked tip
    if (f.forkTip) {
      const tx = cos * (f.r * 0.85)
      const ty = sin * (f.r * 0.85)
      const tl = f.r * 0.22
      ctx.moveTo(tx, ty)
      ctx.lineTo(tx + Math.cos(a + 0.5) * tl, ty + Math.sin(a + 0.5) * tl)
      ctx.moveTo(tx, ty)
      ctx.lineTo(tx + Math.cos(a - 0.5) * tl, ty + Math.sin(a - 0.5) * tl)
    }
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

  ctx.save()
  ctx.resetTransform()
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.restore()

  const dark = darkActive.value
  ctx.strokeStyle = dark ? '#dce8ff' : '#3b82f6'
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 0.85
  for (const f of flakes) {
    f.phase += 0.014
    f.angle += f.spin
    f.y += f.vy
    f.x += f.vx + Math.sin(f.phase) * 0.22
    if (f.y >= f.fadeEndY) {
      f.y = -10
      f.x = Math.random() * width
      f.fadeEndY = randomFadeEnd(height)
    }
    if (f.x < -10) f.x = width + 10
    else if (f.x > width + 10) f.x = -10

    const fadeDistance = Math.min(32, f.fadeEndY + 10)
    ctx.globalAlpha = f.alpha * Math.min(1, (f.fadeEndY - f.y) / fadeDistance)
    drawSnowflake(ctx, f)
  }
  ctx.globalAlpha = 1
  raf = requestAnimationFrame(draw)
}

function resize(): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const viewport = window.visualViewport
  const w = viewport?.width || window.innerWidth
  const h = viewport?.height || window.innerHeight
  const dpr = (window.devicePixelRatio || 1) * (viewport?.scale || 1)
  // Keep the simulation in units of the original displayed CSS pixel.
  const scale = initialDpr / dpr
  const nextWidth = Math.max(1, Math.round(w / scale))
  const nextHeight = Math.max(1, Math.round(h / scale))
  if (!flakes.length) initFlakes(nextWidth, nextHeight)
  else if (nextWidth !== width || nextHeight !== height) {
    for (const f of flakes) {
      f.x *= nextWidth / width
      f.y *= nextHeight / height
      f.fadeEndY *= nextHeight / height
    }
  }
  width = nextWidth
  height = nextHeight

  const pixelRatio = Math.min(2, dpr)
  const pixelWidth = Math.max(1, Math.round(w * pixelRatio))
  const pixelHeight = Math.max(1, Math.round(h * pixelRatio))
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight
  canvas.style.width = `${w}px`
  canvas.style.height = `${h}px`
  canvas.getContext('2d')?.setTransform((pixelWidth / w) * scale, 0, 0, (pixelHeight / h) * scale, 0, 0)
  positionCanvas()
}

function positionCanvas(): void {
  const canvas = canvasRef.value
  if (!canvas) return
  canvas.style.left = `${window.visualViewport?.offsetLeft ?? 0}px`
  canvas.style.top = `${window.visualViewport?.offsetTop ?? 0}px`
}

onMounted(() => {
  initialDpr = window.devicePixelRatio || 1
  resize()
  window.addEventListener('resize', resize)
  window.visualViewport?.addEventListener('resize', resize)
  window.visualViewport?.addEventListener('scroll', positionCanvas)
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
  window.visualViewport?.removeEventListener('resize', resize)
  window.visualViewport?.removeEventListener('scroll', positionCanvas)
  stopVis?.()
  if (raf) cancelAnimationFrame(raf)
})
</script>

<template>
  <canvas ref="canvasRef" aria-hidden="true" class="snow-overlay pointer-events-none fixed top-0 left-0 z-60" />
</template>
