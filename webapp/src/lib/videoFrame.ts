export function videoFrame(
  videoUrl: string,
  width: number,
  height: number,
): Promise<{ canvas: HTMLCanvasElement; aspect: number } | null> {
  if (typeof document === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    let done = false
    let fallback: { canvas: HTMLCanvasElement; aspect: number } | null = null
    let wantFirstFrame = false
    let seekTimer: number | undefined
    const capture = () => {
      try {
        const vw = video.videoWidth
        const vh = video.videoHeight
        if (!vw || !vh) return null
        const scale = Math.min(1, width / vw, height / vh)
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(vw * scale))
        canvas.height = Math.max(1, Math.round(vh * scale))
        const ctx = canvas.getContext('2d')
        if (!ctx) return null
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
        return { canvas, aspect: vw / vh }
      } catch {
        return null
      }
    }
    const finish = (result: { canvas: HTMLCanvasElement; aspect: number } | null) => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      if (seekTimer !== undefined) window.clearTimeout(seekTimer)
      video.pause()
      video.removeAttribute('src')
      video.load()
      resolve(result)
    }
    const timer = window.setTimeout(() => finish(fallback ?? capture()), 12000)
    video.addEventListener(
      'loadeddata',
      () => {
        if (!fallback) fallback = capture()
        if (wantFirstFrame) finish(fallback)
      },
      { once: true },
    )
    video.addEventListener(
      'loadedmetadata',
      () => {
        const seekAt = Number.isFinite(video.duration) && video.duration > 1 ? Math.min(1, video.duration * 0.1) : 0
        if (seekAt <= 0) {
          wantFirstFrame = true
          if (video.readyState >= 2) finish(fallback ?? capture())
          return
        }
        try {
          video.currentTime = seekAt
          seekTimer = window.setTimeout(() => finish(fallback ?? capture()), 4000)
        } catch {
          wantFirstFrame = true
          if (fallback || video.readyState >= 2) finish(fallback ?? capture())
        }
      },
      { once: true },
    )
    video.addEventListener('seeked', () => finish(capture() ?? fallback), { once: true })
    video.addEventListener('error', () => finish(fallback), { once: true })
    video.src = videoUrl
  })
}
