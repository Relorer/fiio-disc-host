/**
 * Adaptive priority queue and concurrency controller for background network
 * work (card-mode scanning, cover fetching, metadata enrichment).
 *
 * Priorities:
 *   0 — audio playback stream
 *   1 — current track metadata
 *   2 — current track cover
 *   3 — visible library items
 *   4 — background indexing
 *   5 — optional background data
 *
 * Concurrency adapts automatically to page visibility and playback state so
 * the low-power FiiO server stays responsive for audio streaming.
 */

export const enum RequestPriority {
  Audio = 0,
  CurrentMeta = 1,
  CurrentCover = 2,
  Visible = 3,
  BackgroundScan = 4,
  Extra = 5,
}

export type SchedulerMode = 'idle' | 'playing' | 'buffering' | 'hidden' | 'manual'

interface QueuedTask<T> {
  priority: RequestPriority
  detach?: () => void
  signal?: AbortSignal
  run: () => Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

const CONCURRENCY_BY_MODE: Record<SchedulerMode, number> = {
  idle: 3,
  playing: 1,
  buffering: 0,
  hidden: 0,
  manual: 4,
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError')
}

export class AdaptiveScheduler {
  private queue: QueuedTask<unknown>[] = []
  private active = 0
  private mode: SchedulerMode = 'idle'
  private listeners = new Set<(mode: SchedulerMode) => void>()

  get currentMode(): SchedulerMode {
    return this.mode
  }

  get concurrency(): number {
    return CONCURRENCY_BY_MODE[this.mode]
  }

  setMode(next: SchedulerMode): void {
    if (this.mode === next) return
    this.mode = next
    for (const listener of this.listeners) listener(next)
    this.pump()
  }

  onModeChange(listener: (mode: SchedulerMode) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  schedule<T>(priority: RequestPriority, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal))
    }
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask<T> = { priority, signal, run, resolve, reject }
      // Insert in priority order (lower number = higher priority), FIFO within priority.
      let idx = this.queue.length
      for (let i = 0; i < this.queue.length; ++i) {
        if ((this.queue[i]?.priority ?? RequestPriority.Extra) > priority) {
          idx = i
          break
        }
      }
      const queued = task as QueuedTask<unknown>
      if (signal) {
        const cancel = () => {
          const index = this.queue.indexOf(queued)
          if (index < 0) return
          this.queue.splice(index, 1)
          reject(abortReason(signal))
        }
        signal.addEventListener('abort', cancel, { once: true })
        queued.detach = () => signal.removeEventListener('abort', cancel)
      }
      this.queue.splice(idx, 0, queued)
      this.pump()
    })
  }

  private async execute(task: QueuedTask<unknown>): Promise<void> {
    try {
      task.resolve(await task.run())
    } catch (error) {
      task.reject(error)
    } finally {
      this.active--
      this.pump()
    }
  }

  private pump(): void {
    const limit = this.concurrency
    while (this.queue.length > 0) {
      const head = this.queue[0]
      if (!head) break
      // High-priority tasks (audio/current meta/cover) bypass background pause.
      const bypass = head.priority <= RequestPriority.CurrentCover
      if (!bypass && this.active >= limit) break
      this.queue.shift()
      head.detach?.()
      if (head.signal?.aborted) {
        head.reject(abortReason(head.signal))
        continue
      }
      this.active++
      void this.execute(head)
    }
  }
}

export const networkScheduler = new AdaptiveScheduler()

let hidden = false
let playing = false
let buffering = false
let manual = false

function syncSchedulerMode(): void {
  if (hidden) networkScheduler.setMode('hidden')
  else if (buffering) networkScheduler.setMode('buffering')
  else if (manual) networkScheduler.setMode('manual')
  else if (playing) networkScheduler.setMode('playing')
  else networkScheduler.setMode('idle')
}

export function setSchedulerVisibility(visible: boolean): void {
  hidden = !visible
  syncSchedulerMode()
}

export function setSchedulerPlayback(isPlaying: boolean, isBuffering = false): void {
  playing = isPlaying
  buffering = isBuffering
  syncSchedulerMode()
}

export function setSchedulerManualScan(active: boolean): void {
  manual = active
  syncSchedulerMode()
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  hidden = document.hidden
  syncSchedulerMode()
  document.addEventListener('visibilitychange', () => {
    setSchedulerVisibility(!document.hidden)
  })
}
