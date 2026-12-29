import { videoFrame } from './videoFrame'

export function videoName(name: string) {
  return /\.(mp4|webm|mov|m4v|mkv|avi|ogv|3gp|mpeg|mpg)$/i.test(name)
}

async function encode(canvas: HTMLCanvasElement) {
  let current = canvas
  for (const scale of [1, 0.72, 0.5]) {
    if (scale < 1) {
      const scaled = document.createElement('canvas')
      scaled.width = Math.max(1, Math.round(canvas.width * scale))
      scaled.height = Math.max(1, Math.round(canvas.height * scale))
      const ctx = scaled.getContext('2d')
      if (!ctx) return
      ctx.drawImage(canvas, 0, 0, scaled.width, scaled.height)
      current = scaled
    }
    for (const quality of [0.76, 0.48, 0.25]) {
      const jpeg = await new Promise<Blob | null>((resolve) => current.toBlob(resolve, 'image/jpeg', quality))
      if (jpeg && jpeg.size <= 21000) return btoa(String.fromCharCode(...new Uint8Array(await jpeg.arrayBuffer())))
    }
  }
}

function svgName(name: string) {
  return /\.svg$/i.test(name)
}

function imageName(name: string) {
  return /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(name)
}

function drawPreview(source: CanvasImageSource, width: number, height: number) {
  const ratio = Math.min(1, 420 / width, 280 / height)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * ratio))
  canvas.height = Math.max(1, Math.round(height * ratio))
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return encode(canvas)
}

async function svgThumbnail(file: File) {
  const blob = file.type === 'image/svg+xml' ? file : new Blob([file], { type: 'image/svg+xml' })
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.decoding = 'async'
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(Error('SVG load failed'))
      img.src = url
    })
    return await drawPreview(img, img.naturalWidth || 420, img.naturalHeight || 280)
  } finally {
    URL.revokeObjectURL(url)
  }
}

// Small JPEG previews are separate from the original, which stays on disk.
export async function thumbnail(file: File) {
  if (file.type.startsWith('video/') || videoName(file.name)) {
    const url = URL.createObjectURL(file)
    try {
      const frame = await videoFrame(url, 420, 280)
      if (frame) return await encode(frame.canvas)
      return
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  if (file.type.startsWith('text/') || /\.(txt|md|csv|json|log)$/i.test(file.name)) {
    const snippet = await file.slice(0, 768).text()
    if (snippet.trim()) return 'text:' + snippet.slice(0, 360)
  }
  if (file.size > 32 * 1024 * 1024) return
  if (file.type === 'image/svg+xml' || svgName(file.name)) return svgThumbnail(file)
  if (!/^image\/(jpeg|png|gif|webp|avif|bmp)$/i.test(file.type) && !imageName(file.name)) return
  const image = await createImageBitmap(file)
  try {
    return await drawPreview(image, image.width, image.height)
  } finally {
    image.close()
  }
}

export async function paintThumbnail(canvas: HTMLCanvasElement, encoded: string) {
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
    try {
      if (image.width > 420 || image.height > 280) return
      canvas.width = image.width
      canvas.height = image.height
      canvas.getContext('2d')?.drawImage(image, 0, 0)
    } finally {
      image.close()
    }
  } catch {
    canvas.hidden = true
  }
}
