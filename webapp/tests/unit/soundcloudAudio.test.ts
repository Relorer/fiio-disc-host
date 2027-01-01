/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAudioTags } from '../../src/cardmode/tags'
import { tagDownload } from '../../src/lib/downloadTags'
import {
  SOUNDCLOUD_AUDIO_MAX_BYTES,
  SoundCloudAudioError,
  assembleSoundCloudM4A,
  buildM4AMoov,
  type AssembledSoundCloudM4A,
  type SoundCloudAudioBytes,
  type SoundCloudAudioPartInput,
} from '../../src/lib/soundcloudAudio'

interface Manifest {
  codec: string
  profile: string
  sampleRate: number
  channels: number
  nominalDurationMs: number
  files: {
    m4a: { path: string }
    hls: {
      init: string
      joinedDurationMs: number
      segmentSumMs: number
      segments: { path: string; durationMs: number }[]
    }
  }
}

const FIXTURES = new URL('../fixtures/soundcloud/', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('manifest.json', FIXTURES), 'utf8')) as Manifest

function fixtureBytes(path: string): SoundCloudAudioBytes {
  return Uint8Array.from(readFileSync(new URL(path, FIXTURES)))
}

function hlsParts(): SoundCloudAudioBytes[] {
  return [
    fixtureBytes(manifest.files.hls.init),
    ...manifest.files.hls.segments.map((segment) => fixtureBytes(segment.path)),
  ]
}

function indexed(parts: SoundCloudAudioBytes[]): SoundCloudAudioPartInput[] {
  return parts.map((bytes, index) => ({ index, bytes }))
}

async function assemble(parts: SoundCloudAudioBytes[], options = {}): Promise<AssembledSoundCloudM4A> {
  return assembleSoundCloudM4A(indexed(parts), options)
}

async function errorOf(promise: Promise<unknown>): Promise<SoundCloudAudioError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof SoundCloudAudioError) return error
    throw error
  }
  throw new Error('expected the promise to reject')
}

async function bytesOf(blob: Blob): Promise<SoundCloudAudioBytes> {
  return new Uint8Array(await blob.arrayBuffer())
}

// --- minimal independent MP4 reader for assertions -------------------------

interface TestBox {
  type: string
  start: number
  headerSize: number
  bodyStart: number
  end: number
}

function ascii(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + 4))
}

function boxes(bytes: Uint8Array, start = 0, end = bytes.byteLength): TestBox[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: TestBox[] = []
  let pos = start
  while (pos + 8 <= end) {
    const raw = view.getUint32(pos)
    const type = ascii(bytes, pos + 4)
    const headerSize = raw === 1 ? 16 : 8
    const size = raw === 1 ? Number(view.getBigUint64(pos + 8)) : raw === 0 ? end - pos : raw
    expect(size).toBeGreaterThanOrEqual(headerSize)
    out.push({ type, start: pos, headerSize, bodyStart: pos + headerSize, end: pos + size })
    pos += size
  }
  expect(pos).toBe(end)
  return out
}

function child(bytes: Uint8Array, parent: TestBox, type: string): TestBox {
  const found = boxes(bytes, parent.bodyStart, parent.end).find((item) => item.type === type)
  if (!found) throw new Error(`missing ${type} inside ${parent.type}`)
  return found
}

function pngHeader(): Uint8Array<ArrayBuffer> {
  // Valid 1x1 transparent PNG.
  return Uint8Array.from(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    ),
  )
}

function concat(parts: Uint8Array[]): SoundCloudAudioBytes {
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

function extractMdatPayload(file: Uint8Array): SoundCloudAudioBytes {
  const top = boxes(file)
  const mdat = top.find((item) => item.type === 'mdat')
  if (!mdat) throw new Error('missing mdat')
  return file.slice(mdat.bodyStart, mdat.end)
}

/** Independent extraction of the raw AAC access units from the fixture fMP4 segments. */
function fixtureAacSamples(): SoundCloudAudioBytes[] {
  const samples: SoundCloudAudioBytes[] = []
  for (const segment of manifest.files.hls.segments) {
    const bytes = fixtureBytes(segment.path)
    const view = new DataView(bytes.buffer)
    const top = boxes(bytes)
    const moof = top.find((item) => item.type === 'moof')
    if (!moof) throw new Error('fixture segment has no moof')
    const traf = child(bytes, moof, 'traf')
    const trafChildren = boxes(bytes, traf.bodyStart, traf.end)
    const tfhd = trafChildren.find((item) => item.type === 'tfhd')
    const trun = trafChildren.find((item) => item.type === 'trun')
    if (!tfhd || !trun) throw new Error('fixture traf has no tfhd/trun')
    const tfhdFlags = view.getUint32(tfhd.bodyStart) & 0xffffff
    let cursor = tfhd.bodyStart + 8
    if ((tfhdFlags & 0x000001) !== 0) cursor += 8
    if ((tfhdFlags & 0x000002) !== 0) cursor += 4
    const defaultDuration = (tfhdFlags & 0x000008) !== 0 ? view.getUint32(cursor) : 0
    if ((tfhdFlags & 0x000008) !== 0) cursor += 4
    const defaultSize = (tfhdFlags & 0x000010) !== 0 ? view.getUint32(cursor) : 0
    const trunFlags = view.getUint32(trun.bodyStart) & 0xffffff
    const count = view.getUint32(trun.bodyStart + 4)
    let at = trun.bodyStart + 8
    const dataOffset = view.getInt32(at)
    at += 4
    if ((trunFlags & 0x000004) !== 0) at += 4
    const hasDuration = (trunFlags & 0x000100) !== 0
    const hasSize = (trunFlags & 0x000200) !== 0
    const hasFlags = (trunFlags & 0x000400) !== 0
    const hasCts = (trunFlags & 0x000800) !== 0
    let data = moof.start + dataOffset
    for (let i = 0; i < count; i++) {
      let duration = defaultDuration
      let size = defaultSize
      if (hasDuration) {
        duration = view.getUint32(at)
        at += 4
      }
      if (hasSize) {
        size = view.getUint32(at)
        at += 4
      }
      if (hasFlags) at += 4
      if (hasCts) at += 4
      expect(duration).toBeGreaterThan(0)
      samples.push(bytes.slice(data, data + size))
      data += size
    }
  }
  return samples
}

// --- synthetic ADTS helpers ------------------------------------------------

interface AdtsHeaderOptions {
  profile?: number
  sampleIndex?: number
  channelConfig?: number
  crc?: boolean
}

function adtsFrame(payload: SoundCloudAudioBytes, options: AdtsHeaderOptions = {}): SoundCloudAudioBytes {
  const profile = options.profile ?? 1 // AAC-LC: objectType 2 -> profile 1
  const sampleIndex = options.sampleIndex ?? 4 // 44100 Hz
  const channelConfig = options.channelConfig ?? 2
  const crc = options.crc === true
  const headerSize = crc ? 9 : 7
  const frameLength = headerSize + payload.byteLength
  const out = new Uint8Array(frameLength)
  out[0] = 0xff
  out[1] = 0xf0 | (crc ? 0 : 1) // MPEG-4, layer 0
  out[2] = (profile << 6) | (sampleIndex << 2) | ((channelConfig >> 2) & 1)
  out[3] = ((channelConfig & 3) << 6) | ((frameLength >> 11) & 3)
  out[4] = (frameLength >> 3) & 0xff
  out[5] = ((frameLength & 7) << 5) | 0x1f
  out[6] = 0xfc
  out.set(payload, headerSize)
  return out
}

function id3v2Tag(body: SoundCloudAudioBytes): SoundCloudAudioBytes {
  const size = body.byteLength
  const out = new Uint8Array(10 + size)
  out.set([0x49, 0x44, 0x33, 4, 0, 0], 0)
  out[6] = (size >> 21) & 0x7f
  out[7] = (size >> 14) & 0x7f
  out[8] = (size >> 7) & 0x7f
  out[9] = size & 0x7f
  out.set(body, 10)
  return out
}

function id3v1Tag(): SoundCloudAudioBytes {
  const out = new Uint8Array(128)
  out.set([0x54, 0x41, 0x47], 0)
  out.set(new TextEncoder().encode('Synthetic title'), 33)
  return out
}

function adtsStreamWithTags(samples: SoundCloudAudioBytes[]): SoundCloudAudioBytes {
  const frames = samples.map((sample, index) => adtsFrame(sample, { crc: index % 50 === 0 }))
  return concat([id3v2Tag(Uint8Array.from({ length: 40 }, (_, i) => i)), ...frames, id3v1Tag()])
}

// --- synthetic MPEG-TS helpers ---------------------------------------------

function tsPacket(pid: number, payload: Uint8Array, pusi: boolean, cc: number): SoundCloudAudioBytes {
  const packet = new Uint8Array(188)
  packet[0] = 0x47
  packet[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f)
  packet[2] = pid & 0xff
  if (payload.byteLength === 184) {
    packet[3] = 0x10 | (cc & 0x0f)
    packet.set(payload, 4)
  } else {
    packet[3] = 0x30 | (cc & 0x0f)
    const adaptationLength = 183 - payload.byteLength
    packet[4] = adaptationLength
    if (adaptationLength > 0) {
      packet[5] = 0x00
      packet.fill(0xff, 6, 5 + adaptationLength)
    }
    packet.set(payload, 188 - payload.byteLength)
  }
  return packet
}

function encodePts(pts: number): SoundCloudAudioBytes {
  return Uint8Array.from([
    0x21 | (((pts / 2 ** 30) & 0x07) << 1),
    (pts >>> 22) & 0xff,
    (((pts >>> 15) & 0x7f) << 1) | 1,
    (pts >>> 7) & 0xff,
    ((pts & 0x7f) << 1) | 1,
  ])
}

interface TsStreamOptions {
  framesPerPes?: number
  includeAac?: boolean
  backwardsPts?: boolean
}

function mpegTsStream(samples: SoundCloudAudioBytes[], options: TsStreamOptions = {}): SoundCloudAudioBytes {
  const pmtPid = 0x1000
  const audioPid = 0x101
  const framesPerPes = options.framesPerPes ?? 5
  const includeAac = options.includeAac !== false
  const streamType = includeAac ? 0x0f : 0x1b
  const packets: SoundCloudAudioBytes[] = []
  const counters = new Map<number, number>()
  const nextCc = (pid: number): number => {
    const value = counters.get(pid) ?? 0
    counters.set(pid, (value + 1) & 0x0f)
    return value
  }
  const sectionPacket = (pid: number, section: Uint8Array): SoundCloudAudioBytes => {
    const payload = new Uint8Array(1 + section.byteLength)
    payload[0] = 0 // pointer_field
    payload.set(section, 1)
    return tsPacket(pid, payload, true, nextCc(pid))
  }

  const pat = Uint8Array.from([
    0x00,
    0xb0,
    0x0d,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0x00,
    0x01,
    0xe0 | ((pmtPid >> 8) & 0x1f),
    pmtPid & 0xff,
    0x00,
    0x00,
    0x00,
    0x00,
  ])
  packets.push(sectionPacket(0, pat))

  const pmt = Uint8Array.from([
    0x02,
    0xb0,
    0x12,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0xe0 | ((audioPid >> 8) & 0x1f),
    audioPid & 0xff,
    0xf0,
    0x00,
    streamType,
    0xe0 | ((audioPid >> 8) & 0x1f),
    audioPid & 0xff,
    0xf0,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ])
  packets.push(sectionPacket(pmtPid, pmt))

  if (includeAac) {
    const frames = samples.map((sample) => adtsFrame(sample))
    const ticksPerFrame = Math.round((1024 * 90000) / 44100)
    let group = 0
    for (let index = 0; index < frames.length; index += framesPerPes) {
      const payload = concat(frames.slice(index, index + framesPerPes))
      const basePts = 10_000_000
      const pts = options.backwardsPts ? basePts - group * 500_000 : basePts + group * framesPerPes * ticksPerFrame
      const pesLength = 3 + 5 + payload.byteLength
      const pes = concat([
        Uint8Array.from([0x00, 0x00, 0x01, 0xc0, (pesLength >> 8) & 0xff, pesLength & 0xff, 0x80, 0x80, 5]),
        encodePts(pts),
        payload,
      ])
      let offset = 0
      while (offset < pes.byteLength) {
        const chunk = pes.subarray(offset, offset + 184)
        packets.push(tsPacket(audioPid, chunk, offset === 0, nextCc(audioPid)))
        offset += 184
      }
      group++
    }
  }
  return concat(packets)
}

describe('assembleSoundCloudM4A fMP4', () => {
  it('assembles the HLS fixture into a complete audio/mp4 M4A', async () => {
    const parts = hlsParts()
    const result = await assemble(parts, {
      hasInit: true,
      expectedDurationMs: manifest.nominalDurationMs,
    })
    expect(result.mimeType).toBe('audio/mp4')
    expect(result.blob.type).toBe('audio/mp4')
    expect(result.container).toBe('fmp4')
    expect(result.partCount).toBe(4)
    expect(result.sampleCount).toBe(260)
    expect(result.sampleRate).toBe(manifest.sampleRate)
    expect(result.channels).toBe(manifest.channels)
    expect(result.durationMs).toBeCloseTo(manifest.files.hls.joinedDurationMs, 2)
    expect(result.byteLength).toBeLessThan(SOUNDCLOUD_AUDIO_MAX_BYTES)

    const out = await bytesOf(result.blob)
    expect(out.byteLength).toBe(result.byteLength)
    const top = boxes(out)
    expect(top.map((item) => item.type)).toEqual(['ftyp', 'moov', 'mdat'])
    expect(top[2]?.end).toBe(out.byteLength)

    const moov = top[1]
    if (!moov) throw new Error('missing moov')
    expect(child(out, moov, 'mvhd').end - child(out, moov, 'mvhd').bodyStart).toBe(100)
    const trak = child(out, moov, 'trak')
    expect(child(out, trak, 'tkhd').end - child(out, trak, 'tkhd').bodyStart).toBe(84)
    const mdia = child(out, trak, 'mdia')
    expect(child(out, mdia, 'mdhd').end - child(out, mdia, 'mdhd').bodyStart).toBe(24)
    const minf = child(out, mdia, 'minf')
    const stbl = child(out, minf, 'stbl')
    const stsd = child(out, stbl, 'stsd')
    const mp4a = boxes(out, stsd.bodyStart + 8, stsd.end)[0]
    expect(mp4a?.type).toBe('mp4a')
    if (!mp4a) throw new Error('missing mp4a')
    const esds = boxes(out, mp4a.bodyStart + 28, mp4a.end).find((item) => item.type === 'esds')
    expect(esds).toBeDefined()

    const view = new DataView(out.buffer)
    const stts = child(out, stbl, 'stts')
    expect(view.getUint32(stts.bodyStart + 4)).toBe(2)
    expect(view.getUint32(stts.bodyStart + 8)).toBe(259)
    expect(view.getUint32(stts.bodyStart + 12)).toBe(1024)
    expect(view.getUint32(stts.bodyStart + 16)).toBe(1)
    expect(view.getUint32(stts.bodyStart + 20)).toBe(408)

    const stsz = child(out, stbl, 'stsz')
    expect(view.getUint32(stsz.bodyStart + 8)).toBe(260)
    expect(stsz.bodyStart + 12 + 260 * 4).toBe(stsz.end)

    const stsc = child(out, stbl, 'stsc')
    expect(view.getUint32(stsc.bodyStart + 4)).toBe(3) // 91, 90, 79 samples per chunk
    expect(view.getUint32(stsc.bodyStart + 8)).toBe(1)
    expect(view.getUint32(stsc.bodyStart + 12)).toBe(91)
    expect(view.getUint32(stsc.bodyStart + 16)).toBe(1)
    expect(view.getUint32(stsc.bodyStart + 20)).toBe(2)
    expect(view.getUint32(stsc.bodyStart + 24)).toBe(90)
    expect(view.getUint32(stsc.bodyStart + 28)).toBe(1)
    expect(view.getUint32(stsc.bodyStart + 32)).toBe(3)
    expect(view.getUint32(stsc.bodyStart + 36)).toBe(79)
    expect(view.getUint32(stsc.bodyStart + 40)).toBe(1)

    const stco = child(out, stbl, 'stco')
    expect(view.getUint32(stco.bodyStart + 4)).toBe(3)
    const firstOffset = view.getUint32(stco.bodyStart + 8)
    expect(firstOffset).toBe(top[2]?.bodyStart)
    const secondOffset = view.getUint32(stco.bodyStart + 12)
    let firstChunkBytes = 0
    for (let i = 0; i < 91; i++) firstChunkBytes += view.getUint32(stsz.bodyStart + 12 + i * 4)
    expect(secondOffset).toBe(firstOffset + firstChunkBytes)

    const expectedPayload = concat(
      manifest.files.hls.segments.map((segment) => {
        const segBytes = fixtureBytes(segment.path)
        const mdat = boxes(segBytes).find((item) => item.type === 'mdat')
        if (!mdat) throw new Error('missing segment mdat')
        return segBytes.slice(mdat.bodyStart, mdat.end)
      }),
    )
    expect(extractMdatPayload(out)).toEqual(expectedPayload)
  })

  it('accepts a plain array and auto-detects the fMP4 init part', async () => {
    const result = await assembleSoundCloudM4A(hlsParts(), { expectedDurationMs: 6000 })
    expect(result.container).toBe('fmp4')
    expect(result.sampleCount).toBe(260)
  })

  it('rejects an fMP4 media part without init', async () => {
    const parts = hlsParts().slice(1)
    expect((await errorOf(assemble(parts, { hasInit: false }))).code).toBe('missing_init')
    expect((await errorOf(assembleSoundCloudM4A(parts))).code).toBe('missing_init')
    expect((await errorOf(assemble(hlsParts().slice(0, 1), { hasInit: true }))).code).toBe('no_samples')
  })

  it('rejects truncated fragments, track mismatch, discontinuity and bad codecs', async () => {
    const parts = hlsParts()
    const truncated = parts.map((part) => part.slice())
    truncated[2] = truncated[2]?.slice(0, -10) ?? new Uint8Array()
    expect((await errorOf(assemble(truncated, { hasInit: true }))).code).toBe('truncated')

    const badTrack = parts.map((part) => part.slice())
    const seg = badTrack[1]
    if (seg) {
      const view = new DataView(seg.buffer)
      const moof = boxes(seg).find((item) => item.type === 'moof')
      if (!moof) throw new Error('missing moof')
      const traf = child(seg, moof, 'traf')
      const tfhd = boxes(seg, traf.bodyStart, traf.end).find((item) => item.type === 'tfhd')
      if (!tfhd) throw new Error('missing tfhd')
      view.setUint32(tfhd.bodyStart + 4, 2) // wrong track_ID
    }
    expect((await errorOf(assemble(badTrack, { hasInit: true }))).code).toBe('parameter_mismatch')

    const gap = parts.map((part) => part.slice())
    const second = gap[2]
    if (second) {
      const view = new DataView(second.buffer)
      const moof = boxes(second).find((item) => item.type === 'moof')
      if (!moof) throw new Error('missing moof')
      const traf = child(second, moof, 'traf')
      const tfdt = boxes(second, traf.bodyStart, traf.end).find((item) => item.type === 'tfdt')
      if (!tfdt) throw new Error('missing tfdt')
      view.setBigUint64(tfdt.bodyStart + 4, 0n) // overlaps the first fragment
    }
    expect((await errorOf(assemble(gap, { hasInit: true }))).code).toBe('discontinuity')

    const encrypted = parts.map((part) => part.slice())
    const init = encrypted[0]
    if (init) {
      const at = init.findIndex((_, i) => ascii(init, i) === 'mp4a')
      expect(at).toBeGreaterThan(0)
      init.set(new TextEncoder().encode('enca'), at)
    }
    expect((await errorOf(assemble(encrypted, { hasInit: true }))).code).toBe('unsupported_codec')

    const rateChanged = parts.map((part) => part.slice())
    const init2 = rateChanged[0]
    if (init2) {
      const view = new DataView(init2.buffer)
      const at = init2.findIndex((_, i) => ascii(init2, i) === 'mdhd')
      expect(at).toBeGreaterThan(0)
      view.setUint32(at - 4 + 20, 48000) // mdhd v0 timescale
    }
    expect((await errorOf(assemble(rateChanged, { hasInit: true }))).code).toBe('parameter_mismatch')
  })

  it('reports duration mismatch and enforces part ordering', async () => {
    expect((await errorOf(assemble(hlsParts(), { hasInit: true, expectedDurationMs: 60000 }))).code).toBe(
      'duration_mismatch',
    )
    const parts = hlsParts()
    const wrongOrder = [parts[0], parts[2], parts[1], parts[3]].map((bytes, index) => ({
      index,
      bytes: bytes ?? new Uint8Array(),
    }))
    expect((await errorOf(assembleSoundCloudM4A(wrongOrder, { hasInit: true }))).code).toBe('discontinuity')
    const missingIndex = indexed(parts).slice(1)
    expect((await errorOf(assembleSoundCloudM4A(missingIndex, { hasInit: true }))).code).toBe('invalid_part_index')
    const duplicate = parts.map((bytes, i) => ({ index: i === 2 ? 1 : i, bytes }))
    expect((await errorOf(assembleSoundCloudM4A(duplicate, { hasInit: true }))).code).toBe('invalid_part_index')
  })

  it('enforces the size limit, abort signal and bad arguments', async () => {
    expect((await errorOf(assemble(hlsParts(), { hasInit: true, maxBytes: 1024 }))).code).toBe('size_limit')
    expect((await errorOf(assemble([], { hasInit: true }))).code).toBe('empty_input')
    expect((await errorOf(assemble([new Uint8Array()], { hasInit: true }))).code).toBe('truncated')
    const garbage = [Uint8Array.from({ length: 64 }, (_, i) => i + 1)]
    expect((await errorOf(assemble(garbage))).code).toBe('unsupported_container')
    const ts = new Uint8Array(188 * 3)
    for (let i = 0; i < 3; i++) ts[i * 188] = 0x47
    expect((await errorOf(assemble([ts]))).code).toBe('invalid_container')
    expect((await errorOf(assemble(hlsParts(), { hasInit: true, maxBytes: 0 }))).code).toBe('invalid_argument')
    expect((await errorOf(assemble(hlsParts(), { hasInit: true, expectedDurationMs: -1 }))).code).toBe(
      'invalid_argument',
    )

    const controller = new AbortController()
    controller.abort()
    await expect(assemble(hlsParts(), { hasInit: true, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })

    const mid = new AbortController()
    function* source(): Generator<SoundCloudAudioPartInput> {
      const parts = hlsParts()
      for (let i = 0; i < parts.length; i++) {
        if (i === 2) mid.abort()
        const bytes = parts[i]
        if (bytes) yield { index: i, bytes }
      }
    }
    await expect(assembleSoundCloudM4A(source(), { hasInit: true, signal: mid.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
  })
})

describe('assembleSoundCloudM4A ADTS', () => {
  it('wraps real AAC frames from the fixture with ADTS headers and skips ID3 tags', async () => {
    const samples = fixtureAacSamples()
    expect(samples).toHaveLength(260)
    const stream = adtsStreamWithTags(samples)

    // Split on awkward boundaries, including inside headers and frames.
    const cuts = [0, 9, 137, 20_000, 45_000, stream.byteLength]
    const parts: SoundCloudAudioBytes[] = []
    for (let i = 0; i + 1 < cuts.length; i++) {
      const from = cuts[i] ?? 0
      const to = cuts[i + 1] ?? stream.byteLength
      if (to > from) parts.push(stream.slice(from, to))
    }
    const result = await assemble(parts, { hasInit: false, expectedDurationMs: manifest.nominalDurationMs })
    expect(result.container).toBe('adts')
    expect(result.sampleCount).toBe(260)
    expect(result.sampleRate).toBe(44100)
    expect(result.channels).toBe(2)
    expect(result.durationMs).toBeCloseTo((260 * 1024 * 1000) / 44100, 1)
    expect(result.partCount).toBe(parts.length)

    const out = await bytesOf(result.blob)
    expect(extractMdatPayload(out)).toEqual(concat(samples))
    const top = boxes(out)
    expect(top.map((item) => item.type)).toEqual(['ftyp', 'moov', 'mdat'])
    const stbl = child(
      out,
      child(out, child(out, child(out, top[1] ?? ({} as TestBox), 'trak'), 'mdia'), 'minf'),
      'stbl',
    )
    const stsd = child(out, stbl, 'stsd')
    const mp4a = boxes(out, stsd.bodyStart + 8, stsd.end)[0]
    if (!mp4a) throw new Error('missing mp4a')
    expect(mp4a.type).toBe('mp4a')
    const esds = boxes(out, mp4a.bodyStart + 28, mp4a.end)[0]
    expect(esds?.type).toBe('esds')
    // DecoderSpecificInfo for AAC-LC 44100 stereo: 0x12 0x10.
    const esdsBytes = esds ? Array.from(out.subarray(esds.bodyStart, esds.end)) : []
    const dsi = esdsBytes.indexOf(0x05)
    expect(esdsBytes.slice(dsi, dsi + 4)).toEqual([0x05, 0x02, 0x12, 0x10])
  })

  it('auto-detects ADTS without hasInit and accepts CRC headers', async () => {
    const samples = fixtureAacSamples().slice(0, 5)
    const stream = concat(samples.map((sample) => adtsFrame(sample, { crc: true })))
    const result = await assembleSoundCloudM4A([stream], { expectedDurationMs: 0 })
    expect(result.container).toBe('adts')
    expect(result.sampleCount).toBe(5)
    expect(result.durationMs).toBeCloseTo((5 * 1024 * 1000) / 44100, 3)
  })

  it('rejects broken ADTS streams and parameter changes', async () => {
    const samples = fixtureAacSamples().slice(0, 4)
    const frames = samples.map((sample) => adtsFrame(sample))
    const good = concat(frames)

    expect((await errorOf(assemble([good.slice(0, -5)], { hasInit: false }))).code).toBe('truncated')
    expect((await errorOf(assemble([good.slice(0, 20), new Uint8Array()], { hasInit: false }))).code).toBe('truncated')
    const garbage = Uint8Array.from({ length: 32 }, () => 0x11)
    expect((await errorOf(assemble([garbage], { hasInit: false }))).code).toBe('unsupported_container')
    const badSync = Uint8Array.from({ length: 32 }, () => 0xff)
    expect((await errorOf(assemble([badSync], { hasInit: false }))).code).toBe('invalid_container')

    const changed = concat([
      frames[0] ?? new Uint8Array(),
      adtsFrame(samples[1] ?? new Uint8Array(), { channelConfig: 1 }),
    ])
    expect((await errorOf(assemble([changed], { hasInit: false }))).code).toBe('parameter_mismatch')

    const heAac = adtsFrame(samples[0] ?? new Uint8Array(), { profile: 3 })
    expect((await errorOf(assemble([heAac], { hasInit: false }))).code).toBe('unsupported_codec')

    const noFrames = concat([id3v2Tag(Uint8Array.from([1, 2, 3])), id3v1Tag()])
    expect((await errorOf(assemble([noFrames], { hasInit: false }))).code).toBe('no_samples')

    const ts = new Uint8Array(188 * 3)
    for (let i = 0; i < 3; i++) ts[i * 188] = 0x47
    expect((await errorOf(assemble([ts], { hasInit: false }))).code).toBe('invalid_container')
  })
})

describe('assembleSoundCloudM4A MPEG-TS', () => {
  it('demuxes PAT/PMT/PES into ADTS AAC frames and assembles a decodable M4A structure', async () => {
    const samples = fixtureAacSamples()
    expect(samples).toHaveLength(260)
    const stream = mpegTsStream(samples, { framesPerPes: 5 })
    expect(stream.byteLength % 188).toBe(0)

    // Split on awkward boundaries: inside TS packets, PES packets and ADTS headers.
    const rawCuts = [0, 300, 188 * 4 + 17, 7000, 25_000, 60_000, stream.byteLength]
    const parts: SoundCloudAudioBytes[] = []
    let previous = 0
    for (const cut of rawCuts.slice(1)) {
      const to = Math.min(cut, stream.byteLength)
      if (to > previous) {
        parts.push(stream.slice(previous, to))
        previous = to
      }
    }
    if (previous < stream.byteLength) parts.push(stream.slice(previous))
    expect(parts.length).toBeGreaterThan(2)

    const result = await assemble(parts, { expectedDurationMs: (260 * 1024 * 1000) / 44100 })
    expect(result.mimeType).toBe('audio/mp4')
    expect(result.blob.type).toBe('audio/mp4')
    expect(result.container).toBe('ts')
    expect(result.partCount).toBe(parts.length)
    expect(result.sampleCount).toBe(260)
    expect(result.sampleRate).toBe(44100)
    expect(result.channels).toBe(2)
    expect(result.durationMs).toBeCloseTo((260 * 1024 * 1000) / 44100, 1)

    const out = await bytesOf(result.blob)
    expect(extractMdatPayload(out)).toEqual(concat(samples))
    const top = boxes(out)
    expect(top.map((item) => item.type)).toEqual(['ftyp', 'moov', 'mdat'])
    const stbl = child(
      out,
      child(out, child(out, child(out, top[1] ?? ({} as TestBox), 'trak'), 'mdia'), 'minf'),
      'stbl',
    )
    const stsd = child(out, stbl, 'stsd')
    const mp4a = boxes(out, stsd.bodyStart + 8, stsd.end)[0]
    if (!mp4a) throw new Error('missing mp4a')
    expect(mp4a.type).toBe('mp4a')
    const esds = boxes(out, mp4a.bodyStart + 28, mp4a.end)[0]
    expect(esds?.type).toBe('esds')
    // DecoderSpecificInfo for AAC-LC 44100 stereo: 0x12 0x10.
    const esdsBytes = esds ? Array.from(out.subarray(esds.bodyStart, esds.end)) : []
    const dsi = esdsBytes.indexOf(0x05)
    expect(esdsBytes.slice(dsi, dsi + 4)).toEqual([0x05, 0x02, 0x12, 0x10])

    const explicit = await assemble(parts, { hasInit: false })
    expect(explicit.container).toBe('ts')
    expect(explicit.sampleCount).toBe(260)
  })

  it('rejects malformed TS, missing AAC stream, continuity/PTS gaps and truncation', async () => {
    const samples = fixtureAacSamples().slice(0, 20)
    const good = mpegTsStream(samples, { framesPerPes: 4 })

    expect((await errorOf(assemble([good.slice(0, -1)]))).code).toBe('truncated')
    // Complete packets ending inside the first audio PES packet.
    expect((await errorOf(assemble([good.slice(0, 188 * 3)]))).code).toBe('truncated')

    // Continuity counter jump on an audio PID packet.
    const gap = good.slice()
    gap[188 * 3 + 3] = ((gap[188 * 3 + 3] ?? 0) & 0xf0) | 7
    expect((await errorOf(assemble([gap]))).code).toBe('discontinuity')

    const backwardsPts = mpegTsStream(samples, { framesPerPes: 4, backwardsPts: true })
    expect((await errorOf(assemble([backwardsPts]))).code).toBe('discontinuity')

    const noAac = mpegTsStream([], { includeAac: false })
    expect((await errorOf(assemble([noAac]))).code).toBe('unsupported_codec')

    const noSync = good.slice()
    noSync[188 * 5] = 0x00
    expect((await errorOf(assemble([noSync]))).code).toBe('invalid_container')

    const noPatPmt = new Uint8Array(188 * 2)
    noPatPmt[0] = 0x47
    noPatPmt[188] = 0x47
    expect((await errorOf(assemble([noPatPmt]))).code).toBe('invalid_container')
  })
})

describe('buildM4AMoov tables', () => {
  it('coalesces stsc runs and writes stco offsets for normal files', () => {
    const asc = Uint8Array.from([0x12, 0x10])
    const chunk = (count: number) => ({
      durations: Array.from({ length: count }, () => 1024),
      sizes: Array.from({ length: count }, () => 200),
    })
    const moov = buildM4AMoov(
      { sampleRate: 44100, channels: 2, asc },
      [chunk(5), chunk(5), chunk(3)],
      [100, 1100, 2100],
    )
    const top = boxes(moov)
    const trak = child(moov, top[0] ?? ({} as TestBox), 'trak')
    const stbl = child(moov, child(moov, child(moov, trak, 'mdia'), 'minf'), 'stbl')
    const view = new DataView(moov.buffer)
    const stsc = child(moov, stbl, 'stsc')
    expect(view.getUint32(stsc.bodyStart + 4)).toBe(2)
    expect(view.getUint32(stsc.bodyStart + 8)).toBe(1)
    expect(view.getUint32(stsc.bodyStart + 12)).toBe(5)
    expect(view.getUint32(stsc.bodyStart + 16)).toBe(1)
    expect(view.getUint32(stsc.bodyStart + 20)).toBe(3)
    expect(view.getUint32(stsc.bodyStart + 24)).toBe(3)
    const stts = child(moov, stbl, 'stts')
    expect(view.getUint32(stts.bodyStart + 4)).toBe(1)
    expect(view.getUint32(stts.bodyStart + 8)).toBe(13)
    expect(view.getUint32(stts.bodyStart + 12)).toBe(1024)
    const stco = child(moov, stbl, 'stco')
    expect(view.getUint32(stco.bodyStart + 4)).toBe(3)
    expect([
      view.getUint32(stco.bodyStart + 8),
      view.getUint32(stco.bodyStart + 12),
      view.getUint32(stco.bodyStart + 16),
    ]).toEqual([100, 1100, 2100])
  })

  it('uses co64 for offsets above 4 GiB and scales to many samples', () => {
    const asc = Uint8Array.from([0x12, 0x10])
    const count = 20_000
    const durations = Array.from({ length: count }, (_, i) => (i < count / 2 ? 1024 : 960))
    const sizes = Array.from({ length: count }, (_, i) => (i % 1000) + 10)
    const moov = buildM4AMoov(
      { sampleRate: 44100, channels: 2, asc },
      [
        { durations: durations.slice(0, 12_000), sizes: sizes.slice(0, 12_000) },
        { durations: durations.slice(12_000), sizes: sizes.slice(12_000) },
      ],
      [0x1_0000_0000 + 8, 0x1_0000_1000],
    )
    const top = boxes(moov)
    const trak = child(moov, top[0] ?? ({} as TestBox), 'trak')
    const stbl = child(moov, child(moov, child(moov, trak, 'mdia'), 'minf'), 'stbl')
    const view = new DataView(moov.buffer)
    expect(boxes(moov, stbl.bodyStart, stbl.end).some((item) => item.type === 'stco')).toBe(false)
    const co64 = child(moov, stbl, 'co64')
    expect(view.getUint32(co64.bodyStart + 4)).toBe(2)
    expect(view.getBigUint64(co64.bodyStart + 8)).toBe(0x1_0000_0008n)
    expect(view.getBigUint64(co64.bodyStart + 16)).toBe(0x1_0000_1000n)
    const stsz = child(moov, stbl, 'stsz')
    expect(view.getUint32(stsz.bodyStart + 8)).toBe(count)
    expect(view.getUint32(stsz.bodyStart + 12 + (count - 1) * 4)).toBe(sizes[count - 1])
    const stts = child(moov, stbl, 'stts')
    expect(view.getUint32(stts.bodyStart + 4)).toBe(2)
    expect(view.getUint32(stts.bodyStart + 8)).toBe(count / 2)
    expect(view.getUint32(stts.bodyStart + 12)).toBe(1024)
    expect(view.getUint32(stts.bodyStart + 16)).toBe(count / 2)
    expect(view.getUint32(stts.bodyStart + 20)).toBe(960)
  })
})

describe('tagDownload compatibility and ffprobe', () => {
  const tags = {
    title: 'Synthetic Test Tone',
    artist: 'fiio-disc-host fixtures',
    album: 'SoundCloud tests',
    cover: new Blob([pngHeader()], { type: 'image/png' }),
  }

  it('keeps the MOOV/mdat layout after tagDownload and shifts stco offsets', async () => {
    const result = await assemble(hlsParts(), { hasInit: true, expectedDurationMs: 6000 })
    const tagged = await tagDownload(new File([result.blob], 'tone.m4a', { type: 'audio/mp4' }), tags)
    expect(tagged.type).toBe('audio/mp4')
    const out = new Uint8Array(await tagged.arrayBuffer())
    const top = boxes(out)
    expect(top.map((item) => item.type)).toEqual(['ftyp', 'moov', 'mdat'])
    const trak = child(out, top[1] ?? ({} as TestBox), 'trak')
    const stbl = child(out, child(out, child(out, trak, 'mdia'), 'minf'), 'stbl')
    const view = new DataView(out.buffer)
    const stco = child(out, stbl, 'stco')
    const mdat = top[2]
    if (!mdat) throw new Error('missing mdat')
    expect(view.getUint32(stco.bodyStart + 8)).toBe(mdat.bodyStart)
    expect(extractMdatPayload(out)).toEqual(extractMdatPayload(await bytesOf(result.blob)))
    const parsed = parseAudioTags('mp4', out, null)
    expect(parsed).toMatchObject({
      format: 'mp4',
      title: tags.title,
      artist: tags.artist,
      album: tags.album,
      cover: { mime: 'image/png', bytes: pngHeader() },
    })
    expect(parsed.durationMs).toBeCloseTo(6023.22, 0)
  })

  // Optional external check: set SOUNDCLOUD_FFPROBE / SOUNDCLOUD_FFMPEG to
  // standalone binaries (for example the npm ffprobe-static/ffmpeg-static
  // files unpacked in a temp folder); the default unit run stays pure Node.
  const ffprobe = process.env.SOUNDCLOUD_FFPROBE
  const ffmpeg = process.env.SOUNDCLOUD_FFMPEG
  it.skipIf(!ffprobe || !ffmpeg)(
    'produces M4A files that ffprobe reads and ffmpeg decodes',
    { timeout: 30000 },
    async () => {
      if (!ffprobe || !ffmpeg) return
      const dir = mkdtempSync(join(tmpdir(), 'soundcloud-audio-'))
      try {
        const fmp4 = await assemble(hlsParts(), { hasInit: true, expectedDurationMs: 6000 })
        const adtsSamples = fixtureAacSamples()
        const adts = await assemble([adtsStreamWithTags(adtsSamples)], {
          hasInit: false,
          expectedDurationMs: 6000,
        })
        const tagged = await tagDownload(new File([fmp4.blob], 'tone.m4a', { type: 'audio/mp4' }), tags)
        // Real-world MPEG-TS muxed by ffmpeg from the fixture M4A (ADTS AAC in PES).
        const sourceM4a = join(dir, 'source.m4a')
        const sourceTs = join(dir, 'source.ts')
        writeFileSync(sourceM4a, readFileSync(new URL(manifest.files.m4a.path, FIXTURES)))
        execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', sourceM4a, '-c', 'copy', '-f', 'mpegts', sourceTs])
        const tsBytes: SoundCloudAudioBytes = Uint8Array.from(readFileSync(sourceTs))
        const tsMid = Math.floor(tsBytes.byteLength / 2)
        const ts = await assemble([tsBytes.slice(0, tsMid), tsBytes.slice(tsMid)], {
          expectedDurationMs: manifest.files.hls.joinedDurationMs,
        })
        expect(ts.container).toBe('ts')
        expect(ts.sampleCount).toBe(260)
        const files: { name: string; blob: Blob; durationMs: number }[] = [
          { name: 'fmp4.m4a', blob: fmp4.blob, durationMs: manifest.files.hls.joinedDurationMs },
          { name: 'tagged.m4a', blob: tagged, durationMs: manifest.files.hls.joinedDurationMs },
          { name: 'adts.m4a', blob: adts.blob, durationMs: (260 * 1024 * 1000) / 44100 },
          { name: 'ts.m4a', blob: ts.blob, durationMs: (260 * 1024 * 1000) / 44100 },
        ]
        for (const file of files) {
          const path = join(dir, file.name)
          writeFileSync(path, new Uint8Array(await file.blob.arrayBuffer()))
          const probe: unknown = JSON.parse(
            execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
              encoding: 'utf8',
            }),
          )
          if (typeof probe !== 'object' || probe === null) throw new Error('invalid ffprobe output')
          const streams = (probe as { streams?: unknown }).streams
          const format = (probe as { format?: unknown }).format
          if (!Array.isArray(streams) || typeof format !== 'object' || format === null) {
            throw new Error('ffprobe output has no streams/format')
          }
          const stream = streams.find(
            (item): item is Record<string, unknown> =>
              typeof item === 'object' && item !== null && (item as { codec_type?: unknown }).codec_type === 'audio',
          )
          if (!stream) throw new Error('ffprobe output has no audio stream')
          const formatInfo = format as Record<string, unknown>
          expect(stream.codec_name).toBe('aac')
          expect(stream.profile).toBe('LC')
          expect(Number(stream.sample_rate)).toBe(44100)
          expect(stream.channels).toBe(2)
          expect(String(formatInfo.format_name)).toContain('mp4')
          expect(Math.abs(Number(formatInfo.duration) * 1000 - file.durationMs)).toBeLessThan(25)
          execFileSync(ffmpeg, ['-v', 'error', '-i', path, '-f', 'null', '-'], { encoding: 'utf8' })
          if (file.name === 'tagged.m4a') {
            const taggedProbe: unknown = JSON.parse(
              execFileSync(ffprobe, ['-v', 'error', '-show_format', '-of', 'json', path], { encoding: 'utf8' }),
            )
            const formatTags = (taggedProbe as { format?: { tags?: Record<string, string> } }).format?.tags
            expect(formatTags?.title).toBe(tags.title)
            expect(formatTags?.artist).toBe(tags.artist)
            expect(formatTags?.album).toBe(tags.album)
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
