import { cardAudioUrl } from '../cardmode/client'
import { isUsbConnected, readUSB } from './usb'

export class ClapConnectionError extends Error {}

/** One reader per indexing run. The player has a single open file slot.
 * Serialize CLAP reads, but let playback and heartbeats use USB between chunks. */
export class ClapAudioReader {
  private queue = Promise.resolve()
  private usb = isUsbConnected()
  private controller = new AbortController()

  cancel() {
    this.controller.abort()
  }

  read(path: string): Promise<ArrayBuffer> {
    this.usb ||= isUsbConnected()
    const { signal } = this.controller
    if (!this.usb) return this.readHttp(path, signal)
    const task = this.queue.then(() => this.readCable(path, signal))
    this.queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private async readHttp(path: string, signal: AbortSignal) {
    const response = await fetch(cardAudioUrl(path), { cache: 'no-cache', signal })
    if (!response.ok) throw Error(`HTTP ${response.status} reading ${path}`)
    return response.arrayBuffer()
  }

  private async readCable(path: string, signal: AbortSignal): Promise<ArrayBuffer> {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Allow the USB store to finish reclaiming the authorized interface.
      for (let i = 0; i < 50 && !isUsbConnected(); i++) {
        signal.throwIfAborted()
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      signal.throwIfAborted()
      if (!isUsbConnected()) break
      const response = await readUSB(path, null, signal)
      if (!response) {
        if (isUsbConnected()) throw Error(`Unsupported USB path: ${path}`)
        continue
      }
      if (!response.ok) throw Error(`USB ${response.status} reading ${path}`)
      try {
        return await response.arrayBuffer()
      } catch (error) {
        if (signal.aborted || isUsbConnected()) throw error
        // Only retry this read after a transport failure, never a decode failure.
      }
    }
    throw new ClapConnectionError()
  }
}
