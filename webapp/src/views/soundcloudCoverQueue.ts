/**
 * Bounded concurrency for the SoundCloud search cover previews. The list can
 * hold many rows; at most a few cover requests run at once and queued waiters
 * leave the queue as soon as their AbortSignal aborts (row removed, new query).
 */
export const SOUNDCLOUD_COVER_CONCURRENCY = 4

let active = 0
const waiting: Array<() => void> = []

function pump(): void {
  while (active < SOUNDCLOUD_COVER_CONCURRENCY && waiting.length > 0) {
    const start = waiting.shift()
    if (!start) return
    active++
    start()
  }
}

/** Wait for a cover slot; resolves with an idempotent release function. */
export function acquireSoundCloudCoverSlot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) return Promise.reject(new DOMException('The operation was aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      const index = waiting.indexOf(grant)
      if (index >= 0) waiting.splice(index, 1)
      reject(new DOMException('The operation was aborted', 'AbortError'))
    }
    const grant = (): void => {
      signal.removeEventListener('abort', onAbort)
      let released = false
      resolve(() => {
        if (released) return
        released = true
        active = Math.max(0, active - 1)
        pump()
      })
    }
    waiting.push(grant)
    signal.addEventListener('abort', onAbort, { once: true })
    pump()
  })
}
