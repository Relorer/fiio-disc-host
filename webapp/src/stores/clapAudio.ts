import { cardAudioUrl } from '../cardmode/client'
import { isUsbConnected, readUSB } from './usb'

export class ClapConnectionError extends Error {}

export interface CardAudioReaderOptions {
  /** Override USB presence for tests or a reader tied to one transport state. */
  isUsb?: () => boolean
  /** Read a card file over USB (same contract as stores/usb readUSB). */
  readUsb?: typeof readUSB
  /** Read a card file over Host HTTP (defaults to cardAudioUrl + fetch). */
  fetch?: typeof fetch
  /** Build the HTTP URL for a card path (defaults to cardAudioUrl). */
  audioUrl?: (path: string) => string
}

/** One reader per indexing run. The player has a single open file slot.
 * Serialize reads, but let playback and heartbeats use USB between chunks. */
export class ClapAudioReader {
  private queue = Promise.resolve()
  private usb: boolean
  private controller = new AbortController()
  private readonly isUsb: () => boolean
  private readonly readUsb: typeof readUSB
  private readonly fetchImpl: typeof fetch
  private readonly audioUrl: (path: string) => string

  constructor(options: CardAudioReaderOptions = {}) {
    this.isUsb = options.isUsb ?? isUsbConnected
    this.readUsb = options.readUsb ?? readUSB
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init))
    this.audioUrl = options.audioUrl ?? cardAudioUrl
    this.usb = this.isUsb()
  }

  cancel() {
    this.controller.abort()
  }

  /** True after cancel: pending and future reads abort instead of touching the card. */
  isCancelled(): boolean {
    return this.controller.signal.aborted
  }

  read(path: string): Promise<ArrayBuffer> {
    return this.readBuffer(path)
  }

  /** Read a card file; null means HTTP/USB 404 (no such file), errors stay errors. */
  async readOptional(path: string): Promise<ArrayBuffer | null> {
    try {
      return await this.readBuffer(path, true)
    } catch (error) {
      if (error instanceof CardFileMissingError) return null
      throw error
    }
  }

  private readBuffer(path: string, allowMissing = false): Promise<ArrayBuffer> {
    this.usb ||= this.isUsb()
    const { signal } = this.controller
    if (signal.aborted) return Promise.reject(abortError())
    if (!this.usb) return this.readHttp(path, signal, allowMissing)
    const task = this.queue.then(() => this.readCable(path, signal, allowMissing))
    this.queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private async readHttp(path: string, signal: AbortSignal, allowMissing: boolean): Promise<ArrayBuffer> {
    const response = await this.fetchImpl(this.audioUrl(path), { cache: 'no-cache', signal })
    if (allowMissing && response.status === 404) throw new CardFileMissingError()
    if (!response.ok) throw Error(`HTTP ${response.status} reading ${path}`)
    return response.arrayBuffer()
  }

  private async readCable(path: string, signal: AbortSignal, allowMissing: boolean): Promise<ArrayBuffer> {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Allow the USB store to finish reclaiming the authorized interface.
      for (let i = 0; i < 50 && !this.isUsb(); i++) {
        signal.throwIfAborted()
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      signal.throwIfAborted()
      if (!this.isUsb()) break
      const response = await this.readUsb(path, null, signal)
      if (!response) {
        if (this.isUsb()) throw Error(`Unsupported USB path: ${path}`)
        continue
      }
      if (allowMissing && response.status === 404) throw new CardFileMissingError()
      if (!response.ok) throw Error(`USB ${response.status} reading ${path}`)
      try {
        return await response.arrayBuffer()
      } catch (error) {
        if (signal.aborted || this.isUsb()) throw error
        // Only retry this read after a transport failure, never a decode failure.
      }
    }
    throw new ClapConnectionError()
  }
}

class CardFileMissingError extends Error {}
function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}
