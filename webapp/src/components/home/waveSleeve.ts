/** A sunset printed in bands of ink for the Wave sleeve when there is no cover. */
export function drawWaveSleeve(ctx: CanvasRenderingContext2D) {
  const size = ctx.canvas.width
  const sky = ctx.createLinearGradient(0, 0, 0, size * 0.68)
  sky.addColorStop(0, '#4b5574')
  sky.addColorStop(0.35, '#ba7579')
  sky.addColorStop(0.68, '#ff8259')
  sky.addColorStop(1, '#ffcb82')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, size, size)

  ctx.fillStyle = '#ffe4ae'
  ctx.beginPath()
  ctx.arc(size * 0.6, size * 0.44, size * 0.245, 0, Math.PI * 2)
  ctx.fill()

  const layers = ['#ea6b46', '#b55046', '#713d48', '#3e3548', '#273344', '#132c38', '#10202e']
  layers.forEach((ink, i) => {
    ctx.fillStyle = ink
    ctx.strokeStyle = '#ffdbad33'
    ctx.lineWidth = size / 800
    for (let line = 0; line < 6; line++) {
      const t = i + line / 6
      const y = size * (0.5 + t * 0.068)
      ctx.beginPath()
      for (let x = 0; x <= size; x += 4) {
        const u = x / size
        const rise = 0.057 * Math.sin(u * 6.8 + t * 0.85) + 0.021 * Math.cos(u * 10 - t * 0.52)
        ctx.lineTo(x, y + size * rise)
      }
      if (line === 0) {
        ctx.lineTo(size, size)
        ctx.lineTo(0, size)
        ctx.fill()
      } else ctx.stroke()
    }
  })

  // Keep the fine print texture fixed across visits.
  const pixels = ctx.getImageData(0, 0, size, size)
  let seed = 173
  for (let i = 0; i < pixels.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const noise = (seed / 4294967296 - 0.5) * 28
    for (let c = i; c < i + 3; c++) pixels.data[c] = (pixels.data[c] ?? 0) + noise
  }
  ctx.putImageData(pixels, 0, 0)
}
