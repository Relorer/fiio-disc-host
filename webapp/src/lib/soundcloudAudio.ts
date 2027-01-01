/**
 * Assemble a SoundCloud partial AAC stream (fMP4 HLS, ADTS or MPEG-TS) into
 * a regular audio/mp4 (M4A) file without re-encoding.
 *
 * The module is self-contained (no runtime dependency): a small fMP4
 * demuxer reads the init segment (moov: trak/esds/AudioSpecificConfig/trex)
 * and every moof/mdat fragment (tfhd/tfdt/trun), an MPEG-TS demuxer reads
 * PAT/PMT, strips PES headers and feeds AAC PES payloads into the ADTS path,
 * an ADTS parser strips frame headers (and ID3v2/ID3v1 tags), and a compact
 * MP4 muxer writes ftyp + moov (mvhd, trak/mdia/minf/stbl tables) + mdat.
 * Any malformed or unsupported input rejects with SoundCloudAudioError, never
 * a partial file.
 *
 * The output is compatible with tagDownload() in lib/downloadTags.ts: the
 * movie box is followed by a single mdat and stco/co64 offsets are absolute.
 */

export const SOUNDCLOUD_AUDIO_MIME = 'audio/mp4'
/**
 * Default cap for one assembled track: 300 MiB. That is about 4.3 hours at
 * SoundCloud's 160 kbps AAC preset, covers long mixes, and keeps the browser
 * from holding more than one bounded track in memory on a phone. The cap
 * applies both to received part bytes and to the produced M4A.
 */
export const SOUNDCLOUD_AUDIO_MAX_BYTES = 300 * 1024 * 1024

export type SoundCloudAudioErrorCode =
  | 'invalid_argument'
  | 'empty_input'
  | 'invalid_part_index'
  | 'missing_init'
  | 'unsupported_container'
  | 'invalid_container'
  | 'truncated'
  | 'unsupported_codec'
  | 'parameter_mismatch'
  | 'discontinuity'
  | 'no_samples'
  | 'size_limit'
  | 'duration_mismatch'

export class SoundCloudAudioError extends Error {
  readonly code: SoundCloudAudioErrorCode
  readonly partIndex: number | null

  constructor(
    code: SoundCloudAudioErrorCode,
    message: string,
    options: { partIndex?: number | null; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause })
    this.name = 'SoundCloudAudioError'
    this.code = code
    this.partIndex = options.partIndex ?? null
  }
}

export type SoundCloudAudioBytes = Uint8Array<ArrayBuffer>

export interface SoundCloudAudioPart {
  /** Host part index: 0..partCount-1, strictly increasing. */
  index: number
  bytes: SoundCloudAudioBytes
}

export type SoundCloudAudioPartInput = SoundCloudAudioPart | SoundCloudAudioBytes

export interface AssembleSoundCloudM4AOptions {
  /**
   * `PreparedSession.hasInit`. When omitted the first part is sniffed:
   * ftyp/moov selects fMP4 with an init part, 188-byte 0x47 sync selects
   * MPEG-TS, ADTS sync or ID3 selects ADTS.
   */
  hasInit?: boolean
  /** Track duration from prepare()/track metadata; checked against samples. */
  expectedDurationMs?: number
  /** Cap for received part bytes and produced M4A; default 300 MiB. */
  maxBytes?: number
  signal?: AbortSignal
}

export interface AssembledSoundCloudM4A {
  /** Complete playable M4A (audio/mp4), ready for tagDownload() via File. */
  blob: Blob
  mimeType: typeof SOUNDCLOUD_AUDIO_MIME
  byteLength: number
  durationMs: number
  sampleRate: number
  channels: number
  sampleCount: number
  container: 'fmp4' | 'adts' | 'ts'
  partCount: number
}

const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]
const ADTS_CHANNELS = [0, 1, 2, 3, 4, 5, 6, 8]

function fail(
  code: SoundCloudAudioErrorCode,
  message: string,
  options: { partIndex?: number | null; cause?: unknown } = {},
): never {
  throw new SoundCloudAudioError(code, message, options)
}

function byteAt(bytes: Uint8Array, at: number): number {
  return bytes[at] ?? 0
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(byteAt(bytes, at), byteAt(bytes, at + 1), byteAt(bytes, at + 2), byteAt(bytes, at + 3))
}

function u16(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(2)
  new DataView(out.buffer).setUint16(0, value)
  return out
}

function u32(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value)
  return out
}

function concatBytes(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let size = 0
  for (const part of parts) size += part.byteLength
  const out = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function box(type: string, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let bodySize = 0
  for (const part of parts) bodySize += part.byteLength
  if (bodySize > 0xffffffff - 8) fail('size_limit', `MP4 box ${type} is too large`)
  const out = new Uint8Array(8 + bodySize)
  const view = new DataView(out.buffer)
  view.setUint32(0, out.byteLength)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  let offset = 8
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function fullBox(type: string, version: number, flags: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(4)
  header[0] = version
  header[1] = (flags >>> 16) & 0xff
  header[2] = (flags >>> 8) & 0xff
  header[3] = flags & 0xff
  return box(type, header, ...parts)
}

function zeros(length: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(length)
}

interface Box {
  type: string
  start: number
  headerSize: number
  bodyStart: number
  end: number
}

function readBoxes(bytes: SoundCloudAudioBytes, start: number, end: number, partIndex: number, context: string): Box[] {
  const view = viewOf(bytes)
  const boxes: Box[] = []
  let pos = start
  while (pos < end) {
    if (end - pos < 8) {
      fail('truncated', `${context}: truncated box header at byte ${pos}`, { partIndex })
    }
    const rawSize = view.getUint32(pos)
    const type = fourcc(bytes, pos + 4)
    let headerSize = 8
    let size: number
    if (rawSize === 1) {
      if (end - pos < 16) fail('truncated', `${context}: truncated ${type} largesize`, { partIndex })
      const large = view.getBigUint64(pos + 8)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) {
        fail('invalid_container', `${context}: ${type} box is out of range`, { partIndex })
      }
      headerSize = 16
      size = Number(large)
    } else if (rawSize === 0) {
      size = end - pos
    } else {
      size = rawSize
    }
    if (size < headerSize) fail('invalid_container', `${context}: invalid ${type} box size ${size}`, { partIndex })
    if (pos + size > end) {
      fail('truncated', `${context}: ${type} box extends past the part (${pos + size} > ${end})`, { partIndex })
    }
    boxes.push({ type, start: pos, headerSize, bodyStart: pos + headerSize, end: pos + size })
    pos += size
  }
  return boxes
}

function directChild(boxes: Box[], type: string): Box | undefined {
  return boxes.find((item) => item.type === type)
}

// ---------------------------------------------------------------------------
// AudioSpecificConfig and esds

interface BitReader {
  bytes: Uint8Array
  bit: number
}

function readBits(reader: BitReader, count: number, partIndex: number | null): number {
  if (count < 1 || count > 32) fail('invalid_argument', 'invalid bit count')
  if (reader.bit + count > reader.bytes.byteLength * 8) {
    fail('invalid_container', 'AudioSpecificConfig is truncated', { partIndex })
  }
  let value = 0
  for (let i = 0; i < count; i++) {
    const index = reader.bit + i
    const bit = (byteAt(reader.bytes, index >> 3) >> (7 - (index & 7))) & 1
    value = value * 2 + bit
  }
  reader.bit += count
  return value
}

interface AudioConfig {
  sampleRate: number
  channels: number
  asc: SoundCloudAudioBytes
}

function parseAudioSpecificConfig(asc: SoundCloudAudioBytes, partIndex: number | null): AudioConfig {
  const reader: BitReader = { bytes: asc, bit: 0 }
  const objectType = readBits(reader, 5, partIndex)
  if (objectType === 31) fail('unsupported_codec', 'AAC object type escape is not supported', { partIndex })
  const sampleIndex = readBits(reader, 4, partIndex)
  let sampleRate: number
  if (sampleIndex === 15) {
    sampleRate = readBits(reader, 24, partIndex)
  } else {
    const fromTable = ADTS_SAMPLE_RATES[sampleIndex]
    if (fromTable === undefined)
      fail('invalid_container', `invalid AAC sampling frequency index ${sampleIndex}`, { partIndex })
    sampleRate = fromTable
  }
  const channelConfig = readBits(reader, 4, partIndex)
  const channels = ADTS_CHANNELS[channelConfig]
  if (channels === undefined || channels === 0) {
    fail('unsupported_codec', `unsupported AAC channel configuration ${channelConfig}`, { partIndex })
  }
  if (objectType !== 2) {
    fail('unsupported_codec', `unsupported AAC profile (audioObjectType ${objectType}); expected AAC-LC`, { partIndex })
  }
  if (sampleRate <= 0) fail('invalid_container', 'invalid AAC sample rate', { partIndex })
  return { sampleRate, channels, asc }
}

function encodeAdtsAsc(objectType: number, sampleIndex: number, channels: number): SoundCloudAudioBytes {
  const bits = (objectType << 11) | (sampleIndex << 7) | (channels << 3)
  return u16(bits)
}

function descriptorLength(length: number): Uint8Array<ArrayBuffer> {
  if (length < 0x80) return Uint8Array.of(length)
  if (length < 0x4000) return Uint8Array.of(0x80 | (length >> 7), length & 0x7f)
  if (length < 0x200000) {
    return Uint8Array.of(0x80 | (length >> 14), 0x80 | ((length >> 7) & 0x7f), length & 0x7f)
  }
  return Uint8Array.of(
    0x80 | ((length >> 21) & 0x7f),
    0x80 | ((length >> 14) & 0x7f),
    0x80 | ((length >> 7) & 0x7f),
    length & 0x7f,
  )
}

function descriptor(tag: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes([Uint8Array.of(tag), descriptorLength(body.byteLength), body])
}

function buildEsds(asc: SoundCloudAudioBytes): Uint8Array<ArrayBuffer> {
  const decoderSpecific = descriptor(0x05, asc)
  const decoderConfig = descriptor(
    0x04,
    concatBytes([
      Uint8Array.of(0x40, 0x15), // MPEG-4 Audio, audio stream
      new Uint8Array([0, 0, 0]), // bufferSizeDB
      u32(0), // maxBitrate
      u32(0), // avgBitrate
      decoderSpecific,
    ]),
  )
  const slConfig = descriptor(0x06, Uint8Array.of(0x02))
  const esDescriptor = descriptor(0x03, concatBytes([u16(1), Uint8Array.of(0), decoderConfig, slConfig]))
  return fullBox('esds', 0, 0, esDescriptor)
}

interface ParsedEsds {
  asc: SoundCloudAudioBytes
  objectTypeIndication: number
}

function parseEsds(bytes: SoundCloudAudioBytes, boxInfo: Box, partIndex: number): ParsedEsds {
  if (boxInfo.end - boxInfo.bodyStart < 4) {
    fail('truncated', 'init: truncated esds box', { partIndex })
  }
  // Skip the full-box version/flags.
  const pos = boxInfo.bodyStart + 4
  const end = boxInfo.end
  let asc: SoundCloudAudioBytes | undefined
  let objectTypeIndication: number | undefined

  function readDescriptor(start: number): { tag: number; bodyStart: number; bodyEnd: number } {
    if (start >= end) fail('truncated', 'init: truncated esds descriptor', { partIndex })
    const tag = byteAt(bytes, start)
    let cursor = start + 1
    let length = 0
    let count = 0
    for (;;) {
      if (cursor >= end) fail('truncated', 'init: truncated esds descriptor length', { partIndex })
      const value = byteAt(bytes, cursor)
      cursor++
      count++
      if (count > 4) fail('invalid_container', 'init: esds descriptor length is too long', { partIndex })
      length = (length << 7) | (value & 0x7f)
      if ((value & 0x80) === 0) break
    }
    if (cursor + length > end) fail('truncated', 'init: esds descriptor exceeds box', { partIndex })
    return { tag, bodyStart: cursor, bodyEnd: cursor + length }
  }

  function parseChildren(start: number, stop: number): void {
    let cursor = start
    while (cursor < stop) {
      const desc = readDescriptor(cursor)
      if (desc.bodyEnd > stop) fail('truncated', 'init: esds descriptor exceeds parent', { partIndex })
      if (desc.tag === 0x03) {
        let inner = desc.bodyStart
        if (inner + 3 > desc.bodyEnd) fail('truncated', 'init: truncated ES descriptor', { partIndex })
        const flags = byteAt(bytes, inner + 2)
        inner += 3
        if ((flags & 0x80) !== 0) inner += 2
        if ((flags & 0x40) !== 0) {
          if (inner >= desc.bodyEnd) fail('truncated', 'init: truncated ES URL descriptor', { partIndex })
          inner += 1 + byteAt(bytes, inner)
        }
        if ((flags & 0x20) !== 0) inner += 2
        if (inner > desc.bodyEnd) fail('truncated', 'init: truncated ES optional fields', { partIndex })
        parseChildren(inner, desc.bodyEnd)
      } else if (desc.tag === 0x04) {
        if (desc.bodyEnd - desc.bodyStart < 13) {
          fail('truncated', 'init: truncated DecoderConfigDescriptor', { partIndex })
        }
        objectTypeIndication = byteAt(bytes, desc.bodyStart)
        parseChildren(desc.bodyStart + 13, desc.bodyEnd)
      } else if (desc.tag === 0x05) {
        if (desc.bodyEnd - desc.bodyStart < 2) {
          fail('invalid_container', 'init: AudioSpecificConfig is too short', { partIndex })
        }
        asc = bytes.slice(desc.bodyStart, desc.bodyEnd)
      }
      cursor = desc.bodyEnd
    }
  }

  parseChildren(pos, end)
  if (asc === undefined) fail('invalid_container', 'init: esds has no AudioSpecificConfig', { partIndex })
  if (objectTypeIndication === undefined) {
    fail('invalid_container', 'init: esds has no DecoderConfigDescriptor', { partIndex })
  }
  if (![0x40, 0x66, 0x67, 0x68].includes(objectTypeIndication)) {
    fail('unsupported_codec', `init: unsupported esds objectTypeIndication 0x${objectTypeIndication.toString(16)}`, {
      partIndex,
    })
  }
  return { asc, objectTypeIndication }
}

function findEsds(bytes: SoundCloudAudioBytes, boxes: Box[], partIndex: number, depth = 0): Box | undefined {
  for (const item of boxes) {
    if (item.type === 'esds') return item
    if (item.type === 'wave' && depth < 2) {
      const found = findEsds(
        bytes,
        readBoxes(bytes, item.bodyStart, item.end, partIndex, 'init wave'),
        partIndex,
        depth + 1,
      )
      if (found) return found
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// fMP4 init parsing

interface Fmp4Config extends AudioConfig {
  trackId: number
  timescale: number
  trex: {
    descriptionIndex: number
    duration: number
    size: number
    flags: number
  }
}

interface StsdAudio {
  asc: SoundCloudAudioBytes
  sampleRate: number
  channels: number
}

function parseMp4a(bytes: SoundCloudAudioBytes, entry: Box, partIndex: number): StsdAudio {
  const view = viewOf(bytes)
  if (entry.end - entry.bodyStart < 28) {
    fail('truncated', 'init: truncated mp4a sample entry', { partIndex })
  }
  const body = entry.bodyStart
  const version = view.getUint16(body + 8)
  if (version !== 0) {
    fail('unsupported_codec', `init: unsupported mp4a sample entry version ${version}`, { partIndex })
  }
  const channels = view.getUint16(body + 16)
  const sampleRateFixed = view.getUint32(body + 24)
  const sampleRate = Math.floor(sampleRateFixed / 65536)
  const children = readBoxes(bytes, body + 28, entry.end, partIndex, 'init mp4a')
  const esds = findEsds(bytes, children, partIndex)
  if (!esds) fail('invalid_container', 'init: mp4a has no esds/DecoderSpecificInfo', { partIndex })
  const parsed = parseEsds(bytes, esds, partIndex)
  return { asc: parsed.asc, sampleRate, channels }
}

function parseStsd(bytes: SoundCloudAudioBytes, stsd: Box, partIndex: number): StsdAudio {
  const view = viewOf(bytes)
  if (stsd.end - stsd.bodyStart < 8) fail('truncated', 'init: truncated stsd box', { partIndex })
  const count = view.getUint32(stsd.bodyStart + 4)
  if (count < 1) fail('invalid_container', 'init: stsd has no sample entry', { partIndex })
  const entries = readBoxes(bytes, stsd.bodyStart + 8, stsd.end, partIndex, 'init stsd')
  const entry = entries[0]
  if (!entry) fail('invalid_container', 'init: stsd has no sample entry', { partIndex })
  if (entry.type === 'enca') {
    fail('unsupported_codec', 'init: encrypted AAC (enca) is not supported', { partIndex })
  }
  if (entry.type !== 'mp4a') {
    fail('unsupported_codec', `init: unsupported sample entry ${entry.type}; expected mp4a AAC`, { partIndex })
  }
  return parseMp4a(bytes, entry, partIndex)
}

function parseTkhdTrackId(bytes: SoundCloudAudioBytes, tkhd: Box, partIndex: number): number {
  const view = viewOf(bytes)
  const body = tkhd.bodyStart
  if (tkhd.end - body < 24) fail('truncated', 'init: truncated tkhd box', { partIndex })
  const version = byteAt(bytes, body)
  if (version === 0) return view.getUint32(body + 12)
  if (version === 1) return view.getUint32(body + 20)
  fail('invalid_container', `init: unsupported tkhd version ${version}`, { partIndex })
}

function parseMdhdTimescale(bytes: SoundCloudAudioBytes, mdhd: Box, partIndex: number): number {
  const view = viewOf(bytes)
  const body = mdhd.bodyStart
  const version = byteAt(bytes, body)
  if (version === 0) {
    if (mdhd.end - body < 20) fail('truncated', 'init: truncated mdhd box', { partIndex })
    return view.getUint32(body + 12)
  }
  if (version === 1) {
    if (mdhd.end - body < 32) fail('truncated', 'init: truncated mdhd box', { partIndex })
    return view.getUint32(body + 20)
  }
  fail('invalid_container', `init: unsupported mdhd version ${version}`, { partIndex })
}

function parseHdlrType(bytes: SoundCloudAudioBytes, hdlr: Box, partIndex: number): string {
  if (hdlr.end - hdlr.bodyStart < 12) fail('truncated', 'init: truncated hdlr box', { partIndex })
  return fourcc(bytes, hdlr.bodyStart + 8)
}

function findStsd(bytes: SoundCloudAudioBytes, mdia: Box, partIndex: number): Box | undefined {
  const mdiaChildren = readBoxes(bytes, mdia.bodyStart, mdia.end, partIndex, 'init mdia')
  const minf = directChild(mdiaChildren, 'minf')
  if (!minf) return undefined
  const minfChildren = readBoxes(bytes, minf.bodyStart, minf.end, partIndex, 'init minf')
  const stbl = directChild(minfChildren, 'stbl')
  if (!stbl) return undefined
  const stblChildren = readBoxes(bytes, stbl.bodyStart, stbl.end, partIndex, 'init stbl')
  return directChild(stblChildren, 'stsd')
}

function parseFmp4Init(bytes: SoundCloudAudioBytes, partIndex: number): Fmp4Config {
  const top = readBoxes(bytes, 0, bytes.byteLength, partIndex, 'init')
  const moov = directChild(top, 'moov')
  if (!moov) {
    const hasMedia = top.some((item) => ['moof', 'styp', 'sidx', 'mdat'].includes(item.type))
    if (hasMedia) fail('missing_init', 'fMP4 media part received without init segment', { partIndex })
    fail('missing_init', 'init: no moov box found in init segment', { partIndex })
  }
  if (top.filter((item) => item.type === 'moov').length > 1) {
    fail('invalid_container', 'init: multiple moov boxes', { partIndex })
  }
  if (directChild(top, 'moof')) {
    fail('invalid_container', 'init: moof found inside init segment', { partIndex })
  }
  const moovChildren = readBoxes(bytes, moov.bodyStart, moov.end, partIndex, 'init moov')
  const traks = moovChildren.filter((item) => item.type === 'trak')

  let selected:
    | {
        trackId: number
        timescale: number
        sampleRate: number
        channels: number
        asc: SoundCloudAudioBytes
      }
    | undefined
  for (const trak of traks) {
    const trakChildren = readBoxes(bytes, trak.bodyStart, trak.end, partIndex, 'init trak')
    const mdia = directChild(trakChildren, 'mdia')
    if (!mdia) continue
    const mdiaChildren = readBoxes(bytes, mdia.bodyStart, mdia.end, partIndex, 'init mdia')
    const hdlr = directChild(mdiaChildren, 'hdlr')
    if (!hdlr) continue
    const handler = parseHdlrType(bytes, hdlr, partIndex)
    if (handler !== 'soun') continue
    const tkhd = directChild(trakChildren, 'tkhd')
    if (!tkhd) fail('invalid_container', 'init: audio trak has no tkhd', { partIndex })
    const mdhd = directChild(mdiaChildren, 'mdhd')
    if (!mdhd) fail('invalid_container', 'init: audio trak has no mdhd', { partIndex })
    const stsd = findStsd(bytes, mdia, partIndex)
    if (!stsd) fail('invalid_container', 'init: audio trak has no stsd', { partIndex })
    const trackId = parseTkhdTrackId(bytes, tkhd, partIndex)
    const timescale = parseMdhdTimescale(bytes, mdhd, partIndex)
    if (timescale <= 0) fail('invalid_container', 'init: mdhd timescale is zero', { partIndex })
    const stsdAudio = parseStsd(bytes, stsd, partIndex)
    const audio = parseAudioSpecificConfig(stsdAudio.asc, partIndex)
    if (audio.sampleRate !== timescale) {
      fail(
        'parameter_mismatch',
        `init: mdhd timescale ${timescale} does not match AAC sample rate ${audio.sampleRate}`,
        { partIndex },
      )
    }
    if (stsdAudio.sampleRate > 0 && stsdAudio.sampleRate !== audio.sampleRate) {
      fail(
        'parameter_mismatch',
        `init: mp4a sample rate ${stsdAudio.sampleRate} does not match AAC sample rate ${audio.sampleRate}`,
        { partIndex },
      )
    }
    if (stsdAudio.channels > 0 && stsdAudio.channels !== audio.channels) {
      fail(
        'parameter_mismatch',
        `init: mp4a channels ${stsdAudio.channels} do not match AAC channels ${audio.channels}`,
        { partIndex },
      )
    }
    selected = { trackId, timescale, sampleRate: audio.sampleRate, channels: audio.channels, asc: audio.asc }
    break
  }
  if (!selected) fail('unsupported_codec', 'init: no AAC audio track found', { partIndex })

  const mvex = directChild(moovChildren, 'mvex')
  if (!mvex) fail('invalid_container', 'init: missing mvex/trex fragment defaults', { partIndex })
  const mvexChildren = readBoxes(bytes, mvex.bodyStart, mvex.end, partIndex, 'init mvex')
  const trex = mvexChildren
    .filter((item) => item.type === 'trex')
    .find((item) => {
      if (item.end - item.bodyStart < 24) fail('truncated', 'init: truncated trex box', { partIndex })
      return viewOf(bytes).getUint32(item.bodyStart + 4) === selected.trackId
    })
  if (!trex) fail('invalid_container', 'init: no trex entry for audio track', { partIndex })
  const trexView = viewOf(bytes)
  const descriptionIndex = trexView.getUint32(trex.bodyStart + 8)
  if (descriptionIndex !== 0 && descriptionIndex !== 1) {
    fail('parameter_mismatch', `init: unsupported trex sample description index ${descriptionIndex}`, { partIndex })
  }
  return {
    ...selected,
    trex: {
      descriptionIndex,
      duration: trexView.getUint32(trex.bodyStart + 12),
      size: trexView.getUint32(trex.bodyStart + 16),
      flags: trexView.getUint32(trex.bodyStart + 20),
    },
  }
}

// ---------------------------------------------------------------------------
// fMP4 fragment demuxing

interface AudioChunk {
  durations: number[]
  sizes: number[]
  pieces: SoundCloudAudioBytes[]
  payloadBytes: number
}

interface TrackState {
  kind: 'fmp4' | 'adts' | 'ts'
  sampleRate: number
  channels: number
  asc: SoundCloudAudioBytes
  timescale: number
  frameLength: number
  expectedTicks: number
  chunks: AudioChunk[]
  sampleCount: number
  payloadBytes: number
}

function makeChunk(durations: number[], sizes: number[], pieces: SoundCloudAudioBytes[]): AudioChunk {
  let payloadBytes = 0
  for (const size of sizes) payloadBytes += size
  return { durations, sizes, pieces, payloadBytes }
}

function checkPayloadLimit(state: TrackState, maxBytes: number, partIndex: number): void {
  if (state.payloadBytes > maxBytes) {
    fail('size_limit', `assembled audio exceeds ${maxBytes} bytes`, { partIndex })
  }
}

function inMdat(ranges: { start: number; end: number }[], start: number, end: number): boolean {
  for (const range of ranges) {
    if (start >= range.start && end <= range.end) return true
  }
  return false
}

function processFmp4Media(
  bytes: SoundCloudAudioBytes,
  partIndex: number,
  config: Fmp4Config,
  state: TrackState,
  maxBytes: number,
): void {
  const view = viewOf(bytes)
  const top = readBoxes(bytes, 0, bytes.byteLength, partIndex, `part ${partIndex}`)
  const mdatRanges: { start: number; end: number }[] = []
  for (const item of top) {
    if (item.type === 'mdat') mdatRanges.push({ start: item.bodyStart, end: item.end })
    if (item.type === 'moov') fail('invalid_container', 'media part contains moov (init) box', { partIndex })
  }
  const moofs = top.filter((item) => item.type === 'moof')
  if (moofs.length === 0) {
    const knownIgnored = ['styp', 'sidx', 'ssix', 'prft', 'emsg', 'free', 'skip', 'uuid', 'mdat']
    if (top.length > 0 && top.every((item) => knownIgnored.includes(item.type))) {
      fail('invalid_container', 'media part has no moof box', { partIndex })
    }
    fail('invalid_container', 'media part is not an fMP4 fragment', { partIndex })
  }

  let partSamples = 0
  for (const moof of moofs) {
    const moofChildren = readBoxes(bytes, moof.bodyStart, moof.end, partIndex, 'moof')
    const trafs = moofChildren.filter((item) => item.type === 'traf')
    if (trafs.length === 0) fail('invalid_container', 'moof has no traf box', { partIndex })
    let moofSamples = 0
    for (const traf of trafs) {
      const trafChildren = readBoxes(bytes, traf.bodyStart, traf.end, partIndex, 'traf')
      const tfhd = directChild(trafChildren, 'tfhd')
      if (!tfhd) fail('invalid_container', 'traf has no tfhd box', { partIndex })
      if (tfhd.end - tfhd.bodyStart < 8) fail('truncated', 'truncated tfhd box', { partIndex })
      const tfhdFlags = view.getUint32(tfhd.bodyStart) & 0xffffff
      const trackId = view.getUint32(tfhd.bodyStart + 4)
      if (trackId !== config.trackId) {
        fail('parameter_mismatch', `fragment track id ${trackId} does not match init track ${config.trackId}`, {
          partIndex,
        })
      }
      let cursor = tfhd.bodyStart + 8
      const need = (count: number): void => {
        if (cursor + count > tfhd.end) fail('truncated', 'truncated tfhd fields', { partIndex })
      }
      let baseDataOffset: number | undefined
      if ((tfhdFlags & 0x000001) !== 0) {
        need(8)
        const value = view.getBigUint64(cursor)
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
          fail('invalid_container', 'tfhd base_data_offset is out of range', { partIndex })
        }
        baseDataOffset = Number(value)
        cursor += 8
      }
      let descriptionIndex: number | undefined
      if ((tfhdFlags & 0x000002) !== 0) {
        need(4)
        descriptionIndex = view.getUint32(cursor)
        cursor += 4
      }
      let defaultDuration: number | undefined
      if ((tfhdFlags & 0x000008) !== 0) {
        need(4)
        defaultDuration = view.getUint32(cursor)
        cursor += 4
      }
      let defaultSize: number | undefined
      if ((tfhdFlags & 0x000010) !== 0) {
        need(4)
        defaultSize = view.getUint32(cursor)
        cursor += 4
      }
      if ((tfhdFlags & 0x000020) !== 0) {
        need(4)
        cursor += 4 // default_sample_flags: not needed for audio timing
      }
      const effectiveDescription = descriptionIndex ?? config.trex.descriptionIndex
      if (effectiveDescription !== 0 && effectiveDescription !== 1) {
        fail('parameter_mismatch', `fragment uses sample description index ${effectiveDescription}`, { partIndex })
      }
      if ((tfhdFlags & 0x010000) !== 0 && trafChildren.some((item) => item.type === 'trun')) {
        fail('invalid_container', 'tfhd duration-is-empty with trun samples', { partIndex })
      }
      const tfdt = directChild(trafChildren, 'tfdt')
      if (tfdt) {
        if (tfdt.end - tfdt.bodyStart < 8) fail('truncated', 'truncated tfdt box', { partIndex })
        const version = byteAt(bytes, tfdt.bodyStart)
        let baseTime: bigint
        if (version === 0) {
          baseTime = BigInt(view.getUint32(tfdt.bodyStart + 4))
        } else if (version === 1) {
          if (tfdt.end - tfdt.bodyStart < 12) fail('truncated', 'truncated tfdt box', { partIndex })
          baseTime = view.getBigUint64(tfdt.bodyStart + 4)
        } else {
          fail('invalid_container', `unsupported tfdt version ${version}`, { partIndex })
        }
        if (baseTime > BigInt(Number.MAX_SAFE_INTEGER)) {
          fail('invalid_container', 'tfdt baseMediaDecodeTime is out of range', { partIndex })
        }
        if (Number(baseTime) !== state.expectedTicks) {
          fail(
            'discontinuity',
            `fragment decode time ${baseTime.toString()} does not match expected ${state.expectedTicks}`,
            { partIndex },
          )
        }
      }
      const base = baseDataOffset ?? moof.start
      let nextDataOffset: number | undefined
      let sawTrun = false
      for (const trun of trafChildren.filter((item) => item.type === 'trun')) {
        sawTrun = true
        const body = trun.bodyStart
        if (trun.end - body < 8) fail('truncated', 'truncated trun box', { partIndex })
        const version = byteAt(bytes, body)
        if (version !== 0 && version !== 1) {
          fail('invalid_container', `unsupported trun version ${version}`, { partIndex })
        }
        const trunFlags = view.getUint32(body) & 0xffffff
        const sampleCount = view.getUint32(body + 4)
        let at = body + 8
        const require = (count: number): void => {
          if (at + count > trun.end) fail('truncated', 'truncated trun sample table', { partIndex })
        }
        let dataOffset: number | undefined
        if ((trunFlags & 0x000001) !== 0) {
          require(4)
          dataOffset = view.getInt32(at)
          at += 4
        }
        if ((trunFlags & 0x000004) !== 0) {
          require(4)
          at += 4 // first-sample-flags: not relevant for audio timing
        }
        const hasDuration = (trunFlags & 0x000100) !== 0
        const hasSize = (trunFlags & 0x000200) !== 0
        const hasSampleFlags = (trunFlags & 0x000400) !== 0
        const hasCts = (trunFlags & 0x000800) !== 0
        const entrySize = (hasDuration ? 4 : 0) + (hasSize ? 4 : 0) + (hasSampleFlags ? 4 : 0) + (hasCts ? 4 : 0)
        if (at + sampleCount * entrySize > trun.end) {
          fail('truncated', 'trun sample table extends past the box', { partIndex })
        }
        let dataStart: number
        if (dataOffset !== undefined) {
          dataStart = base + dataOffset
        } else if (nextDataOffset !== undefined) {
          dataStart = nextDataOffset
        } else {
          dataStart = base
        }
        if (dataOffset !== undefined && dataStart < 0) {
          fail('invalid_container', 'trun data offset points before the part start', { partIndex })
        }
        let dataCursor = dataStart
        const durations: number[] = []
        const sizes: number[] = []
        const pieces: SoundCloudAudioBytes[] = []
        let runStart = -1
        let runEnd = -1
        const flushRun = (): void => {
          if (runStart >= 0) {
            pieces.push(bytes.subarray(runStart, runEnd))
            runStart = -1
            runEnd = -1
          }
        }
        for (let i = 0; i < sampleCount; i++) {
          let duration = 0
          let size = 0
          if (hasDuration) {
            duration = view.getUint32(at)
            at += 4
          }
          if (hasSize) {
            size = view.getUint32(at)
            at += 4
          }
          if (hasSampleFlags) at += 4
          if (hasCts) at += 4
          const resolvedDuration = hasDuration ? duration : (defaultDuration ?? config.trex.duration)
          const resolvedSize = hasSize ? size : (defaultSize ?? config.trex.size)
          if (!Number.isInteger(resolvedDuration) || resolvedDuration <= 0) {
            fail('invalid_container', 'sample has no positive duration', { partIndex })
          }
          if (!Number.isInteger(resolvedSize) || resolvedSize <= 0) {
            fail('invalid_container', 'sample has no positive size', { partIndex })
          }
          const sampleStart = dataCursor
          const sampleEnd = sampleStart + resolvedSize
          if (sampleEnd > bytes.byteLength) {
            fail('truncated', 'sample data extends past the part', { partIndex })
          }
          if (!inMdat(mdatRanges, sampleStart, sampleEnd)) {
            fail('invalid_container', 'sample data is outside mdat', { partIndex })
          }
          if (runStart >= 0 && sampleStart === runEnd) {
            runEnd = sampleEnd
          } else {
            flushRun()
            runStart = sampleStart
            runEnd = sampleEnd
          }
          dataCursor = sampleEnd
          durations.push(resolvedDuration)
          sizes.push(resolvedSize)
          const nextExpected = state.expectedTicks + resolvedDuration
          if (!Number.isSafeInteger(nextExpected) || nextExpected > 0xffffffff) {
            fail('invalid_container', 'audio timeline exceeds 32-bit MP4 duration range', { partIndex })
          }
          state.expectedTicks = nextExpected
          moofSamples++
          partSamples++
        }
        flushRun()
        nextDataOffset = dataCursor
        if (durations.length > 0) {
          const chunk = makeChunk(durations, sizes, pieces)
          state.chunks.push(chunk)
          state.sampleCount += durations.length
          state.payloadBytes += chunk.payloadBytes
          checkPayloadLimit(state, maxBytes, partIndex)
        }
      }
      if (!sawTrun && (tfhdFlags & 0x010000) === 0) {
        fail('invalid_container', 'traf has no trun box', { partIndex })
      }
    }
    if (moofSamples === 0) fail('invalid_container', 'moof contains no audio samples', { partIndex })
  }
  if (partSamples === 0) fail('invalid_container', 'media part contains no audio samples', { partIndex })
}

// ---------------------------------------------------------------------------
// ADTS demuxing

function isMpegTs(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 188 || byteAt(bytes, 0) !== 0x47) return false
  if (bytes.byteLength > 188 && byteAt(bytes, 188) !== 0x47) return false
  if (bytes.byteLength > 376 && byteAt(bytes, 376) !== 0x47) return false
  return true
}

function sniffFirstPart(bytes: SoundCloudAudioBytes, partIndex: number): 'fmp4-init' | 'fmp4-media' | 'adts' | 'ts' {
  if (isMpegTs(bytes)) return 'ts'
  if (bytes.byteLength >= 8) {
    const type = fourcc(bytes, 4)
    if (type === 'ftyp' || type === 'moov' || type === 'free' || type === 'wide' || type === 'udta') {
      return 'fmp4-init'
    }
    if (['styp', 'sidx', 'moof', 'mdat', 'emsg', 'prft'].includes(type)) return 'fmp4-media'
  }
  if (bytes.byteLength >= 2) {
    const b0 = byteAt(bytes, 0)
    const b1 = byteAt(bytes, 1)
    if (b0 === 0xff && (b1 & 0xf0) === 0xf0) return 'adts'
    if (b0 === 0x49 && b1 === 0x44 && bytes.byteLength >= 3 && byteAt(bytes, 2) === 0x33) return 'adts'
    if (b0 === 0x54 && b1 === 0x41 && bytes.byteLength >= 3 && byteAt(bytes, 2) === 0x47) return 'adts'
  }
  fail('unsupported_container', 'unrecognized container: expected fMP4 init/media, MPEG-TS or ADTS AAC', {
    partIndex,
  })
}

function parseId3v2Size(bytes: Uint8Array, pos: number, limit: number, partIndex: number): number {
  if (pos + 10 > limit) fail('truncated', 'truncated ID3v2 header', { partIndex })
  for (let i = 6; i < 10; i++) {
    if ((byteAt(bytes, pos + i) & 0x80) !== 0) {
      fail('invalid_container', 'invalid ID3v2 syncsafe size', { partIndex })
    }
  }
  const size =
    (byteAt(bytes, pos + 6) << 21) |
    (byteAt(bytes, pos + 7) << 14) |
    (byteAt(bytes, pos + 8) << 7) |
    byteAt(bytes, pos + 9)
  const footer = (byteAt(bytes, pos + 5) & 0x10) !== 0 ? 10 : 0
  return 10 + size + footer
}

function processAdtsPart(
  partBytes: SoundCloudAudioBytes,
  partIndex: number,
  state: TrackState | undefined,
  maxBytes: number,
  carry: SoundCloudAudioBytes | undefined,
  kind: 'adts' | 'ts' = 'adts',
): { state: TrackState | undefined; carry: SoundCloudAudioBytes | undefined } {
  const combined = carry ? concatBytes([carry, partBytes]) : partBytes
  let pos = 0
  let output = new Uint8Array(combined.byteLength)
  let written = 0
  let framesInChunk = 0
  const durations: number[] = []
  const sizes: number[] = []
  let current = state

  while (pos < combined.byteLength) {
    const remaining = combined.byteLength - pos
    if (
      remaining >= 3 &&
      byteAt(combined, pos) === 0x49 &&
      byteAt(combined, pos + 1) === 0x44 &&
      byteAt(combined, pos + 2) === 0x33
    ) {
      // ID3v2 at a frame boundary.
      if (remaining < 10) break
      const total = parseId3v2Size(combined, pos, combined.byteLength, partIndex)
      if (remaining < total) break
      pos += total
      continue
    }
    if (
      remaining >= 3 &&
      byteAt(combined, pos) === 0x54 &&
      byteAt(combined, pos + 1) === 0x41 &&
      byteAt(combined, pos + 2) === 0x47
    ) {
      // ID3v1 (128 bytes) at the end of the stream or at a frame boundary.
      if (remaining < 128) break
      pos += 128
      continue
    }
    if (remaining < 7) break
    const b0 = byteAt(combined, pos)
    const b1 = byteAt(combined, pos + 1)
    if (b0 !== 0xff || (b1 & 0xf0) !== 0xf0) {
      fail('invalid_container', `invalid ADTS sync at byte ${pos}`, { partIndex })
    }
    const layer = (b1 >> 1) & 0x03
    if (layer !== 0) fail('invalid_container', 'invalid ADTS layer (must be 0 for AAC)', { partIndex })
    const protectionAbsent = (b1 & 0x01) !== 0
    const headerSize = protectionAbsent ? 7 : 9
    const b2 = byteAt(combined, pos + 2)
    const profile = (b2 >> 6) & 0x03
    const sampleIndex = (b2 >> 2) & 0x0f
    const channelConfig = ((b2 & 0x01) << 2) | ((byteAt(combined, pos + 3) >> 6) & 0x03)
    const b3 = byteAt(combined, pos + 3)
    const b4 = byteAt(combined, pos + 4)
    const b5 = byteAt(combined, pos + 5)
    const b6 = byteAt(combined, pos + 6)
    const frameLength = ((b3 & 0x03) << 11) | (b4 << 3) | ((b5 >> 5) & 0x07)
    const rawBlocks = b6 & 0x03
    const objectType = profile + 1
    if (objectType !== 2) {
      fail('unsupported_codec', `unsupported ADTS profile (objectType ${objectType}); expected AAC-LC`, { partIndex })
    }
    if (sampleIndex >= ADTS_SAMPLE_RATES.length) {
      fail('invalid_container', `invalid ADTS sampling frequency index ${sampleIndex}`, { partIndex })
    }
    const sampleRate = ADTS_SAMPLE_RATES[sampleIndex] ?? 0
    const channels = ADTS_CHANNELS[channelConfig]
    if (channels === undefined || channels === 0) {
      fail('unsupported_codec', `unsupported ADTS channel configuration ${channelConfig}`, { partIndex })
    }
    if (rawBlocks !== 0) {
      fail('unsupported_codec', 'ADTS frames with multiple raw data blocks are not supported', { partIndex })
    }
    if (frameLength < headerSize) {
      fail('invalid_container', `invalid ADTS frame length ${frameLength}`, { partIndex })
    }
    if (remaining < frameLength) break
    const payloadSize = frameLength - headerSize
    if (payloadSize <= 0) fail('invalid_container', 'ADTS frame has no AAC payload', { partIndex })
    if (!current) {
      const asc = encodeAdtsAsc(objectType, sampleIndex, channels)
      const parsed = parseAudioSpecificConfig(asc, partIndex)
      current = {
        kind,
        sampleRate: parsed.sampleRate,
        channels: parsed.channels,
        asc: parsed.asc,
        timescale: parsed.sampleRate,
        frameLength: 1024,
        expectedTicks: 0,
        chunks: [],
        sampleCount: 0,
        payloadBytes: 0,
      }
    } else if (current.sampleRate !== sampleRate || current.channels !== channels || current.kind !== kind) {
      fail(
        'parameter_mismatch',
        `ADTS parameters changed at frame ${current.sampleCount} (${sampleRate} Hz / ${channels} ch vs ${current.sampleRate} Hz / ${current.channels} ch)`,
        { partIndex },
      )
    }
    if (written + payloadSize > output.byteLength) {
      const grown = new Uint8Array(written + payloadSize + combined.byteLength)
      grown.set(output.subarray(0, written))
      output = grown
    }
    output.set(combined.subarray(pos + headerSize, pos + frameLength), written)
    written += payloadSize
    durations.push(1024)
    sizes.push(payloadSize)
    framesInChunk++
    const nextExpected = current.expectedTicks + 1024
    if (nextExpected > 0xffffffff) {
      fail('invalid_container', 'audio timeline exceeds 32-bit MP4 duration range', { partIndex })
    }
    current.expectedTicks = nextExpected
    current.sampleCount++
    pos += frameLength
  }

  if (current && framesInChunk > 0) {
    const piece = output.slice(0, written)
    const chunk = makeChunk(durations, sizes, [piece])
    current.chunks.push(chunk)
    current.payloadBytes += chunk.payloadBytes
    checkPayloadLimit(current, maxBytes, partIndex)
  }
  const remaining = combined.byteLength - pos
  const nextCarry = remaining > 0 ? combined.slice(pos) : undefined
  return { state: current, carry: nextCarry }
}

function finishAdtsCarry(carry: SoundCloudAudioBytes | undefined, partIndex: number): void {
  if (!carry || carry.byteLength === 0) return
  // Anything left after the final part is a truncated frame/tag.
  fail('truncated', `ADTS stream ends with ${carry.byteLength} incomplete bytes`, { partIndex })
}

// ---------------------------------------------------------------------------
// MPEG-TS demuxing (188-byte packets -> PAT/PMT -> PES -> ADTS path)

const TS_PACKET_SIZE = 188
const TS_SYNC_BYTE = 0x47
const TS_NULL_PID = 0x1fff
const TS_STREAM_TYPE_ADTS_AAC = 0x0f
const TS_MAX_PES_BYTES = 4 * 1024 * 1024
const PTS_MODULO = 2 ** 33

interface TsPesState {
  chunks: Uint8Array[]
  length: number
  expectedBytes: number | null
  lengthParsed: boolean
}

interface TsDemuxState {
  /** Bytes of a 188-byte packet split across the previous part boundary. */
  carry: SoundCloudAudioBytes | undefined
  pmtPids: number[]
  audioPid: number | null
  patSeen: boolean
  pmtSeen: boolean
  continuity: Map<number, number>
  pes: TsPesState | null
  lastPts: number | null
}

function createTsDemuxState(): TsDemuxState {
  return {
    carry: undefined,
    pmtPids: [],
    audioPid: null,
    patSeen: false,
    pmtSeen: false,
    continuity: new Map(),
    pes: null,
    lastPts: null,
  }
}

function pesByte(pes: TsPesState, index: number): number {
  let offset = 0
  for (const chunk of pes.chunks) {
    if (index < offset + chunk.byteLength) return byteAt(chunk, index - offset)
    offset += chunk.byteLength
  }
  return 0
}

function readPesPts(data: Uint8Array, at: number, partIndex: number): number {
  const b0 = byteAt(data, at)
  const b1 = byteAt(data, at + 1)
  const b2 = byteAt(data, at + 2)
  const b3 = byteAt(data, at + 3)
  const b4 = byteAt(data, at + 4)
  if ((b0 & 0x01) !== 1 || (b2 & 0x01) !== 1 || (b4 & 0x01) !== 1) {
    fail('invalid_container', 'invalid MPEG-TS PES PTS marker bits', { partIndex })
  }
  return ((b0 >> 1) & 0x07) * 2 ** 30 + b1 * 2 ** 22 + ((b2 >> 1) & 0x7f) * 2 ** 15 + b3 * 2 ** 7 + ((b4 >> 1) & 0x7f)
}

function finishTsPes(ts: TsDemuxState, partIndex: number, audioChunks: Uint8Array[]): void {
  const pes = ts.pes
  if (!pes) return
  ts.pes = null
  if (!pes.lengthParsed) {
    fail('truncated', 'MPEG-TS PES packet is truncated before its header', { partIndex })
  }
  if (pes.expectedBytes !== null && pes.length !== pes.expectedBytes) {
    if (pes.length < pes.expectedBytes) {
      fail('truncated', `MPEG-TS PES packet is truncated (${pes.length} of ${pes.expectedBytes} bytes)`, { partIndex })
    }
    fail(
      'invalid_container',
      `MPEG-TS PES packet is longer than declared (${pes.length} > ${pes.expectedBytes} bytes)`,
      { partIndex },
    )
  }
  if (pes.length < 9) fail('truncated', 'MPEG-TS PES header is truncated', { partIndex })
  const data = concatBytes(pes.chunks)
  if (byteAt(data, 0) !== 0x00 || byteAt(data, 1) !== 0x00 || byteAt(data, 2) !== 0x01) {
    fail('invalid_container', 'MPEG-TS PES start code is missing', { partIndex })
  }
  const streamId = byteAt(data, 3)
  if (!(streamId === 0xbd || (streamId >= 0xc0 && streamId <= 0xdf))) {
    fail('unsupported_codec', `MPEG-TS audio PES has unsupported stream id 0x${streamId.toString(16)}`, {
      partIndex,
    })
  }
  if ((byteAt(data, 6) & 0xc0) !== 0x80) {
    fail('invalid_container', 'invalid MPEG-TS PES flags', { partIndex })
  }
  const headerDataLength = byteAt(data, 8)
  const payloadStart = 9 + headerDataLength
  if (payloadStart > data.byteLength) {
    fail('truncated', 'MPEG-TS PES optional header is truncated', { partIndex })
  }
  const ptsDtsFlags = (byteAt(data, 7) >> 6) & 0x03
  if (ptsDtsFlags === 1) {
    fail('invalid_container', 'invalid MPEG-TS PES PTS_DTS flags', { partIndex })
  }
  if (ptsDtsFlags >= 2) {
    if (headerDataLength < 5) fail('truncated', 'MPEG-TS PES PTS is missing', { partIndex })
    const pts = readPesPts(data, 9, partIndex)
    if (ts.lastPts !== null) {
      const delta = (pts - ts.lastPts + PTS_MODULO) % PTS_MODULO
      if (delta > PTS_MODULO / 2) {
        fail('discontinuity', `MPEG-TS PTS moved backwards (${ts.lastPts} -> ${pts})`, { partIndex })
      }
    }
    ts.lastPts = pts
  }
  if (payloadStart < data.byteLength) audioChunks.push(data.slice(payloadStart))
}

function appendTsPes(ts: TsDemuxState, payload: Uint8Array, partIndex: number, audioChunks: Uint8Array[]): void {
  const pes = ts.pes
  if (!pes) {
    fail('invalid_container', 'MPEG-TS audio packet does not start with a PES header', { partIndex })
  }
  pes.chunks.push(payload.slice())
  pes.length += payload.byteLength
  if (!pes.lengthParsed && pes.length >= 6) {
    const lengthField = (pesByte(pes, 4) << 8) | pesByte(pes, 5)
    if (lengthField === 0) {
      pes.expectedBytes = null
    } else {
      if (lengthField < 3) {
        fail('invalid_container', `invalid MPEG-TS PES packet length ${lengthField}`, { partIndex })
      }
      pes.expectedBytes = 6 + lengthField
    }
    pes.lengthParsed = true
  }
  if (pes.length > TS_MAX_PES_BYTES) {
    fail('invalid_container', `MPEG-TS PES packet exceeds ${TS_MAX_PES_BYTES} bytes`, { partIndex })
  }
  if (pes.lengthParsed && pes.expectedBytes !== null) {
    if (pes.length > pes.expectedBytes) {
      fail(
        'invalid_container',
        `MPEG-TS PES packet is longer than declared (${pes.length} > ${pes.expectedBytes} bytes)`,
        { partIndex },
      )
    }
    if (pes.length === pes.expectedBytes) finishTsPes(ts, partIndex, audioChunks)
  }
}

function parseTsPat(payload: Uint8Array, ts: TsDemuxState, partIndex: number): void {
  const pointer = byteAt(payload, 0)
  const start = 1 + pointer
  if (start >= payload.byteLength) fail('truncated', 'truncated MPEG-TS PAT section', { partIndex })
  const section = payload.subarray(start)
  if (section.byteLength < 9) fail('truncated', 'truncated MPEG-TS PAT section', { partIndex })
  if (byteAt(section, 0) !== 0x00) fail('invalid_container', 'invalid MPEG-TS PAT table id', { partIndex })
  if ((byteAt(section, 1) & 0x80) === 0) {
    fail('invalid_container', 'MPEG-TS PAT section syntax indicator is clear', { partIndex })
  }
  const sectionLength = ((byteAt(section, 1) & 0x0f) << 8) | byteAt(section, 2)
  if (sectionLength > 1021 || 3 + sectionLength > section.byteLength) {
    fail('truncated', 'truncated MPEG-TS PAT section', { partIndex })
  }
  const end = 3 + sectionLength - 4
  if (end < 8) fail('invalid_container', 'invalid MPEG-TS PAT section length', { partIndex })
  for (let pos = 8; pos + 4 <= end; pos += 4) {
    const programNumber = (byteAt(section, pos) << 8) | byteAt(section, pos + 1)
    const pid = ((byteAt(section, pos + 2) & 0x1f) << 8) | byteAt(section, pos + 3)
    if (programNumber !== 0 && !ts.pmtPids.includes(pid)) ts.pmtPids.push(pid)
  }
  ts.patSeen = true
}

function parseTsPmt(payload: Uint8Array, ts: TsDemuxState, partIndex: number): void {
  const pointer = byteAt(payload, 0)
  const start = 1 + pointer
  if (start >= payload.byteLength) fail('truncated', 'truncated MPEG-TS PMT section', { partIndex })
  const section = payload.subarray(start)
  if (section.byteLength < 16) fail('truncated', 'truncated MPEG-TS PMT section', { partIndex })
  if (byteAt(section, 0) !== 0x02) fail('invalid_container', 'invalid MPEG-TS PMT table id', { partIndex })
  if ((byteAt(section, 1) & 0x80) === 0) {
    fail('invalid_container', 'MPEG-TS PMT section syntax indicator is clear', { partIndex })
  }
  const sectionLength = ((byteAt(section, 1) & 0x0f) << 8) | byteAt(section, 2)
  if (sectionLength > 1021 || 3 + sectionLength > section.byteLength) {
    fail('truncated', 'truncated MPEG-TS PMT section', { partIndex })
  }
  const end = 3 + sectionLength - 4
  if (end < 12) fail('invalid_container', 'invalid MPEG-TS PMT section length', { partIndex })
  const programInfoLength = ((byteAt(section, 10) & 0x0f) << 8) | byteAt(section, 11)
  let pos = 12 + programInfoLength
  if (pos > end) fail('invalid_container', 'invalid MPEG-TS PMT program info length', { partIndex })
  while (pos + 5 <= end) {
    const streamType = byteAt(section, pos)
    const pid = ((byteAt(section, pos + 1) & 0x1f) << 8) | byteAt(section, pos + 2)
    const esInfoLength = ((byteAt(section, pos + 3) & 0x0f) << 8) | byteAt(section, pos + 4)
    pos += 5 + esInfoLength
    if (pos > end) fail('invalid_container', 'invalid MPEG-TS PMT ES info length', { partIndex })
    if (streamType === TS_STREAM_TYPE_ADTS_AAC && ts.audioPid === null) ts.audioPid = pid
  }
  ts.pmtSeen = true
}

function processTsPacket(packet: Uint8Array, ts: TsDemuxState, partIndex: number, audioChunks: Uint8Array[]): void {
  if (byteAt(packet, 0) !== TS_SYNC_BYTE) {
    fail('invalid_container', 'MPEG-TS sync byte 0x47 is missing', { partIndex })
  }
  const b1 = byteAt(packet, 1)
  const b2 = byteAt(packet, 2)
  const b3 = byteAt(packet, 3)
  if ((b1 & 0x80) !== 0) fail('invalid_container', 'MPEG-TS transport error indicator is set', { partIndex })
  const pusi = (b1 & 0x40) !== 0
  const pid = ((b1 & 0x1f) << 8) | b2
  if ((b3 & 0xc0) !== 0) fail('unsupported_codec', 'MPEG-TS packet is scrambled', { partIndex })
  const adaptationFieldControl = (b3 >> 4) & 0x03
  if (adaptationFieldControl === 0) {
    fail('invalid_container', 'MPEG-TS adaptation field control is reserved', { partIndex })
  }
  const cc = b3 & 0x0f
  const hasAdaptation = (adaptationFieldControl & 2) !== 0
  const hasPayload = (adaptationFieldControl & 1) !== 0
  let payloadStart = 4
  if (hasAdaptation) {
    payloadStart = 5 + byteAt(packet, 4)
    if (payloadStart > TS_PACKET_SIZE) {
      fail('invalid_container', 'MPEG-TS adaptation field is out of range', { partIndex })
    }
  }
  if (pid === TS_NULL_PID) return
  if (hasPayload) {
    const previous = ts.continuity.get(pid)
    if (previous !== undefined) {
      if (cc === previous) return // duplicate packet
      if (cc !== ((previous + 1) & 0x0f)) {
        fail('discontinuity', `MPEG-TS continuity counter jumped on PID 0x${pid.toString(16)}`, { partIndex })
      }
    }
    ts.continuity.set(pid, cc)
  }
  if (!hasPayload || payloadStart >= TS_PACKET_SIZE) return
  const payload = packet.subarray(payloadStart)
  if (pid === 0) {
    if (pusi) parseTsPat(payload, ts, partIndex)
    return
  }
  if (ts.pmtPids.includes(pid)) {
    if (pusi) parseTsPmt(payload, ts, partIndex)
    return
  }
  if (ts.audioPid === null || pid !== ts.audioPid) return
  if (pusi) {
    if (ts.pes) finishTsPes(ts, partIndex, audioChunks)
    ts.pes = { chunks: [], length: 0, expectedBytes: null, lengthParsed: false }
  }
  appendTsPes(ts, payload, partIndex, audioChunks)
}

function processTsPart(
  partBytes: SoundCloudAudioBytes,
  partIndex: number,
  ts: TsDemuxState,
  state: TrackState | undefined,
  maxBytes: number,
  carry: SoundCloudAudioBytes | undefined,
): { state: TrackState | undefined; carry: SoundCloudAudioBytes | undefined } {
  const combined = ts.carry ? concatBytes([ts.carry, partBytes]) : partBytes
  const audioChunks: Uint8Array[] = []
  let offset = 0
  while (offset + TS_PACKET_SIZE <= combined.byteLength) {
    processTsPacket(combined.subarray(offset, offset + TS_PACKET_SIZE), ts, partIndex, audioChunks)
    offset += TS_PACKET_SIZE
  }
  const remainder = combined.byteLength - offset
  ts.carry = remainder > 0 ? combined.slice(offset) : undefined
  if (audioChunks.length === 0) return { state, carry }
  const adtsBytes = concatBytes(audioChunks)
  return processAdtsPart(adtsBytes, partIndex, state, maxBytes, carry, 'ts')
}

function finishTsStream(
  ts: TsDemuxState,
  state: TrackState | undefined,
  maxBytes: number,
  carry: SoundCloudAudioBytes | undefined,
  partIndex: number,
): { state: TrackState | undefined; carry: SoundCloudAudioBytes | undefined } {
  if (!ts.patSeen || !ts.pmtSeen) {
    fail('invalid_container', 'MPEG-TS stream has no PAT/PMT', { partIndex })
  }
  if (ts.audioPid === null) {
    fail('unsupported_codec', 'MPEG-TS stream has no ADTS AAC stream (stream_type 0x0F)', { partIndex })
  }
  if (ts.carry && ts.carry.byteLength > 0) {
    fail('truncated', `MPEG-TS stream ends with ${ts.carry.byteLength} incomplete bytes`, { partIndex })
  }
  const audioChunks: Uint8Array[] = []
  if (ts.pes) finishTsPes(ts, partIndex, audioChunks)
  if (audioChunks.length === 0) return { state, carry }
  const adtsBytes = concatBytes(audioChunks)
  return processAdtsPart(adtsBytes, partIndex, state, maxBytes, carry, 'ts')
}

// ---------------------------------------------------------------------------
// MP4 muxing

export interface M4ATrack {
  /** AAC sample rate (Hz); also the mp4a samplerate field and default timescale. */
  sampleRate: number
  channels: number
  /** AudioSpecificConfig bytes (from esds DecoderSpecificInfo or built from ADTS). */
  asc: SoundCloudAudioBytes
  /** Media timescale for stts/ durations; defaults to sampleRate. */
  timescale?: number
}

export interface M4AChunk {
  durations: number[]
  sizes: number[]
}

function normalizeTrack(track: M4ATrack): {
  sampleRate: number
  channels: number
  asc: SoundCloudAudioBytes
  timescale: number
} {
  if (!Number.isInteger(track.sampleRate) || track.sampleRate <= 0 || track.sampleRate > 0x7fffffff) {
    fail('invalid_argument', 'track.sampleRate must be a positive integer')
  }
  if (!Number.isInteger(track.channels) || track.channels < 1 || track.channels > 8) {
    fail('invalid_argument', 'track.channels must be an integer in 1..8')
  }
  if (track.asc.byteLength < 2) fail('invalid_argument', 'track.asc must contain AudioSpecificConfig bytes')
  const timescale = track.timescale ?? track.sampleRate
  if (!Number.isInteger(timescale) || timescale <= 0) {
    fail('invalid_argument', 'track.timescale must be a positive integer')
  }
  return { sampleRate: track.sampleRate, channels: track.channels, asc: track.asc, timescale }
}

/**
 * Build the moov box for an AAC audio track. Exported for table tests:
 * chunkOffsets are the absolute file offsets of each chunk's first sample
 * byte; offsets above 4 GiB switch stco to co64 automatically and consecutive
 * chunks with the same sample count collapse into one stsc entry.
 */
export function buildM4AMoov(track: M4ATrack, chunks: M4AChunk[], chunkOffsets: number[]): Uint8Array<ArrayBuffer> {
  const info = normalizeTrack(track)
  if (chunks.length === 0) fail('invalid_argument', 'at least one chunk is required')
  if (chunkOffsets.length !== chunks.length) fail('invalid_argument', 'chunkOffsets length must match chunks')

  let sampleCount = 0
  let totalDuration = 0
  const sttsRuns: { count: number; delta: number }[] = []
  const stscEntries: { firstChunk: number; samplesPerChunk: number }[] = []
  const sizes: number[] = []
  let previousChunkCount = -1

  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c]
    if (!chunk) fail('invalid_argument', 'missing chunk')
    if (chunk.durations.length === 0) fail('invalid_argument', 'empty chunk')
    if (chunk.durations.length !== chunk.sizes.length) {
      fail('invalid_argument', 'chunk durations and sizes lengths differ')
    }
    if (chunk.durations.length !== previousChunkCount) {
      stscEntries.push({ firstChunk: c + 1, samplesPerChunk: chunk.durations.length })
      previousChunkCount = chunk.durations.length
    }
    for (let i = 0; i < chunk.durations.length; i++) {
      const duration = chunk.durations[i]
      const size = chunk.sizes[i]
      if (duration === undefined || size === undefined) fail('invalid_argument', 'missing sample table value')
      if (!Number.isInteger(duration) || duration <= 0 || duration > 0xffffffff) {
        fail('invalid_argument', 'sample duration must be a positive 32-bit integer')
      }
      if (!Number.isInteger(size) || size <= 0 || size > 0xffffffff) {
        fail('invalid_argument', 'sample size must be a positive 32-bit integer')
      }
      totalDuration += duration
      if (!Number.isSafeInteger(totalDuration) || totalDuration > 0xffffffff) {
        fail('invalid_argument', 'track duration exceeds 32-bit MP4 range')
      }
      const lastRun = sttsRuns[sttsRuns.length - 1]
      if (lastRun && lastRun.delta === duration) lastRun.count++
      else sttsRuns.push({ count: 1, delta: duration })
      sizes.push(size)
      sampleCount++
    }
  }
  if (sampleCount === 0) fail('invalid_argument', 'no samples to mux')

  let use64BitOffsets = false
  for (let i = 0; i < chunkOffsets.length; i++) {
    const offset = chunkOffsets[i]
    if (offset === undefined || !Number.isInteger(offset) || offset < 0 || !Number.isSafeInteger(offset)) {
      fail('invalid_argument', 'chunk offset must be a non-negative safe integer')
    }
    if (offset > 0xffffffff) use64BitOffsets = true
  }

  const duration = totalDuration

  const mvhdBody = new Uint8Array(100)
  const mvhdView = new DataView(mvhdBody.buffer)
  mvhdView.setUint32(12, info.timescale)
  mvhdView.setUint32(16, duration)
  mvhdView.setUint32(20, 0x00010000) // rate 1.0
  mvhdView.setUint16(24, 0x0100) // volume 1.0
  // identity matrix at 36..72
  const matrix = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]
  for (let i = 0; i < matrix.length; i++) mvhdView.setUint32(36 + i * 4, matrix[i] ?? 0)
  mvhdView.setUint32(96, 2) // next_track_id
  const mvhd = box('mvhd', mvhdBody)

  const tkhdBody = new Uint8Array(84)
  const tkhdView = new DataView(tkhdBody.buffer)
  tkhdView.setUint32(0, 0x00000003) // version 0 flags: enabled + in movie
  tkhdView.setUint32(12, 1) // track_ID
  tkhdView.setUint32(20, duration)
  tkhdView.setUint16(36, 0x0100) // volume 1.0 (audio)
  for (let i = 0; i < matrix.length; i++) tkhdView.setUint32(40 + i * 4, matrix[i] ?? 0)
  const tkhd = box('tkhd', tkhdBody)

  const mdhdBody = new Uint8Array(24)
  const mdhdView = new DataView(mdhdBody.buffer)
  mdhdView.setUint32(12, info.timescale)
  mdhdView.setUint32(16, duration)
  mdhdView.setUint16(20, 0x55c4) // language: und
  const mdhd = box('mdhd', mdhdBody)

  const hdlr = fullBox(
    'hdlr',
    0,
    0,
    u32(0),
    Uint8Array.from([0x73, 0x6f, 0x75, 0x6e]),
    zeros(12),
    new TextEncoder().encode('SoundHandler\0'),
  )
  const smhd = fullBox('smhd', 0, 0, zeros(4))
  const dref = fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))
  const dinf = box('dinf', dref)

  const samplerateFixed = info.sampleRate <= 0xffff ? info.sampleRate * 65536 : 0
  const mp4aBody = new Uint8Array(28)
  const mp4aView = new DataView(mp4aBody.buffer)
  mp4aView.setUint16(6, 1) // data_reference_index
  mp4aView.setUint16(16, info.channels)
  mp4aView.setUint16(18, 16) // sampleSize
  mp4aView.setUint32(24, samplerateFixed)
  const mp4a = box('mp4a', mp4aBody, buildEsds(info.asc))
  const stsd = fullBox('stsd', 0, 0, u32(1), mp4a)

  const sttsParts: Uint8Array[] = [u32(sttsRuns.length)]
  for (const run of sttsRuns) sttsParts.push(u32(run.count), u32(run.delta))
  const stts = fullBox('stts', 0, 0, ...sttsParts)

  const stscParts: Uint8Array[] = [u32(stscEntries.length)]
  for (const entry of stscEntries) stscParts.push(u32(entry.firstChunk), u32(entry.samplesPerChunk), u32(1))
  const stsc = fullBox('stsc', 0, 0, ...stscParts)

  const stsz = new Uint8Array(20 + sizes.length * 4)
  const stszView = new DataView(stsz.buffer)
  stszView.setUint32(0, stsz.byteLength)
  for (let i = 0; i < 4; i++) stsz[4 + i] = 'stsz'.charCodeAt(i)
  // version/flags 0 at 8, sample_size 0 at 12, sample_count at 16
  stszView.setUint32(16, sampleCount)
  for (let i = 0; i < sizes.length; i++) stszView.setUint32(20 + i * 4, sizes[i] ?? 0)

  const offsetEntrySize = use64BitOffsets ? 8 : 4
  const offsetEntries = new Uint8Array(chunkOffsets.length * offsetEntrySize)
  const offsetView = new DataView(offsetEntries.buffer)
  for (let i = 0; i < chunkOffsets.length; i++) {
    const offset = chunkOffsets[i] ?? 0
    if (use64BitOffsets) offsetView.setBigUint64(i * 8, BigInt(offset))
    else offsetView.setUint32(i * 4, offset)
  }
  const offsetBox = fullBox(use64BitOffsets ? 'co64' : 'stco', 0, 0, u32(chunkOffsets.length), offsetEntries)

  const stbl = box('stbl', stsd, stts, stsc, stsz, offsetBox)
  const minf = box('minf', smhd, dinf, stbl)
  const mdia = box('mdia', mdhd, hdlr, minf)
  const trak = box('trak', tkhd, mdia)
  return box('moov', mvhd, trak)
}

// ---------------------------------------------------------------------------
// Public assembly entry point

function buildFtyp(): Uint8Array<ArrayBuffer> {
  const brands = ['isom', 'iso2', 'mp41']
  const bodyParts: Uint8Array[] = [Uint8Array.from([0x4d, 0x34, 0x41, 0x20]), u32(0)]
  for (const brand of brands) bodyParts.push(Uint8Array.from(brand, (c) => c.charCodeAt(0)))
  return box('ftyp', ...bodyParts)
}

function buildMdatHeader(payloadBytes: number): { header: Uint8Array<ArrayBuffer>; headerSize: number } {
  if (payloadBytes > 0xffffffff - 8) {
    const header = new Uint8Array(16)
    const view = new DataView(header.buffer)
    view.setUint32(0, 1)
    for (let i = 0; i < 4; i++) header[4 + i] = 'mdat'.charCodeAt(i)
    view.setBigUint64(8, BigInt(payloadBytes + 16))
    return { header, headerSize: 16 }
  }
  const header = new Uint8Array(8)
  const view = new DataView(header.buffer)
  view.setUint32(0, payloadBytes + 8)
  for (let i = 0; i < 4; i++) header[4 + i] = 'mdat'.charCodeAt(i)
  return { header, headerSize: 8 }
}

function durationToleranceMs(expected: number): number {
  return Math.max(1000, expected / 50)
}

function normalizePart(item: SoundCloudAudioPartInput): { bytes: SoundCloudAudioBytes; index: number | null } {
  if (item instanceof Uint8Array) return { bytes: item, index: null }
  if (!Number.isInteger(item.index) || item.index < 0) {
    fail('invalid_part_index', 'part index must be a non-negative integer')
  }
  return { bytes: item.bytes, index: item.index }
}

function finalize(state: TrackState, options: AssembleSoundCloudM4AOptions, partCount: number): AssembledSoundCloudM4A {
  if (state.sampleCount === 0) fail('no_samples', 'no AAC samples were found')
  if (state.payloadBytes > 0) {
    let piecesTotal = 0
    for (const chunk of state.chunks) {
      for (const piece of chunk.pieces) piecesTotal += piece.byteLength
    }
    if (piecesTotal !== state.payloadBytes) {
      fail('invalid_container', 'internal sample payload size mismatch')
    }
  }
  const durationMs = (state.expectedTicks * 1000) / state.timescale
  const expected = options.expectedDurationMs
  if (expected !== undefined && expected > 0) {
    const tolerance = durationToleranceMs(expected)
    if (Math.abs(durationMs - expected) > tolerance) {
      fail(
        'duration_mismatch',
        `assembled duration ${durationMs.toFixed(1)} ms differs from expected ${expected} ms by more than ${tolerance.toFixed(0)} ms`,
      )
    }
  }
  const maxBytes = options.maxBytes ?? SOUNDCLOUD_AUDIO_MAX_BYTES
  if (state.payloadBytes > maxBytes) fail('size_limit', `assembled audio exceeds ${maxBytes} bytes`)

  const ftyp = buildFtyp()
  const mdat = buildMdatHeader(state.payloadBytes)
  const tableChunks: M4AChunk[] = state.chunks.map((chunk) => ({
    durations: chunk.durations,
    sizes: chunk.sizes,
  }))
  const chunkLengths = state.chunks.map((chunk) => chunk.payloadBytes)
  const track: M4ATrack = {
    sampleRate: state.sampleRate,
    channels: state.channels,
    asc: state.asc,
    timescale: state.timescale,
  }
  let moov = buildM4AMoov(
    track,
    tableChunks,
    state.chunks.map(() => 0),
  )
  for (let attempt = 0; attempt < 3; attempt++) {
    const dataStart = ftyp.byteLength + moov.byteLength + mdat.headerSize
    let cursor = dataStart
    const offsets = chunkLengths.map((length) => {
      const offset = cursor
      cursor += length
      return offset
    })
    const next = buildM4AMoov(track, tableChunks, offsets)
    if (next.byteLength === moov.byteLength) {
      moov = next
      break
    }
    moov = next
  }
  const blob = new Blob([ftyp, moov, mdat.header, ...state.chunks.flatMap((chunk) => chunk.pieces)], {
    type: SOUNDCLOUD_AUDIO_MIME,
  })
  if (blob.size > maxBytes) {
    fail('size_limit', `assembled M4A is ${blob.size} bytes, above the ${maxBytes} byte limit`)
  }
  return {
    blob,
    mimeType: SOUNDCLOUD_AUDIO_MIME,
    byteLength: blob.size,
    durationMs,
    sampleRate: state.sampleRate,
    channels: state.channels,
    sampleCount: state.sampleCount,
    container: state.kind,
    partCount,
  }
}

/**
 * Assemble SoundCloud track parts (in index order) into a playable M4A.
 *
 * Parts may be an async iterable (for example fetchPart() driven by the
 * parts of a prepared session) or a plain array. With hasInit true, part 0 is
 * the fMP4 init segment; with hasInit false the stream is ADTS AAC or
 * MPEG-TS; omitting hasInit sniffs the first part. The result is returned only
 * after all parts passed validation (container, codec, timestamps, duration,
 * size).
 */
export async function assembleSoundCloudM4A(
  parts: AsyncIterable<SoundCloudAudioPartInput> | Iterable<SoundCloudAudioPartInput>,
  options: AssembleSoundCloudM4AOptions = {},
): Promise<AssembledSoundCloudM4A> {
  const maxBytes = options.maxBytes ?? SOUNDCLOUD_AUDIO_MAX_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    fail('invalid_argument', 'maxBytes must be a positive integer')
  }
  const expectedDuration = options.expectedDurationMs
  if (
    expectedDuration !== undefined &&
    (typeof expectedDuration !== 'number' || !Number.isFinite(expectedDuration) || expectedDuration < 0)
  ) {
    fail('invalid_argument', 'expectedDurationMs must be a non-negative finite number')
  }
  if (options.hasInit !== undefined && typeof options.hasInit !== 'boolean') {
    fail('invalid_argument', 'hasInit must be a boolean')
  }
  const signal = options.signal

  let state: TrackState | undefined
  let config: Fmp4Config | undefined
  let hasInitParts: boolean | undefined = options.hasInit
  let carry: SoundCloudAudioBytes | undefined
  let ts: TsDemuxState | undefined
  let lastIndex = -1
  let sawIndexed = false
  let sawUnindexed = false
  let partCount = 0
  let inputBytes = 0

  signal?.throwIfAborted()
  for await (const item of parts) {
    signal?.throwIfAborted()
    const normalized = normalizePart(item)
    const partIndex = partCount
    if (normalized.index !== null) {
      if (sawUnindexed) fail('invalid_part_index', 'mixed indexed and unindexed parts', { partIndex })
      sawIndexed = true
      if (normalized.index !== lastIndex + 1) {
        fail('invalid_part_index', `expected part index ${lastIndex + 1}, received ${normalized.index}`, { partIndex })
      }
      lastIndex = normalized.index
    } else {
      if (sawIndexed) fail('invalid_part_index', 'mixed indexed and unindexed parts', { partIndex })
      sawUnindexed = true
    }
    const bytes = normalized.bytes
    inputBytes += bytes.byteLength
    if (inputBytes > maxBytes) {
      fail('size_limit', `received more than ${maxBytes} part bytes`, { partIndex })
    }
    if (bytes.byteLength === 0) fail('truncated', 'received an empty part', { partIndex })

    if (partCount === 0) {
      const kind = sniffFirstPart(bytes, partIndex)
      if (hasInitParts === undefined) {
        hasInitParts = kind === 'fmp4-init'
      } else if (hasInitParts) {
        if (kind === 'fmp4-media') fail('missing_init', 'fMP4 media part received without init segment', { partIndex })
        if (kind !== 'fmp4-init') {
          fail('invalid_container', 'hasInit is true but part 0 is not an fMP4 init segment', { partIndex })
        }
      } else if (kind === 'fmp4-init') {
        fail('invalid_container', 'hasInit is false but part 0 is an fMP4 init segment', { partIndex })
      }
      if (kind === 'ts') ts = createTsDemuxState()
    }

    if (hasInitParts === true) {
      if (partCount === 0) {
        config = parseFmp4Init(bytes, partIndex)
        state = {
          kind: 'fmp4',
          sampleRate: config.sampleRate,
          channels: config.channels,
          asc: config.asc,
          timescale: config.timescale,
          frameLength: 1024,
          expectedTicks: 0,
          chunks: [],
          sampleCount: 0,
          payloadBytes: 0,
        }
      } else {
        if (!config || !state) fail('missing_init', 'fMP4 init segment is missing', { partIndex })
        if (bytes.byteLength >= 8 && (fourcc(bytes, 4) === 'ftyp' || fourcc(bytes, 4) === 'moov')) {
          fail('invalid_container', 'unexpected init segment after media parts', { partIndex })
        }
        processFmp4Media(bytes, partIndex, config, state, maxBytes)
      }
    } else {
      if (bytes.byteLength >= 8 && (fourcc(bytes, 4) === 'ftyp' || fourcc(bytes, 4) === 'moov')) {
        fail('invalid_container', 'fMP4 init segment received where media parts were expected', { partIndex })
      }
      if (bytes.byteLength >= 8 && ['styp', 'sidx', 'moof', 'mdat'].includes(fourcc(bytes, 4))) {
        fail('missing_init', 'fMP4 media part received without init segment', { partIndex })
      }
      if (ts) {
        const result = processTsPart(bytes, partIndex, ts, state?.kind === 'ts' ? state : undefined, maxBytes, carry)
        state = result.state
        carry = result.carry
      } else {
        if (isMpegTs(bytes)) {
          fail('parameter_mismatch', 'MPEG-TS part received after ADTS parts', { partIndex })
        }
        const result = processAdtsPart(bytes, partIndex, state?.kind === 'adts' ? state : undefined, maxBytes, carry)
        state = result.state
        carry = result.carry
      }
    }
    partCount++
    signal?.throwIfAborted()
  }
  if (partCount === 0) fail('empty_input', 'no parts were provided')
  if (ts) {
    const finished = finishTsStream(ts, state?.kind === 'ts' ? state : undefined, maxBytes, carry, partCount - 1)
    state = finished.state
    carry = finished.carry
  }
  if (!state) {
    if (hasInitParts === true) fail('no_samples', 'init segment contains no audio samples')
    if (carry && carry.byteLength > 0) finishAdtsCarry(carry, partCount - 1)
    fail('no_samples', 'no AAC samples were found')
  }
  if (state.kind === 'adts' || state.kind === 'ts') finishAdtsCarry(carry, partCount - 1)
  signal?.throwIfAborted()
  return finalize(state, { ...options, maxBytes }, partCount)
}
