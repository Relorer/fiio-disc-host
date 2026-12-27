// Decode full-size originals and downsample away from the gallery's UI thread.
async function resize(source: Blob, edge: number) {
  const bitmap = await createImageBitmap(source)
  try {
    const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height))
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    )
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 })
    return { blob, aspect: bitmap.width / bitmap.height }
  } finally {
    bitmap.close()
  }
}

self.onmessage = ({ data }: MessageEvent<{ source: Blob; edge: number }>) => {
  void resize(data.source, data.edge).then(
    (result) => self.postMessage(result),
    () => self.postMessage(null),
  )
}
