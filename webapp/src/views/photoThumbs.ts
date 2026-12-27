/**
 * Client-side persistent thumbnail cache for PhotosView.
 *
 * The player's MIPS CPU never resizes images: the browser generates compact
 * JPEG thumbnails (max 420px, q=0.78) once, caches them in IndexedDB for
 * instant zero-network loads, and persists them to the TF card under
 * `/.fiio-disc-host/thumbs/<hash>.jpg` so every browser/device reuses them.
 */

import { isUsbConnected, readUSB } from '../stores/usb'

const DB_NAME = 'fiio-disc-host-photo-thumbs'
const STORE = 'thumbs'
const ASPECT_KEY = 'fiio-disc-host.photo-aspects.v1'
const THUMB_DIR = '/.fiio-disc-host/thumbs'
const MAX_EDGE = 420
const MAX_CONCURRENCY = 2

const urlCache = new Map<string, string>()
const pending = new Map<string, Promise<string>>()
let dirEnsured = false
let activeCount = 0
const waiters: Array<() => void> = []

let aspectMap: Record<string, number> = {}
try {
  const raw = localStorage.getItem(ASPECT_KEY)
  if (raw) aspectMap = JSON.parse(raw) as Record<string, number>
} catch {
  aspectMap = {}
}

let aspectTimer: ReturnType<typeof setTimeout> | null = null
export function getCachedAspect(key: string): number | undefined {
  return aspectMap[key]
}
export function setCachedAspect(key: string, aspect: number): void {
  if (!Number.isFinite(aspect) || aspect <= 0.1 || aspect >= 10) return
  if (aspectMap[key] === aspect) return
  aspectMap[key] = Number(aspect.toFixed(3))
  aspectTimer ??= setTimeout(() => {
    aspectTimer = null
    try {
      localStorage.setItem(ASPECT_KEY, JSON.stringify(aspectMap))
    } catch {
      // Ignore quota errors.
    }
  }, 500)
}

export function thumbKey(path: string, size: number, mtime: number): string {
  let h = 2166136261
  const s = `${path}|${size}|${mtime}`
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${(h >>> 0).toString(16).padStart(8, '0')}_${size}`
}

function acquire(): Promise<void> {
  if (activeCount < MAX_CONCURRENCY) {
    activeCount++
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    waiters.push(() => {
      activeCount++
      resolve()
    })
  })
}
function release(): void {
  activeCount = Math.max(0, activeCount - 1)
  const next = waiters.shift()
  if (next) next()
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE)
      }
      req.onsuccess = () => resolve(req.result)
      req.onblocked = req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function idbGet(key: string): Promise<Blob | null> {
  const db = await openDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly')
      const req = tx.objectStore(STORE).get(key)
      req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null)
      req.onerror = () => resolve(null)
      tx.oncomplete = () => db.close()
    } catch {
      db.close()
      resolve(null)
    }
  })
}

async function idbPut(key: string, blob: Blob): Promise<void> {
  const db = await openDb()
  if (!db) return
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(blob, key)
    tx.oncomplete = () => db.close()
  } catch {
    db.close()
  }
}

async function ensureThumbDir(): Promise<void> {
  if (dirEnsured) return
  dirEnsured = true
  try {
    await fetch('/files/.fiio-disc-host/', { method: 'MKCOL' })
    await fetch(`/files${THUMB_DIR}/`, { method: 'MKCOL' })
  } catch {
    // Directory may already exist.
  }
}

type Thumbnail = { blob: Blob; aspect: number }
const idleWorkers: Worker[] = []
let workerSupported = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'

function resizeOffThread(source: Blob): Promise<Thumbnail | null> {
  const worker =
    idleWorkers.pop() ?? new Worker(new URL('./photoResize.worker.ts', import.meta.url), { type: 'module' })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.terminate()
      resolve(null)
    }, 15000)
    worker.onerror = () => {
      clearTimeout(timer)
      worker.terminate()
      reject(Error('Thumbnail worker unavailable'))
    }
    worker.onmessage = (event: MessageEvent<Thumbnail | null>) => {
      clearTimeout(timer)
      worker.onmessage = worker.onerror = null
      idleWorkers.push(worker)
      resolve(event.data)
    }
    worker.postMessage({ source, edge: MAX_EDGE })
  })
}

async function resizeToJpeg(source: Blob): Promise<Thumbnail | null> {
  if (workerSupported) {
    try {
      return await resizeOffThread(source)
    } catch {
      workerSupported = false
    }
  }
  try {
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(source)
      const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height))
      const w = Math.max(1, Math.round(bmp.width * scale))
      const h = Math.max(1, Math.round(bmp.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        bmp.close()
        return null
      }
      ctx.drawImage(bmp, 0, 0, w, h)
      const aspect = bmp.width / bmp.height
      bmp.close()
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.78))
      return blob ? { blob, aspect } : null
    }
  } catch {
    // Unsupported images stay as placeholders.
  }
  return null
}

// The viewer may open a photo while its thumbnail is being generated.
const originals = new Map<string, { task: Promise<Blob>; signal: AbortSignal }>()
export function loadPhoto(url: string, cancel?: AbortSignal): Promise<Blob> {
  const running = originals.get(url)
  if (running && !running.signal.aborted) return running.task
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, 45000)
  cancel?.addEventListener('abort', abort, { once: true })
  // Read originals from the cable even if the web worker is restarting.
  const source =
    isUsbConnected() && url.startsWith('/files/')
      ? readUSB(decodeURIComponent(url.slice(6)), null, controller.signal)
      : fetch(url, { signal: controller.signal })
  const task = source
    .then((response) => {
      if (!response?.ok) throw Error('Photo unavailable')
      return response.blob()
    })
    .finally(() => {
      clearTimeout(timer)
      cancel?.removeEventListener('abort', abort)
      if (originals.get(url)?.signal === controller.signal) originals.delete(url)
    })
  originals.set(url, { task, signal: controller.signal })
  return task
}

function rememberUrl(key: string, blob: Blob): string {
  const existing = urlCache.get(key)
  if (existing) return existing
  const url = URL.createObjectURL(blob)
  urlCache.set(key, url)
  return url
}

export function getCachedThumbUrl(key: string): string | undefined {
  return urlCache.get(key)
}

/**
 * Resolve a thumbnail URL for a photo:
 *   1. In-memory ObjectURL
 *   2. IndexedDB cached Blob
 *   3. Persistent thumbnail on the player card (`/.fiio-disc-host/thumbs/<key>.jpg`)
 *   4. Generate once in browser, save to IndexedDB and upload to card
 */
export function resolvePhotoThumb(key: string, url: string, onAspect?: (aspect: number) => void) {
  return resolveThumb(key, () => loadPhoto(url).then(resizeToJpeg), onAspect)
}

export function resolveVideoThumb(key: string, url: string, onAspect?: (aspect: number) => void) {
  return resolveThumb(key, () => captureVideoFrame(url), onAspect)
}

async function cardThumbnail(url: string) {
  // The bulk file endpoint excludes hidden folders. Do not send an entire
  // grid of doomed requests through the same endpoint as the viewer.
  if (isUsbConnected()) return null
  try {
    const response = await fetch(url, { cache: 'force-cache', signal: AbortSignal.timeout(8000) })
    if (response.ok) return await response.blob()
  } catch {
    // The card cache is optional.
  }
  return null
}

async function saveToCard(url: string, blob: Blob) {
  if (isUsbConnected()) return
  try {
    await ensureThumbDir()
    await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob })
  } catch {
    // IndexedDB still has the thumbnail.
  }
}

function resolveThumb(
  key: string,
  generate: () => Promise<Thumbnail | null>,
  onAspect?: (aspect: number) => void,
): Promise<string> {
  const mem = urlCache.get(key)
  if (mem) return Promise.resolve(mem)
  const inflight = pending.get(key)
  if (inflight) return inflight

  const task = (async () => {
    await acquire()
    try {
      const local = await idbGet(key)
      if (local) return rememberUrl(key, local)
      const cardUrl = `/files${THUMB_DIR}/${key}.jpg`
      const card = await cardThumbnail(cardUrl)
      if (card?.size) {
        void idbPut(key, card)
        return rememberUrl(key, card)
      }
      const result = await generate()
      if (!result) return ''
      onAspect?.(result.aspect)
      setCachedAspect(key, result.aspect)
      void idbPut(key, result.blob)
      void saveToCard(cardUrl, result.blob)
      return rememberUrl(key, result.blob)
    } catch {
      return ''
    } finally {
      release()
      pending.delete(key)
    }
  })()
  pending.set(key, task)
  return task
}

function captureVideoFrame(videoUrl: string): Promise<{ blob: Blob; aspect: number } | null> {
  if (typeof document === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'metadata'
    let done = false
    const finish = (result: { blob: Blob; aspect: number } | null) => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      video.pause()
      video.removeAttribute('src')
      video.load()
      resolve(result)
    }
    const timer = window.setTimeout(() => finish(null), 12000)
    video.addEventListener(
      'loadedmetadata',
      () => {
        const seekAt = Number.isFinite(video.duration) && video.duration > 1 ? Math.min(1, video.duration * 0.1) : 0
        try {
          video.currentTime = seekAt
        } catch {
          finish(null)
        }
      },
      { once: true },
    )
    video.addEventListener(
      'seeked',
      () => {
        try {
          const vw = video.videoWidth
          const vh = video.videoHeight
          if (!vw || !vh) {
            finish(null)
            return
          }
          const scale = Math.min(1, MAX_EDGE / Math.max(vw, vh))
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(vw * scale))
          canvas.height = Math.max(1, Math.round(vh * scale))
          const ctx = canvas.getContext('2d')
          if (!ctx) {
            finish(null)
            return
          }
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
          const aspect = vw / vh
          canvas.toBlob((blob) => finish(blob ? { blob, aspect } : null), 'image/jpeg', 0.78)
        } catch {
          finish(null)
        }
      },
      { once: true },
    )
    video.addEventListener('error', () => finish(null), { once: true })
    video.src = videoUrl
  })
}
