/**
 * Browser-side on-the-fly MKV audio player using lightweight WASM decoders
 * (@audio/decode-ac3, @audio/decode-eac3, @audio/decode-dts) and Web Audio API,
 * synchronized to an HTML <video> element without server-side transcoding.
 */

import { findCueOffset, probeMkv, streamMkvAudio, type MkvInfo, type MkvTrack } from './mkvDemux'

export interface AudioTrackOption {
  number: number
  codecId: string
  codecLabel: string
  language: string
  name: string
  channels: number
  needsWasm: boolean
  label: string
}

interface WasmDecoder {
  decode(data: Uint8Array | ArrayBuffer): { channelData: Float32Array[]; sampleRate: number }
  flush(): { channelData: Float32Array[]; sampleRate: number }
  free(): void
  errors: number
}

const WASM_CODECS = new Set(['A_AC3', 'A_EAC3', 'A_DTS'])
const BUFFER_AHEAD_S = 2.5
const MAX_BACKLOG_S = 0.25

export function isWasmCodec(codecId: string): boolean {
  return WASM_CODECS.has(codecId)
}

function formatCodecShort(codecId: string): string {
  if (codecId === 'A_AC3') return 'AC3'
  if (codecId === 'A_EAC3') return 'E-AC3'
  if (codecId === 'A_DTS') return 'DTS'
  if (codecId.startsWith('A_AAC')) return 'AAC'
  if (codecId === 'A_OPUS') return 'Opus'
  if (codecId === 'A_VORBIS') return 'Vorbis'
  if (codecId === 'A_MPEG/L3') return 'MP3'
  if (codecId === 'A_FLAC') return 'FLAC'
  return codecId.replace(/^A_/, '')
}

function formatChannels(ch?: number): string {
  if (!ch) return ''
  if (ch === 1) return '1.0'
  if (ch === 2) return '2.0'
  if (ch === 6) return '5.1'
  if (ch === 8) return '7.1'
  return `${ch}ch`
}

function toTrackOption(t: MkvTrack): AudioTrackOption {
  const codecLabel = formatCodecShort(t.codecId)
  const ch = formatChannels(t.channels)
  const lang = (t.language ?? '').toUpperCase()
  const parts: string[] = []
  if (lang && lang !== 'UND') parts.push(lang)
  if (t.name) parts.push(t.name)
  parts.push(ch ? `${codecLabel} ${ch}` : codecLabel)
  return {
    number: t.number,
    codecId: t.codecId,
    codecLabel,
    language: lang,
    name: t.name ?? '',
    channels: t.channels ?? 0,
    needsWasm: isWasmCodec(t.codecId),
    label: parts.join(' · '),
  }
}

async function createDecoder(codecId: string): Promise<WasmDecoder> {
  if (codecId === 'A_AC3') {
    const mod = await import('@audio/decode-ac3')
    return mod.decoder()
  }
  if (codecId === 'A_EAC3') {
    const mod = await import('@audio/decode-eac3')
    return mod.decoder()
  }
  if (codecId === 'A_DTS') {
    const mod = await import('@audio/decode-dts')
    return mod.decoder()
  }
  throw new Error(`Unsupported WASM audio codec: ${codecId}`)
}

/**
 * Downmixes multi-channel WAV-order PCM (FL, FR, FC, LFE, BL, BR[, SL, SR])
 * to stereo with balanced center dialogue gain and soft clipping protection.
 */
function downmixToStereo(channels: Float32Array[]): [Float32Array, Float32Array] {
  const first = channels[0]!
  const len = first.length
  if (channels.length === 1) {
    return [first, first]
  }
  if (channels.length === 2) {
    return [channels[0]!, channels[1]!]
  }
  const left = new Float32Array(len)
  const right = new Float32Array(len)
  const fl = channels[0]!
  const fr = channels[1]!
  const fc = channels[2]
  // channels[3] is LFE; omit heavy sub-bass or mix gently
  const lfe = channels[3]
  const bl = channels[4]
  const br = channels[5]
  const sl = channels[6]
  const sr = channels[7]
  const cGain = 0.7071
  const sGain = 0.5
  const lfeGain = 0.25
  const norm = channels.length >= 6 ? 0.65 : 0.75

  for (let i = 0; i < len; i++) {
    let l = fl[i]! + (fc ? fc[i]! * cGain : 0) + (lfe ? lfe[i]! * lfeGain : 0)
    let r = fr[i]! + (fc ? fc[i]! * cGain : 0) + (lfe ? lfe[i]! * lfeGain : 0)
    if (bl) l += bl[i]! * sGain
    if (br) r += br[i]! * sGain
    if (sl) l += sl[i]! * sGain
    if (sr) r += sr[i]! * sGain
    l *= norm
    r *= norm
    left[i] = l > 1 ? 1 : l < -1 ? -1 : l
    right[i] = r > 1 ? 1 : r < -1 ? -1 : r
  }
  return [left, right]
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class MkvAudioController {
  private readonly video: HTMLVideoElement
  private readonly url: string
  private info: MkvInfo | null = null
  private tracks: AudioTrackOption[] = []
  private activeTrack: AudioTrackOption | null = null
  private ctx: AudioContext | null = null
  private gain: GainNode | null = null
  private sources = new Set<AudioBufferSourceNode>()
  private streamAbort: AbortController | null = null
  private probeAbort = new AbortController()
  private decoder: WasmDecoder | null = null
  private disposed = false
  private wasmMuted = false
  private volume = 1
  private onState?: (state: {
    tracks: AudioTrackOption[]
    activeTrack: AudioTrackOption | null
    wasmActive: boolean
    decoding: boolean
    error: string | null
  }) => void

  private anchorCtxTime = 0
  private anchorMediaTime = 0
  private nextCtxTime = 0
  private driftTimer = 0
  private streamGen = 0
  private lastError: string | null = null

  constructor(
    video: HTMLVideoElement,
    url: string,
    onState?: MkvAudioController['onState'],
  ) {
    this.video = video
    this.url = url
    this.onState = onState
    this.volume = video.volume
    this.bindEvents()
  }

  private emit(decoding = false): void {
    this.onState?.({
      tracks: this.tracks,
      activeTrack: this.activeTrack,
      wasmActive: Boolean(this.activeTrack?.needsWasm),
      decoding,
      error: this.lastError,
    })
  }

  private bindEvents(): void {
    this.video.addEventListener('play', this.handlePlay)
    this.video.addEventListener('playing', this.handlePlaying)
    this.video.addEventListener('pause', this.handlePause)
    this.video.addEventListener('waiting', this.handlePause)
    this.video.addEventListener('seeking', this.handleSeeking)
    this.video.addEventListener('seeked', this.handleSeeked)
    this.video.addEventListener('ratechange', this.handleRateChange)
    this.video.addEventListener('volumechange', this.handleVolumeChange)
  }

  private unbindEvents(): void {
    this.video.removeEventListener('play', this.handlePlay)
    this.video.removeEventListener('playing', this.handlePlaying)
    this.video.removeEventListener('pause', this.handlePause)
    this.video.removeEventListener('waiting', this.handlePause)
    this.video.removeEventListener('seeking', this.handleSeeking)
    this.video.removeEventListener('seeked', this.handleSeeked)
    this.video.removeEventListener('ratechange', this.handleRateChange)
    this.video.removeEventListener('volumechange', this.handleVolumeChange)
  }

  async init(): Promise<void> {
    if (!/\.mkv(\?|$)/i.test(this.url)) return
    try {
      const info = await probeMkv(this.url, this.probeAbort.signal)
      if (this.disposed || !info) return
      this.info = info
      const audioTracks = info.tracks.filter((t) => t.type === 2).map(toTrackOption)
      this.tracks = audioTracks
      if (!audioTracks.length) {
        this.emit(false)
        return
      }
      // Prefer first track. If it requires WASM (e.g. DTS/AC3), activate our decoder.
      // Even if a native track exists, expose the list so users can switch.
      this.activeTrack = audioTracks[0]!
      this.emit(false)
      if (this.activeTrack.needsWasm) {
        await this.activateWasmTrack(this.activeTrack)
      }
    } catch (err) {
      if (this.probeAbort.signal.aborted || this.disposed) return
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emit(false)
    }
  }

  async selectTrack(trackNumber: number): Promise<void> {
    const next = this.tracks.find((t) => t.number === trackNumber)
    if (!next || next.number === this.activeTrack?.number) return
    this.stopStream()
    this.activeTrack = next
    this.lastError = null
    if (next.needsWasm) {
      await this.activateWasmTrack(next)
    } else {
      this.video.muted = false
      this.emit(false)
    }
  }

  setVolume(val: number): void {
    this.volume = Math.max(0, Math.min(1, val))
    if (this.gain) {
      this.gain.gain.value = this.wasmMuted ? 0 : this.volume
    }
  }

  setMuted(muted: boolean): void {
    this.wasmMuted = muted
    if (this.gain) {
      this.gain.gain.value = this.wasmMuted ? 0 : this.volume
    }
  }

  private ensureAudioContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext()
      this.gain = this.ctx.createGain()
      this.gain.gain.value = this.wasmMuted ? 0 : this.volume
      this.gain.connect(this.ctx.destination)
    }
    return this.ctx
  }

  private async activateWasmTrack(track: AudioTrackOption): Promise<void> {
    this.video.muted = true
    this.emit(true)
    try {
      this.freeDecoder()
      this.decoder = await createDecoder(track.codecId)
      if (this.disposed || this.activeTrack?.number !== track.number) return
      this.ensureAudioContext()
      this.startDriftCheck()
      // Only start decoding & scheduling once the video is actually playing.
      if (!this.video.paused && this.video.readyState >= 2) {
        await this.ctx?.resume().catch(() => {})
        this.startStream(this.video.currentTime || 0)
      }
      this.emit(true)
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emit(false)
    }
  }

  private stopSources(): void {
    for (const s of this.sources) {
      try {
        s.stop()
        s.disconnect()
      } catch {
        // Ignore already-stopped nodes.
      }
    }
    this.sources.clear()
  }

  private stopStream(): void {
    this.streamGen++
    this.streamAbort?.abort()
    this.streamAbort = null
    this.stopSources()
    if (this.driftTimer) {
      window.clearInterval(this.driftTimer)
      this.driftTimer = 0
    }
  }

  private freeDecoder(): void {
    try {
      this.decoder?.free()
    } catch {
      // Ignore cleanup errors.
    }
    this.decoder = null
  }

  private startDriftCheck(): void {
    if (this.driftTimer) window.clearInterval(this.driftTimer)
    this.driftTimer = window.setInterval(() => {
      if (this.disposed || !this.activeTrack?.needsWasm || this.video.paused || this.video.seeking || !this.ctx) return
      if (!this.streamAbort) {
        this.startStream(this.video.currentTime || 0)
        return
      }
      const audioMediaTime =
        this.anchorMediaTime + (this.ctx.currentTime - this.anchorCtxTime) * (this.video.playbackRate || 1)
      const drift = Math.abs(audioMediaTime - this.video.currentTime)
      if (drift > 0.35 && this.nextCtxTime > this.ctx.currentTime) {
        this.startStream(this.video.currentTime)
      }
    }, 1000)
  }

  private startStream(startTimeSec: number): void {
    if (!this.info || !this.activeTrack?.needsWasm || !this.decoder || this.disposed) return
    if (this.video.paused || this.video.seeking) return
    const gen = ++this.streamGen
    this.streamAbort?.abort()
    this.stopSources()
    const abort = new AbortController()
    this.streamAbort = abort
    const trackNumber = this.activeTrack.number
    const decoder = this.decoder
    const ctx = this.ensureAudioContext()
    const gain = this.gain!

    this.anchorMediaTime = startTimeSec
    this.anchorCtxTime = ctx.currentTime + 0.08
    this.nextCtxTime = this.anchorCtxTime

    const startOffset = findCueOffset(this.info, Math.max(0, startTimeSec * 1000 - 1500))
    const info = this.info
    const BATCH_SAMPLES = 6144 // ~128 ms @ 48 kHz — avoids node-per-frame glitches
    let batchL: Float32Array[] = []
    let batchR: Float32Array[] = []
    let batchLen = 0
    let batchRate = 48000
    let batchStartMediaSec = -1
    let anchored = false

    const flushBatch = () => {
      if (!batchLen || abort.signal.aborted || gen !== this.streamGen || this.disposed) {
        batchL = []
        batchR = []
        batchLen = 0
        return
      }
      const left = new Float32Array(batchLen)
      const right = new Float32Array(batchLen)
      let offset = 0
      for (let i = 0; i < batchL.length; i++) {
        left.set(batchL[i]!, offset)
        right.set(batchR[i]!, offset)
        offset += batchL[i]!.length
      }
      batchL = []
      batchR = []
      batchLen = 0

      const rate = this.video.playbackRate || 1
      if (!anchored) {
        anchored = true
        this.anchorMediaTime = this.video.currentTime
        this.anchorCtxTime = ctx.currentTime + 0.06
        this.nextCtxTime = this.anchorCtxTime
      }

      const buf = ctx.createBuffer(2, left.length, batchRate)
      buf.copyToChannel(left, 0)
      buf.copyToChannel(right, 1)

      // Schedule relative to the video anchor using the batch's media timestamp.
      const mediaDelta = batchStartMediaSec >= 0 ? batchStartMediaSec - this.anchorMediaTime : 0
      let startAt = this.anchorCtxTime + mediaDelta / rate
      if (!Number.isFinite(startAt) || Math.abs(startAt - this.nextCtxTime) > 0.15) {
        startAt = this.nextCtxTime
      }
      const now = ctx.currentTime
      if (startAt < now - MAX_BACKLOG_S) {
        // Drop overly late audio to resync cleanly with video.
        this.anchorMediaTime = this.video.currentTime
        this.anchorCtxTime = now + 0.04
        this.nextCtxTime = this.anchorCtxTime
        return
      }

      const src = ctx.createBufferSource()
      src.buffer = buf
      src.playbackRate.value = rate
      src.connect(gain)
      src.onended = () => {
        this.sources.delete(src)
        src.disconnect()
      }
      this.sources.add(src)
      src.start(Math.max(now, startAt))
      this.nextCtxTime = Math.max(now, startAt) + buf.duration / rate
      batchStartMediaSec = -1
    }

    void (async () => {
      try {
        await streamMkvAudio(info, startOffset, trackNumber, abort.signal, async (pkt) => {
          if (abort.signal.aborted || gen !== this.streamGen || this.disposed) return
          const pktSec = pkt.timeMs / 1000
          const decoded = decoder.decode(pkt.data)
          if (!decoded.channelData.length || !decoded.channelData[0]!.length) return
          if (pktSec < startTimeSec - 0.12) return

          // Backpressure while paused or buffered well ahead.
          while (
            !abort.signal.aborted &&
            gen === this.streamGen &&
            !this.disposed &&
            (this.video.paused || this.nextCtxTime - ctx.currentTime > BUFFER_AHEAD_S)
          ) {
            await sleep(80, abort.signal)
          }
          if (abort.signal.aborted || gen !== this.streamGen || this.disposed) return

          const [l, r] = downmixToStereo(decoded.channelData)
          if (batchStartMediaSec < 0) batchStartMediaSec = pktSec
          batchRate = decoded.sampleRate || 48000
          batchL.push(l)
          batchR.push(r)
          batchLen += l.length
          if (batchLen >= BATCH_SAMPLES) {
            flushBatch()
          }
        })
        flushBatch()
      } catch (err) {
        if (abort.signal.aborted || gen !== this.streamGen || this.disposed) return
        this.lastError = err instanceof Error ? err.message : String(err)
        this.emit(false)
      }
    })()
  }

  private handlePlay = (): void => {
    if (!this.activeTrack?.needsWasm || !this.ctx) return
    void this.ctx.resume().catch(() => {})
    if (!this.streamAbort) {
      this.startStream(this.video.currentTime || 0)
    }
  }

  private handlePlaying = (): void => {
    if (!this.activeTrack?.needsWasm) return
    const ctx = this.ensureAudioContext()
    void ctx.resume().catch(() => {})
    if (!this.streamAbort) {
      this.startStream(this.video.currentTime || 0)
    } else {
      this.anchorMediaTime = this.video.currentTime
      this.anchorCtxTime = ctx.currentTime
    }
  }

  private handlePause = (): void => {
    if (!this.activeTrack?.needsWasm || !this.ctx) return
    void this.ctx.suspend().catch(() => {})
  }

  private handleSeeking = (): void => {
    if (!this.activeTrack?.needsWasm) return
    this.streamGen++
    this.stopSources()
    this.streamAbort?.abort()
    this.streamAbort = null
  }

  private handleSeeked = (): void => {
    if (!this.activeTrack?.needsWasm) return
    if (!this.video.paused) {
      void this.ctx?.resume().catch(() => {})
      this.startStream(this.video.currentTime || 0)
    }
  }

  private handleRateChange = (): void => {
    if (!this.activeTrack?.needsWasm) return
    const rate = this.video.playbackRate || 1
    for (const s of this.sources) {
      s.playbackRate.value = rate
    }
  }

  private handleVolumeChange = (): void => {
    if (!this.activeTrack?.needsWasm) return
    this.volume = this.video.volume
    if (this.gain) {
      this.gain.gain.value = this.wasmMuted ? 0 : this.volume
    }
  }

  dispose(): void {
    this.disposed = true
    this.probeAbort.abort()
    this.stopStream()
    this.unbindEvents()
    this.freeDecoder()
    if (this.ctx) {
      void this.ctx.close().catch(() => {})
      this.ctx = null
      this.gain = null
    }
  }
}
