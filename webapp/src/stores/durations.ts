/**
 * Persistent background duration index for tracks whose header tags didn't
 * include durationMs (e.g. M4A/MP4 files with trailing `moov` atoms or
 * VBR files without Xing headers).
 *
 * Uses a single lightweight `<audio preload="metadata">` element one track at
 * a time, caches results in IndexedDB, and patches `durationMs` directly onto
 * the loaded library tracks so every row shows its duration immediately.
 */
import { watch } from 'vue'
import { audioUrl } from '../gateway/media'
import { cacheGet, cacheSet } from '../lib/idb'
import { tracks } from './library'

const IDB_KEY = 'fiio-disc-host.durations.v1'
const MAX_PROBE_MS = 10_000

let cache = new Map<string, number>()
let hydrated = false
let probing = false
let persistTimer: ReturnType<typeof setTimeout> | null = null
const failedPaths = new Set<string>()

function schedulePersist(): void {
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    const obj: Record<string, number> = {}
    for (const [k, v] of cache) obj[k] = v
    void cacheSet(IDB_KEY, obj)
  }, 2000)
}

function applyCachedDurations(): number {
  let missing = 0
  for (const track of tracks.value) {
    if (!track.path) continue
    if (track.durationMs && track.durationMs > 0) {
      if (!cache.has(track.path)) {
        cache.set(track.path, track.durationMs)
        schedulePersist()
      }
      continue
    }
    const cached = cache.get(track.path)
    if (cached && cached > 0) {
      track.durationMs = cached
    } else if (!failedPaths.has(track.path)) {
      missing++
    }
  }
  return missing
}

function probeDuration(path: string): Promise<number | null> {
  return new Promise((resolve) => {
    const el = new Audio()
    el.preload = 'metadata'
    let settled = false
    const done = (val: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      el.removeEventListener('loadedmetadata', onMeta)
      el.removeEventListener('error', onErr)
      el.removeAttribute('src')
      el.load()
      resolve(val)
    }
    const onMeta = () => {
      const d = el.duration
      done(Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : null)
    }
    const onErr = () => done(null)
    const timer = setTimeout(() => done(null), MAX_PROBE_MS)
    el.addEventListener('loadedmetadata', onMeta, { once: true })
    el.addEventListener('error', onErr, { once: true })
    // A separate media-cache entry from playback: aborting the metadata probe
    // otherwise leaves a partial prefix that resumes as a mid-file range, which
    // fails to play through the USB service worker offline.
    el.src = `${audioUrl(path)}#duration-probe`
  })
}

async function pumpMissingDurations(): Promise<void> {
  if (probing) return
  probing = true
  try {
    for (;;) {
      const next = tracks.value.find(
        (t) => t.path && (!t.durationMs || t.durationMs <= 0) && !cache.has(t.path) && !failedPaths.has(t.path),
      )
      if (!next?.path) break
      const ms = await probeDuration(next.path)
      if (ms && ms > 0) {
        cache.set(next.path, ms)
        next.durationMs = ms
        schedulePersist()
      } else {
        failedPaths.add(next.path)
      }
    }
  } finally {
    probing = false
  }
}

export async function startDurationIndex(): Promise<void> {
  if (hydrated) return
  hydrated = true
  try {
    const saved = await cacheGet<Record<string, number>>(IDB_KEY)
    if (saved && typeof saved === 'object') {
      cache = new Map(Object.entries(saved).filter(([, v]) => typeof v === 'number' && v > 0))
    }
  } catch {
    // Ignore IDB errors.
  }

  watch(
    () => tracks.value.length,
    () => {
      const missing = applyCachedDurations()
      if (missing > 0) void pumpMissingDurations()
    },
    { immediate: true },
  )
}
