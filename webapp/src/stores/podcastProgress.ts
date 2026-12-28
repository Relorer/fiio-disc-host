import { reactive, ref } from 'vue'

interface Progress {
  position: number
  duration: number
  played: boolean
  updated: number
}
const key = 'disc.podcast.progress.v1'
export const progress = reactive(new Map<string, Progress>())
export const podcastRate = ref(1)
export const rates = [0.75, 1, 1.25, 1.5, 1.75, 2]
try {
  const saved = JSON.parse(localStorage.getItem(key) ?? '[]') as [string, Progress][]
  for (const [path, item] of saved)
    if (typeof path === 'string' && Number.isFinite(item.position)) progress.set(path, item)
  const rate = Number(localStorage.getItem(key + '.rate'))
  if (rates.includes(rate)) podcastRate.value = rate
} catch {
  /* Storage may be disabled. */
}

export function setRate(rate: number) {
  if (!rates.includes(rate)) return
  podcastRate.value = rate
  try {
    localStorage.setItem(key + '.rate', String(rate))
  } catch {
    /* Session only. */
  }
}
let lastWrite = 0
export function flushProgress() {
  try {
    localStorage.setItem(key, JSON.stringify([...progress]))
  } catch {
    /* Session only. */
  }
  lastWrite = Date.now()
}
if (typeof window !== 'undefined') window.addEventListener('pagehide', flushProgress)
export function recordPosition(path: string, position: number, duration: number | null) {
  if (!Number.isFinite(position) || position < 0) return
  const prev = progress.get(path)
  if (!position && !prev) return
  if (prev?.played && (position < 1000 || (duration && position >= duration - 500))) return
  progress.set(path, { position, duration: duration || prev?.duration || 0, updated: Date.now(), played: false })
  if (Date.now() - lastWrite > 4000) flushProgress()
}
export function markPlayed(path: string, played: boolean) {
  progress.set(path, { position: 0, duration: progress.get(path)?.duration ?? 0, updated: Date.now(), played })
  flushProgress()
}
