/**
 * Minimal streaming Matroska (MKV) demuxer using HTTP Range requests.
 * Parses Segment header, Tracks, Info, Cues, and streams raw audio frames
 * from Clusters starting at any seek timestamp without loading the whole file.
 */

export interface MkvTrack {
  number: number
  type: number
  codecId: string
  language?: string
  name?: string
  channels?: number
  sampleRate?: number
  /** Prefix bytes stripped by Matroska ContentCompAlgo=3 (header stripping). */
  headerStripBytes?: Uint8Array
}

export interface MkvCue {
  timeMs: number
  clusterPos: number // relative to segmentDataStart
}

export interface MkvInfo {
  url: string
  fileSize: number
  segmentDataStart: number
  timecodeScaleNs: number
  firstClusterPos: number
  tracks: MkvTrack[]
  cues: MkvCue[]
}

export interface MkvAudioPacket {
  timeMs: number
  data: Uint8Array
}

// Common Matroska / EBML element IDs
const ID_EBML = 0x1a45dfa3
const ID_DOCTYPE = 0x4282
const ID_SEGMENT = 0x18538067
const ID_SEEK_HEAD = 0x114d9b74
const ID_SEEK = 0x4dbb
const ID_SEEK_ID = 0x53ab
const ID_SEEK_POS = 0x53ac
const ID_INFO = 0x1549a966
const ID_TIMECODE_SCALE = 0x2ad7b1
const ID_TRACKS = 0x1654ae6b
const ID_TRACK_ENTRY = 0xae
const ID_TRACK_NUMBER = 0xd7
const ID_TRACK_TYPE = 0x83
const ID_CODEC_ID = 0x86
const ID_LANGUAGE = 0x22b59c
const ID_LANGUAGE_BCP47 = 0x22b59d
const ID_NAME = 0x536e
const ID_AUDIO = 0xe1
const ID_SAMPLING_FREQ = 0xb5
const ID_CHANNELS = 0x9f
const ID_CONTENT_ENCODINGS = 0x6d80
const ID_CONTENT_ENCODING = 0x6240
const ID_CONTENT_COMPRESSION = 0x5034
const ID_CONTENT_COMP_ALGO = 0x4254
const ID_CONTENT_COMP_SETTINGS = 0x4255
const ID_CUES = 0x1c53bb6b
const ID_CUE_POINT = 0xbb
const ID_CUE_TIME = 0xb3
const ID_CUE_TRACK_POS = 0xb7
const ID_CUE_CLUSTER_POS = 0xf1
const ID_CLUSTER = 0x1f43b675
const ID_CLUSTER_TIME = 0xe7
const ID_SIMPLE_BLOCK = 0xa3
const ID_BLOCK_GROUP = 0xa0
const ID_BLOCK = 0xa1
const ID_TAGS = 0x1254c367
const ID_CHAPTERS = 0x1043a770
const ID_ATTACHMENTS = 0x1941a469

const TOP_LEVEL_IDS = new Set([
  ID_SEEK_HEAD,
  ID_INFO,
  ID_TRACKS,
  ID_CUES,
  ID_CLUSTER,
  ID_TAGS,
  ID_CHAPTERS,
  ID_ATTACHMENTS,
])

const textDecoder = new TextDecoder('utf-8')

function byteAt(bytes: Uint8Array, offset: number): number {
  const byte = bytes[offset]
  if (byte === undefined) throw new RangeError('Truncated MKV element')
  return byte
}

function readVintId(buf: Uint8Array, pos: number, end: number): { id: number; len: number } | null {
  if (pos >= end) return null
  const first = byteAt(buf, pos)
  if (first === 0) return null
  let mask = 0x80
  let len = 1
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1
    len++
  }
  if (len > 4 || pos + len > end) return null
  let id = first
  for (let i = 1; i < len; i++) {
    id = id * 256 + byteAt(buf, pos + i)
  }
  return { id, len }
}

function readVintSize(
  buf: Uint8Array,
  pos: number,
  end: number,
): { size: number; len: number; unknown: boolean } | null {
  if (pos >= end) return null
  const first = byteAt(buf, pos)
  if (first === 0) return null
  let mask = 0x80
  let len = 1
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1
    len++
  }
  if (len > 8 || pos + len > end) return null
  let val = first & (mask - 1)
  let allOnes = val === mask - 1
  for (let i = 1; i < len; i++) {
    const b = byteAt(buf, pos + i)
    if (b !== 0xff) allOnes = false
    val = val * 256 + b
  }
  return { size: allOnes ? -1 : val, len, unknown: allOnes }
}

function readUint(buf: Uint8Array, pos: number, len: number): number {
  let v = 0
  for (let i = 0; i < len; i++) v = v * 256 + byteAt(buf, pos + i)
  return v
}

function readFloat(buf: Uint8Array, pos: number, len: number): number {
  const view = new DataView(buf.buffer, buf.byteOffset + pos, len)
  if (len === 4) return view.getFloat32(0, false)
  if (len === 8) return view.getFloat64(0, false)
  return 0
}

function readStr(buf: Uint8Array, pos: number, len: number): string {
  let end = pos + len
  while (end > pos && buf[end - 1] === 0) end--
  return textDecoder.decode(buf.subarray(pos, end))
}

function parseContentRangeTotal(header: string | null): number {
  if (!header) return 0
  const m = /\/(\d+)$/.exec(header.trim())
  return m ? Number(m[1]) : 0
}

async function fetchRange(
  url: string,
  start: number,
  endInclusive: number,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; total: number }> {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${endInclusive}` },
    signal,
  })
  if (!res.ok && res.status !== 206) {
    throw new Error(`HTTP ${res.status} fetching bytes ${start}-${endInclusive}`)
  }
  const ab = await res.arrayBuffer()
  const total = parseContentRangeTotal(res.headers.get('content-range')) || (res.status === 200 ? ab.byteLength : 0)
  return { data: new Uint8Array(ab), total }
}

function parseSeekHead(buf: Uint8Array, start: number, end: number): Map<number, number> {
  const map = new Map<number, number>()
  let pos = start
  while (pos < end) {
    const idR = readVintId(buf, pos, end)
    if (!idR) break
    const szR = readVintSize(buf, pos + idR.len, end)
    if (!szR || szR.unknown) break
    const dStart = pos + idR.len + szR.len
    const dEnd = Math.min(end, dStart + szR.size)
    if (idR.id === ID_SEEK) {
      let sPos = dStart
      let targetId = 0
      let seekPos = -1
      while (sPos < dEnd) {
        const sid = readVintId(buf, sPos, dEnd)
        if (!sid) break
        const ssz = readVintSize(buf, sPos + sid.len, dEnd)
        if (!ssz || ssz.unknown) break
        const sd = sPos + sid.len + ssz.len
        if (sid.id === ID_SEEK_ID) targetId = readUint(buf, sd, ssz.size)
        else if (sid.id === ID_SEEK_POS) seekPos = readUint(buf, sd, ssz.size)
        sPos = sd + ssz.size
      }
      if (targetId && seekPos >= 0 && !map.has(targetId)) {
        map.set(targetId, seekPos)
      }
    }
    pos = dEnd
  }
  return map
}

function parseInfo(buf: Uint8Array, start: number, end: number): number {
  let timecodeScaleNs = 1_000_000
  let pos = start
  while (pos < end) {
    const idR = readVintId(buf, pos, end)
    if (!idR) break
    const szR = readVintSize(buf, pos + idR.len, end)
    if (!szR || szR.unknown) break
    const dStart = pos + idR.len + szR.len
    const dEnd = Math.min(end, dStart + szR.size)
    if (idR.id === ID_TIMECODE_SCALE) {
      timecodeScaleNs = readUint(buf, dStart, szR.size)
    }
    pos = dEnd
  }
  return timecodeScaleNs
}

function parseTracks(buf: Uint8Array, start: number, end: number): MkvTrack[] {
  const tracks: MkvTrack[] = []
  let pos = start
  while (pos < end) {
    const idR = readVintId(buf, pos, end)
    if (!idR) break
    const szR = readVintSize(buf, pos + idR.len, end)
    if (!szR || szR.unknown) break
    const dStart = pos + idR.len + szR.len
    const dEnd = Math.min(end, dStart + szR.size)
    if (idR.id === ID_TRACK_ENTRY) {
      const track: MkvTrack = { number: 0, type: 0, codecId: '' }
      let tPos = dStart
      while (tPos < dEnd) {
        const tid = readVintId(buf, tPos, dEnd)
        if (!tid) break
        const tsz = readVintSize(buf, tPos + tid.len, dEnd)
        if (!tsz || tsz.unknown) break
        const td = tPos + tid.len + tsz.len
        const tdEnd = Math.min(dEnd, td + tsz.size)
        if (tid.id === ID_TRACK_NUMBER) track.number = readUint(buf, td, tsz.size)
        else if (tid.id === ID_TRACK_TYPE) track.type = readUint(buf, td, tsz.size)
        else if (tid.id === ID_CODEC_ID) track.codecId = readStr(buf, td, tsz.size)
        else if (tid.id === ID_LANGUAGE) track.language = readStr(buf, td, tsz.size)
        else if (tid.id === ID_LANGUAGE_BCP47) track.language = readStr(buf, td, tsz.size)
        else if (tid.id === ID_NAME) track.name = readStr(buf, td, tsz.size)
        else if (tid.id === ID_AUDIO) {
          let aPos = td
          while (aPos < tdEnd) {
            const aid = readVintId(buf, aPos, tdEnd)
            if (!aid) break
            const asz = readVintSize(buf, aPos + aid.len, tdEnd)
            if (!asz || asz.unknown) break
            const ad = aPos + aid.len + asz.len
            if (aid.id === ID_SAMPLING_FREQ) track.sampleRate = readFloat(buf, ad, asz.size)
            else if (aid.id === ID_CHANNELS) track.channels = readUint(buf, ad, asz.size)
            aPos = ad + asz.size
          }
        } else if (tid.id === ID_CONTENT_ENCODINGS) {
          let cePos = td
          while (cePos < tdEnd) {
            const ceId = readVintId(buf, cePos, tdEnd)
            if (!ceId) break
            const ceSz = readVintSize(buf, cePos + ceId.len, tdEnd)
            if (!ceSz || ceSz.unknown) break
            const ced = cePos + ceId.len + ceSz.len
            const cedEnd = Math.min(tdEnd, ced + ceSz.size)
            if (ceId.id === ID_CONTENT_ENCODING) {
              let ePos = ced
              while (ePos < cedEnd) {
                const eId = readVintId(buf, ePos, cedEnd)
                if (!eId) break
                const eSz = readVintSize(buf, ePos + eId.len, cedEnd)
                if (!eSz || eSz.unknown) break
                const ed = ePos + eId.len + eSz.len
                const edEnd = Math.min(cedEnd, ed + eSz.size)
                if (eId.id === ID_CONTENT_COMPRESSION) {
                  let algo = 0
                  let settings: Uint8Array | undefined
                  let kPos = ed
                  while (kPos < edEnd) {
                    const kId = readVintId(buf, kPos, edEnd)
                    if (!kId) break
                    const kSz = readVintSize(buf, kPos + kId.len, edEnd)
                    if (!kSz || kSz.unknown) break
                    const kd = kPos + kId.len + kSz.len
                    if (kId.id === ID_CONTENT_COMP_ALGO) algo = readUint(buf, kd, kSz.size)
                    else if (kId.id === ID_CONTENT_COMP_SETTINGS) {
                      settings = buf.slice(kd, Math.min(edEnd, kd + kSz.size))
                    }
                    kPos = kd + kSz.size
                  }
                  if (algo === 3 && settings?.length) {
                    track.headerStripBytes = settings
                  }
                }
                ePos = edEnd
              }
            }
            cePos = cedEnd
          }
        }
        tPos = tdEnd
      }
      if (track.number > 0) tracks.push(track)
    }
    pos = dEnd
  }
  return tracks
}

function parseCues(buf: Uint8Array, start: number, end: number, timecodeScaleNs: number): MkvCue[] {
  const cues: MkvCue[] = []
  const scaleMs = timecodeScaleNs / 1_000_000
  let pos = start
  while (pos < end) {
    const idR = readVintId(buf, pos, end)
    if (!idR) break
    const szR = readVintSize(buf, pos + idR.len, end)
    if (!szR || szR.unknown) break
    const dStart = pos + idR.len + szR.len
    const dEnd = Math.min(end, dStart + szR.size)
    if (idR.id === ID_CUE_POINT) {
      let time = -1
      let clusterPos = -1
      let cPos = dStart
      while (cPos < dEnd) {
        const cid = readVintId(buf, cPos, dEnd)
        if (!cid) break
        const csz = readVintSize(buf, cPos + cid.len, dEnd)
        if (!csz || csz.unknown) break
        const cd = cPos + cid.len + csz.len
        const cdEnd = Math.min(dEnd, cd + csz.size)
        if (cid.id === ID_CUE_TIME) time = readUint(buf, cd, csz.size)
        else if (cid.id === ID_CUE_TRACK_POS && clusterPos < 0) {
          let pPos = cd
          while (pPos < cdEnd) {
            const pid = readVintId(buf, pPos, cdEnd)
            if (!pid) break
            const psz = readVintSize(buf, pPos + pid.len, cdEnd)
            if (!psz || psz.unknown) break
            const pd = pPos + pid.len + psz.len
            if (pid.id === ID_CUE_CLUSTER_POS) {
              clusterPos = readUint(buf, pd, psz.size)
              break
            }
            pPos = pd + psz.size
          }
        }
        cPos = cdEnd
      }
      if (time >= 0 && clusterPos >= 0) {
        cues.push({ timeMs: time * scaleMs, clusterPos })
      }
    }
    pos = dEnd
  }
  cues.sort((a, b) => a.timeMs - b.timeMs)
  return cues
}

/**
 * Inspects an MKV file over HTTP Range requests and returns track + seek metadata.
 * Returns null if the resource is not an EBML/Matroska file.
 */
export async function probeMkv(url: string, signal?: AbortSignal): Promise<MkvInfo | null> {
  const initialSize = 512 * 1024
  const first = await fetchRange(url, 0, initialSize - 1, signal)
  const buf = first.data
  if (buf.length < 16) return null

  const ebmlId = readVintId(buf, 0, buf.length)
  if (!ebmlId || ebmlId.id !== ID_EBML) return null
  const ebmlSz = readVintSize(buf, ebmlId.len, buf.length)
  if (!ebmlSz || ebmlSz.unknown) return null
  const ebmlEnd = ebmlId.len + ebmlSz.len + ebmlSz.size

  let docType = ''
  let hPos = ebmlId.len + ebmlSz.len
  while (hPos < ebmlEnd && hPos < buf.length) {
    const hid = readVintId(buf, hPos, buf.length)
    if (!hid) break
    const hsz = readVintSize(buf, hPos + hid.len, buf.length)
    if (!hsz || hsz.unknown) break
    const hd = hPos + hid.len + hsz.len
    if (hid.id === ID_DOCTYPE) docType = readStr(buf, hd, hsz.size)
    hPos = hd + hsz.size
  }
  if (docType && docType !== 'matroska' && docType !== 'webm') return null

  const segId = readVintId(buf, ebmlEnd, buf.length)
  if (!segId || segId.id !== ID_SEGMENT) return null
  const segSz = readVintSize(buf, ebmlEnd + segId.len, buf.length)
  if (!segSz) return null
  const segmentDataStart = ebmlEnd + segId.len + segSz.len

  let timecodeScaleNs = 1_000_000
  let tracks: MkvTrack[] = []
  let cues: MkvCue[] = []
  const seekMap = new Map<number, number>()
  let firstClusterPos = -1

  let pos = segmentDataStart
  while (pos < buf.length) {
    const idR = readVintId(buf, pos, buf.length)
    if (!idR) break
    const szR = readVintSize(buf, pos + idR.len, buf.length)
    if (!szR) break
    const dStart = pos + idR.len + szR.len
    if (idR.id === ID_CLUSTER) {
      firstClusterPos = pos
      break
    }
    if (szR.unknown) break
    const dEnd = dStart + szR.size
    if (dEnd > buf.length) break
    if (idR.id === ID_SEEK_HEAD) {
      const m = parseSeekHead(buf, dStart, dEnd)
      for (const [k, v] of m) if (!seekMap.has(k)) seekMap.set(k, v)
    } else if (idR.id === ID_INFO) {
      timecodeScaleNs = parseInfo(buf, dStart, dEnd)
    } else if (idR.id === ID_TRACKS) {
      tracks = parseTracks(buf, dStart, dEnd)
    } else if (idR.id === ID_CUES) {
      cues = parseCues(buf, dStart, dEnd, timecodeScaleNs)
    }
    pos = dEnd
  }

  // If Tracks wasn't in the first 512 KiB, follow SeekHead if available.
  const tracksOffset = seekMap.get(ID_TRACKS)
  if (!tracks.length && tracksOffset !== undefined && first.total > 0) {
    const abs = segmentDataStart + tracksOffset
    const chunk = await fetchRange(url, abs, Math.min(first.total - 1, abs + 262143), signal)
    const tid = readVintId(chunk.data, 0, chunk.data.length)
    const tsz = tid ? readVintSize(chunk.data, tid.len, chunk.data.length) : null
    if (tid && tsz && !tsz.unknown && tid.id === ID_TRACKS) {
      const dStart = tid.len + tsz.len
      tracks = parseTracks(chunk.data, dStart, Math.min(chunk.data.length, dStart + tsz.size))
    }
  }

  const cuesOffset = seekMap.get(ID_CUES)
  if (!cues.length && cuesOffset !== undefined && first.total > 0) {
    const abs = segmentDataStart + cuesOffset
    try {
      const head = await fetchRange(url, abs, Math.min(first.total - 1, abs + 512 * 1024 - 1), signal)
      const cid = readVintId(head.data, 0, head.data.length)
      const csz = cid ? readVintSize(head.data, cid.len, head.data.length) : null
      if (cid && csz && !csz.unknown && cid.id === ID_CUES) {
        const dStart = cid.len + csz.len
        let cueBuf = head.data
        if (dStart + csz.size > cueBuf.length && csz.size <= 4 * 1024 * 1024) {
          const full = await fetchRange(url, abs, abs + dStart + csz.size - 1, signal)
          cueBuf = full.data
        }
        cues = parseCues(cueBuf, dStart, Math.min(cueBuf.length, dStart + csz.size), timecodeScaleNs)
      }
    } catch {
      // Cues are optional; linear cluster streaming still works.
    }
  }

  if (firstClusterPos < 0) {
    firstClusterPos = segmentDataStart + (cues[0]?.clusterPos ?? 0)
  }

  return {
    url,
    fileSize: first.total,
    segmentDataStart,
    timecodeScaleNs,
    firstClusterPos,
    tracks,
    cues,
  }
}

export function findCueOffset(info: MkvInfo, targetTimeMs: number): number {
  if (!info.cues.length || targetTimeMs <= 0) return info.firstClusterPos
  let lo = 0
  let hi = info.cues.length - 1
  let best = info.firstClusterPos
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const cue = info.cues[mid]
    if (!cue) break
    if (cue.timeMs <= targetTimeMs) {
      best = info.segmentDataStart + cue.clusterPos
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/**
 * Buffered HTTP Range reader for sequential cluster parsing.
 */
class RangeReader {
  private readonly url: string
  private readonly fileSize: number
  private readonly signal: AbortSignal
  private readonly chunkSize: number
  private buf = new Uint8Array(0)
  private pos = 0
  private nextFetchOffset: number
  private eof = false

  constructor(url: string, fileSize: number, startOffset: number, signal: AbortSignal, chunkSize = 1024 * 1024) {
    this.url = url
    this.fileSize = fileSize
    this.signal = signal
    this.chunkSize = chunkSize
    this.nextFetchOffset = startOffset
  }

  private compact(): void {
    if (this.pos > 0) {
      this.buf = this.buf.subarray(this.pos)
      this.pos = 0
    }
  }

  async ensure(needed: number): Promise<boolean> {
    while (this.buf.length - this.pos < needed) {
      if (this.eof || this.signal.aborted) return false
      if (this.fileSize > 0 && this.nextFetchOffset >= this.fileSize) {
        this.eof = true
        return false
      }
      const end =
        this.fileSize > 0
          ? Math.min(this.fileSize - 1, this.nextFetchOffset + this.chunkSize - 1)
          : this.nextFetchOffset + this.chunkSize - 1
      const { data } = await fetchRange(this.url, this.nextFetchOffset, end, this.signal)
      if (!data.length) {
        this.eof = true
        return false
      }
      this.nextFetchOffset += data.length
      if (data.length < end - (this.nextFetchOffset - data.length) + 1) {
        this.eof = true
      }
      const remaining = this.buf.length - this.pos
      const merged = new Uint8Array(remaining + data.length)
      merged.set(this.buf.subarray(this.pos), 0)
      merged.set(data, remaining)
      this.buf = merged
      this.pos = 0
    }
    return true
  }

  async readElementHeader(): Promise<{ id: number; size: number; unknown: boolean; headerLen: number } | null> {
    if (!(await this.ensure(1))) return null
    const first = byteAt(this.buf, this.pos)
    if (first === 0) return null
    let mask = 0x80
    let idLen = 1
    while (idLen <= 4 && (first & mask) === 0) {
      mask >>= 1
      idLen++
    }
    if (idLen > 4 || !(await this.ensure(idLen + 1))) return null
    let id = byteAt(this.buf, this.pos)
    for (let i = 1; i < idLen; i++) id = id * 256 + byteAt(this.buf, this.pos + i)

    const sFirst = byteAt(this.buf, this.pos + idLen)
    if (sFirst === 0) return null
    let sMask = 0x80
    let sLen = 1
    while (sLen <= 8 && (sFirst & sMask) === 0) {
      sMask >>= 1
      sLen++
    }
    if (sLen > 8 || !(await this.ensure(idLen + sLen))) return null
    let size = sFirst & (sMask - 1)
    let unknown = size === sMask - 1
    for (let i = 1; i < sLen; i++) {
      const b = byteAt(this.buf, this.pos + idLen + i)
      if (b !== 0xff) unknown = false
      size = size * 256 + b
    }
    this.pos += idLen + sLen
    this.compact()
    return { id, size: unknown ? -1 : size, unknown, headerLen: idLen + sLen }
  }

  async peekId(): Promise<number | null> {
    if (!(await this.ensure(4))) {
      if (!(await this.ensure(1))) return null
    }
    const r = readVintId(this.buf, this.pos, this.buf.length)
    return r ? r.id : null
  }

  async readBytes(len: number): Promise<Uint8Array | null> {
    if (!(await this.ensure(len))) return null
    const out = this.buf.slice(this.pos, this.pos + len)
    this.pos += len
    if (this.pos > 512 * 1024) this.compact()
    return out
  }

  skip(len: number): void {
    const avail = this.buf.length - this.pos
    if (len <= avail) {
      this.pos += len
      if (this.pos > 512 * 1024) this.compact()
      return
    }
    const leftover = len - avail
    this.buf = new Uint8Array(0)
    this.pos = 0
    this.nextFetchOffset += leftover
    if (this.fileSize > 0 && this.nextFetchOffset >= this.fileSize) {
      this.eof = true
    }
  }
}

function readEbmlSignedVint(buf: Uint8Array, pos: number, end: number): { val: number; len: number } | null {
  const r = readVintSize(buf, pos, end)
  if (!r) return null
  const bias = Math.pow(2, 7 * r.len - 1) - 1
  return { val: r.size - bias, len: r.len }
}

/**
 * Unpacks a Matroska Block/SimpleBlock payload into individual audio frames.
 */
export function extractBlockFrames(
  payload: Uint8Array,
): { trackNumber: number; relativeTime: number; frames: Uint8Array[] } | null {
  const tr = readVintSize(payload, 0, payload.length)
  if (!tr || payload.length < tr.len + 3) return null
  const trackNumber = tr.size
  const hi = byteAt(payload, tr.len)
  const lo = byteAt(payload, tr.len + 1)
  let relativeTime = (hi << 8) | lo
  if (relativeTime & 0x8000) relativeTime -= 0x10000
  const flags = byteAt(payload, tr.len + 2)
  const lacing = (flags >> 1) & 0x03
  let p = tr.len + 3

  if (lacing === 0) {
    return { trackNumber, relativeTime, frames: [payload.subarray(p)] }
  }
  if (p >= payload.length) return null
  const frameCount = byteAt(payload, p++) + 1
  const frames: Uint8Array[] = []

  if (lacing === 1) {
    // Xiph lacing
    const sizes: number[] = []
    let sum = 0
    for (let i = 0; i < frameCount - 1; i++) {
      let sz = 0
      while (p < payload.length) {
        const b = byteAt(payload, p++)
        sz += b
        if (b !== 255) break
      }
      sizes.push(sz)
      sum += sz
    }
    sizes.push(payload.length - p - sum)
    for (const sz of sizes) {
      if (sz < 0 || p + sz > payload.length) break
      frames.push(payload.subarray(p, p + sz))
      p += sz
    }
  } else if (lacing === 2) {
    // Fixed-size lacing
    const total = payload.length - p
    const each = Math.floor(total / frameCount)
    for (let i = 0; i < frameCount; i++) {
      frames.push(payload.subarray(p + i * each, p + (i + 1) * each))
    }
  } else {
    // EBML lacing
    const sizes: number[] = []
    const first = readVintSize(payload, p, payload.length)
    if (!first) return null
    p += first.len
    let prev = first.size
    sizes.push(prev)
    let sum = prev
    for (let i = 1; i < frameCount - 1; i++) {
      const diff = readEbmlSignedVint(payload, p, payload.length)
      if (!diff) return null
      p += diff.len
      prev += diff.val
      sizes.push(prev)
      sum += prev
    }
    sizes.push(payload.length - p - sum)
    for (const sz of sizes) {
      if (sz < 0 || p + sz > payload.length) break
      frames.push(payload.subarray(p, p + sz))
      p += sz
    }
  }

  return { trackNumber, relativeTime, frames }
}

/**
 * Streams raw audio frames for a single track from MKV Clusters starting at startOffset.
 * Calls `onPacket` for each frame and respects backpressure via returned Promise.
 */
export async function streamMkvAudio(
  info: MkvInfo,
  startOffset: number,
  trackNumber: number,
  signal: AbortSignal,
  onPacket: (pkt: MkvAudioPacket) => Promise<void> | void,
): Promise<void> {
  const cancelled = () => signal.aborted
  const reader = new RangeReader(info.url, info.fileSize, startOffset, signal)
  const scaleMs = info.timecodeScaleNs / 1_000_000
  const prefix = info.tracks.find((t) => t.number === trackNumber)?.headerStripBytes
  const restoreFrame = (frame: Uint8Array): Uint8Array => {
    if (!prefix?.length) return frame
    const out = new Uint8Array(prefix.length + frame.length)
    out.set(prefix, 0)
    out.set(frame, prefix.length)
    return out
  }

  while (!cancelled()) {
    const hdr = await reader.readElementHeader()
    if (!hdr) break

    if (hdr.id !== ID_CLUSTER) {
      if (hdr.unknown || hdr.size < 0) break
      reader.skip(hdr.size)
      continue
    }

    let clusterTime = 0
    let remaining = hdr.unknown ? -1 : hdr.size

    while (!cancelled()) {
      if (remaining === 0) break
      if (remaining < 0) {
        const nextId = await reader.peekId()
        if (nextId !== null && TOP_LEVEL_IDS.has(nextId)) break
      }
      const child = await reader.readElementHeader()
      if (!child) break
      if (remaining >= 0) remaining -= child.headerLen + (child.unknown ? 0 : child.size)

      if (child.id === ID_CLUSTER_TIME && child.size >= 0) {
        const d = await reader.readBytes(child.size)
        if (!d) break
        clusterTime = readUint(d, 0, d.length)
      } else if (child.id === ID_SIMPLE_BLOCK && child.size >= 0) {
        const d = await reader.readBytes(child.size)
        if (!d) break
        const block = extractBlockFrames(d)
        if (block && block.trackNumber === trackNumber) {
          const baseMs = (clusterTime + block.relativeTime) * scaleMs
          for (const frame of block.frames) {
            await onPacket({ timeMs: baseMs, data: restoreFrame(frame) })
            if (cancelled()) return
          }
        }
      } else if (child.id === ID_BLOCK_GROUP && child.size >= 0) {
        const grp = await reader.readBytes(child.size)
        if (!grp) break
        let gPos = 0
        while (gPos < grp.length) {
          const gid = readVintId(grp, gPos, grp.length)
          if (!gid) break
          const gsz = readVintSize(grp, gPos + gid.len, grp.length)
          if (!gsz || gsz.unknown) break
          const gd = gPos + gid.len + gsz.len
          if (gid.id === ID_BLOCK) {
            const block = extractBlockFrames(grp.subarray(gd, gd + gsz.size))
            if (block && block.trackNumber === trackNumber) {
              const baseMs = (clusterTime + block.relativeTime) * scaleMs
              for (const frame of block.frames) {
                await onPacket({ timeMs: baseMs, data: restoreFrame(frame) })
                if (cancelled()) return
              }
            }
          }
          gPos = gd + gsz.size
        }
      } else if (child.size >= 0) {
        reader.skip(child.size)
      } else {
        break
      }
    }
  }
}
