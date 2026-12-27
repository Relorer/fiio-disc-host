/**
 * Client-side audio tag parsing for the card-mode gateway.
 *
 * The player itself is only a media server: the library is built in the
 * browser by reading the first (and, for Ogg, the last) bytes of every file
 * over HTTP Range requests. This module is pure parsing — no fetching, no
 * storage — so it can be unit-tested on Node.
 *
 * Supported: ID3v2.2/2.3/2.4 + ID3v1 (MP3), FLAC (STREAMINFO + Vorbis
 * comments + PICTURE), Ogg Vorbis/Opus (comment header, duration from the
 * last page granule), WAV (fmt/data), MP4/M4A (moov: mvhd duration, ilst
 * tags, covr cover) and an MP3 frame scan with Xing/Info/VBRI durations.
 */

export type AudioFormat = 'mp3' | 'flac' | 'ogg' | 'opus' | 'wav' | 'mp4' | 'other'

export interface CoverBytes {
  mime: string
  bytes: Uint8Array
}

export interface ParseOptions {
  /** Skip extracting embedded cover bytes during fast initial indexing. */
  skipCover?: boolean
}

export interface AudioTags {
  format: AudioFormat
  title: string | null
  artist: string | null
  album: string | null
  trackNumber: number | null
  year: number | null
  genre: string | null
  durationMs: number | null
  sampleRate: number | null
  bitDepth: number | null
  channels: number | null
  bitRate: number | null
  cover: CoverBytes | null
  /** True when an embedded cover frame/block exists even if bytes were skipped. */
  hasCover?: boolean
  lyrics: string | null
}

export function emptyTags(format: AudioFormat): AudioTags {
  return {
    format,
    title: null,
    artist: null,
    album: null,
    trackNumber: null,
    year: null,
    genre: null,
    durationMs: null,
    sampleRate: null,
    bitDepth: null,
    channels: null,
    bitRate: null,
    cover: null,
    lyrics: null,
  }
}

/** Copies every non-empty value of `partial` over `tags` (null/'' never overwrite). */
function assign(tags: AudioTags, partial: Partial<AudioTags>): void {
  const target = tags as unknown as Record<string, unknown>
  for (const key of Object.keys(partial) as (keyof AudioTags)[]) {
    const value = partial[key]
    if (value === null || value === undefined || value === '') continue
    target[key] = value
  }
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length))
const u16 = (b: Uint8Array, o: number) => view(b).getUint16(o)
const u32 = (b: Uint8Array, o: number) => view(b).getUint32(o)
// A typed-array read past the end is undefined (noUncheckedIndexedAccess); every
// arithmetic use goes through this and reads as 0, which parsers treat as EOF.
const b8 = (b: Uint8Array, at: number): number => b[at] ?? 0
const syncsafe = (b: Uint8Array, o: number) =>
  ((b8(b, o) & 0x7f) << 21) | ((b8(b, o + 1) & 0x7f) << 14) | ((b8(b, o + 2) & 0x7f) << 7) | (b8(b, o + 3) & 0x7f)

/** Heuristic: true when bytes contain >= 2 high bytes typical of Windows-1251 Cyrillic. */
function looksLikeWin1251(bytes: Uint8Array): boolean {
  let high = 0
  for (let i = 0; i < bytes.length; ++i) {
    const c = b8(bytes, i)
    if ((c >= 0xc0 && c <= 0xff) || c === 0xa8 || c === 0xb8) {
      high++
      if (high >= 2) return true
    }
  }
  return false
}

/** Decode bytes as UTF-8 when valid, otherwise Windows-1251 for Cyrillic or Latin-1. */
function decodeUtf8OrWin1251(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    if (looksLikeWin1251(bytes)) {
      try {
        return new TextDecoder('windows-1251').decode(bytes)
      } catch {
        // Fall through to Latin-1.
      }
    }
    return Array.from(bytes, (b) => String.fromCharCode(b)).join('')
  }
}

/** Drop a trailing lone byte from UTF-16 buffers so TextDecoder never emits U+FFFD. */
function alignEven(bytes: Uint8Array): Uint8Array {
  return (bytes.length & 1) === 1 ? bytes.subarray(0, bytes.length - 1) : bytes
}

/** Remove NUL/control bytes, lone surrogates, and replacement chars (U+FFFD). */
export function cleanTagText(text: string): string {
  return text
    .replace(/[^ -~\u0080-\uffff]+/g, '')
    .replace(/\uFFFD+/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .trim()
}

/** ID3 text frame encoding byte: 0 ISO-8859-1/Win1251, 1 UTF-16 with BOM, 2 UTF-16BE, 3 UTF-8. */
export function decodeText(encoding: number, bytes: Uint8Array): string {
  if (encoding === 1) {
    const bom = bytes.length >= 2 ? u16(bytes, 0) : 0
    const raw = bom === 0xfeff || bom === 0xfffe ? bytes.subarray(2) : bytes
    return new TextDecoder(bom === 0xfeff ? 'utf-16be' : 'utf-16le').decode(alignEven(raw))
  }
  if (encoding === 2) return new TextDecoder('utf-16be').decode(alignEven(bytes))
  return decodeUtf8OrWin1251(bytes)
}

function textValue(bytes: Uint8Array): string {
  if (!bytes.length) return ''
  const encoding = b8(bytes, 0)
  const body = bytes.subarray(1)
  // Use encoding-aware terminator: UTF-16 contains 0x00 high/low bytes on every ASCII char.
  const end = textTerminator(body, 0, encoding)
  return cleanTagText(decodeText(encoding, end >= 0 ? body.subarray(0, end) : body))
}

/**
 * Index of the NUL (or NUL NUL for UTF-16) that terminates a text field at
 * `start`, or -1. UTF-16 descriptions contain 0x00 high bytes on every ASCII
 * character, so the scan steps two bytes at a time.
 */
function textTerminator(bytes: Uint8Array, start: number, encoding: number): number {
  const wide = encoding === 1 || encoding === 2
  if (!wide) return bytes.indexOf(0, start)
  for (let i = start; i + 1 < bytes.length; i += 2) if (bytes[i] === 0 && bytes[i + 1] === 0) return i
  return -1
}

function removeUnsynced(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length)
  let n = 0
  for (let i = 0; i < bytes.length; ++i) {
    out[n++] = b8(bytes, i)
    if (bytes[i] === 0xff && i + 1 < bytes.length && bytes[i + 1] === 0x00) ++i
  }
  return out.subarray(0, n)
}

function trackFromText(text: string): number | null {
  const match = /^(\d{1,3})/.exec(text.trim())
  return match ? Number(match[1]) : null
}

function yearFromText(text: string): number | null {
  const match = /^(\d{4})/.exec(text.trim())
  return match ? Number(match[1]) : null
}

/* ------------------------------------------------------------------ ID3v2 */

/** Total byte length of a leading ID3v2 tag (header + body + optional footer), or 0. */
export function probeId3v2Size(bytes: Uint8Array): number {
  if (bytes.length < 10 || ascii(bytes, 0, 3) !== 'ID3') return 0
  const footer = (b8(bytes, 5) & 0x10) !== 0
  return syncsafe(bytes, 6) + 10 + (footer ? 10 : 0)
}

export function parseId3v2(
  bytes: Uint8Array,
  options: ParseOptions = {},
): { tags: Partial<AudioTags>; tagSize: number } {
  const tags: Partial<AudioTags> = {}
  if (bytes.length < 10 || ascii(bytes, 0, 3) !== 'ID3') return { tags, tagSize: 0 }
  const major = b8(bytes, 3)
  const unsync = (b8(bytes, 5) & 0x80) !== 0
  const extended = (b8(bytes, 5) & 0x40) !== 0
  const footer = (b8(bytes, 5) & 0x10) !== 0
  const tagSize = syncsafe(bytes, 6) + 10 + (footer ? 10 : 0)
  const end = Math.min(bytes.length, 10 + tagSize - (footer ? 10 : 0))
  // The global unsync flag inserts 0x00 after every 0xFF across the whole tag;
  // strip it once, up front, so frame offsets stay consistent.
  const work = unsync ? removeUnsynced(bytes.subarray(0, end)) : bytes.subarray(0, end)
  let offset = 10
  if (extended) {
    const size = major >= 4 ? syncsafe(work, offset) : u32(work, offset)
    offset += major >= 4 ? size + 4 : size
  }
  const idLength = major === 2 ? 3 : 4
  // Only the id + size fields must fit; a clipped body means a truncated tag.
  while (offset + idLength + 4 <= work.length) {
    const id = ascii(work, offset, idLength)
    if (!/^[A-Z0-9]+$/.test(id)) break
    let size: number
    let frameFlags = 0
    if (major === 2) {
      size = (b8(work, offset + 3) << 16) | (b8(work, offset + 4) << 8) | b8(work, offset + 5)
      offset += 6
    } else if (major === 4) {
      size = syncsafe(work, offset + 4)
      frameFlags = b8(work, offset + 9)
      offset += 10
    } else {
      size = u32(work, offset + 4)
      frameFlags = b8(work, offset + 9)
      offset += 10
    }
    if (size <= 0) break
    let body = work.subarray(offset, Math.min(offset + size, work.length))
    if (major === 4 && (frameFlags & 0x02) !== 0) body = removeUnsynced(body)
    if (major === 4 && (frameFlags & 0x01) !== 0 && body.length > 4) body = body.subarray(4)
    if (id === 'TALB' || id === 'TAL') tags.album = textValue(body)
    else if (id === 'TIT2' || id === 'TT2') tags.title = textValue(body)
    else if (id === 'TPE1' || id === 'TP1') tags.artist = textValue(body)
    else if ((id === 'TPE2' || id === 'TP2') && !tags.artist) tags.artist = textValue(body)
    else if (id === 'TCON' || id === 'TCO') tags.genre = textValue(body)
    else if (id === 'TRCK' || id === 'TRK') tags.trackNumber = trackFromText(textValue(body))
    else if (id === 'TYER' || id === 'TDRC' || id === 'TYE') tags.year = yearFromText(textValue(body))
    else if (id === 'TLEN') {
      const ms = Number(textValue(body).trim())
      if (Number.isFinite(ms) && ms > 0) tags.durationMs = Math.round(ms)
    } else if (id === 'USLT' || id === 'ULT') tags.lyrics = lyricsFrame(body, major)
    else if (id === 'APIC' || id === 'PIC') {
      tags.hasCover = true
      // Only extract the picture when the entire frame fits in the buffer;
      // otherwise leave tags.cover unset so fetchEmbeddedCover fetches the rest.
      if (!options.skipCover && offset + size <= work.length) {
        const cover = pictureFrame(body, major)
        if (cover) tags.cover = cover
      }
    }
    offset += size
  }
  return { tags, tagSize }
}

/** USLT: encoding(1) language(3) description(text) lyrics(text). */
function lyricsFrame(body: Uint8Array, major: number): string | null {
  if (body.length < 5) return null
  const encoding = b8(body, 0)
  let cursor = major === 4 ? 1 + 3 : 1 + 3 // encoding + language
  const term = textTerminator(body, cursor, encoding)
  if (term < 0) return null
  cursor = term + (encoding === 1 || encoding === 2 ? 2 : 1)
  const text = decodeText(encoding, body.subarray(cursor)).replace(/\0+$/, '')
  return text.trim() ? text : null
}

/** APIC: encoding(1) mime(NUL) picType(1) description(text) picture data. PIC (v2.2) differs. */
function pictureFrame(body: Uint8Array, major: number): CoverBytes | null {
  if (body.length < 8) return null
  const encoding = b8(body, 0)
  let cursor = 1
  let mime: string
  if (major === 2) {
    mime = 'image/' + ascii(body, 1, 3).toLowerCase()
    cursor = 4
  } else {
    const end = body.indexOf(0, cursor)
    if (end < 0) return null
    mime = ascii(body, cursor, end - cursor).toLowerCase()
    cursor = end + 1
  }
  cursor += 1 // picture type
  const term = textTerminator(body, cursor, encoding)
  if (term < 0) return null
  let data = body.subarray(term + (encoding === 1 || encoding === 2 ? 2 : 1))
  if (!data.length) return null
  // Strip any leading padding/BOM if present before JPEG/PNG magic bytes.
  const isJpeg = (b: Uint8Array, i: number) => b[i] === 0xff && b[i + 1] === 0xd8 && b[i + 2] === 0xff
  const isPng = (b: Uint8Array, i: number) =>
    b[i] === 0x89 && b[i + 1] === 0x50 && b[i + 2] === 0x4e && b[i + 3] === 0x47
  const isWebp = (b: Uint8Array, i: number) =>
    b[i] === 0x52 && b[i + 1] === 0x49 && b[i + 2] === 0x46 && b[i + 3] === 0x46
  const isGif = (b: Uint8Array, i: number) =>
    b[i] === 0x47 && b[i + 1] === 0x49 && b[i + 2] === 0x46 && b[i + 3] === 0x38
  const isBmp = (b: Uint8Array, i: number) => b[i] === 0x42 && b[i + 1] === 0x4d
  const isKnownImage = (b: Uint8Array, i: number) =>
    isJpeg(b, i) || isPng(b, i) || isWebp(b, i) || isGif(b, i) || isBmp(b, i)
  if (!isKnownImage(data, 0)) {
    // Handle slightly shifted description terminators or unsynced tags.
    let found = -1
    const probeLimit = Math.min(data.length - 4, 64)
    for (let i = 1; i < probeLimit; ++i) {
      if (isKnownImage(data, i)) {
        found = i
        break
      }
    }
    if (found < 0) return null
    data = data.subarray(found)
  }
  if (isJpeg(data, 0)) mime = 'image/jpeg'
  else if (isPng(data, 0)) mime = 'image/png'
  else if (isWebp(data, 0)) mime = 'image/webp'
  else if (isGif(data, 0)) mime = 'image/gif'
  else if (isBmp(data, 0)) mime = 'image/bmp'
  else if (!mime || mime === 'image/' || mime === 'image/jpg') mime = 'image/jpeg'
  return { mime, bytes: data }
}

/* ----------------------------------------------------------------- ID3v1 */

const GENRES = [
  'Blues',
  'Classic Rock',
  'Country',
  'Dance',
  'Disco',
  'Funk',
  'Grunge',
  'Hip-Hop',
  'Jazz',
  'Metal',
  'New Age',
  'Oldies',
  'Other',
  'Pop',
  'R&B',
  'Rap',
  'Reggae',
  'Rock',
  'Techno',
  'Industrial',
  'Alternative',
  'Ska',
  'Death Metal',
  'Pranks',
  'Soundtrack',
  'Euro-Techno',
  'Ambient',
  'Trip-Hop',
  'Vocal',
  'Jazz+Funk',
  'Fusion',
  'Trance',
  'Classical',
  'Instrumental',
  'Acid',
  'House',
  'Game',
  'Sound Clip',
  'Gospel',
  'Noise',
  'Alternative Rock',
  'Bass',
  'Soul',
  'Punk',
  'Space',
  'Meditative',
  'Instrumental Pop',
  'Instrumental Rock',
  'Ethnic',
  'Gothic',
  'Darkwave',
  'Techno-Industrial',
  'Electronic',
  'Pop-Folk',
  'Eurodance',
  'Dream',
  'Southern Rock',
  'Comedy',
  'Cult',
  'Gangsta',
  'Top 40',
  'Christian Rap',
  'Pop/Funk',
  'Jungle',
  'Native US',
  'Cabaret',
  'New Wave',
  'Psychedelic',
  'Rave',
  'Showtunes',
  'Trailer',
  'Lo-Fi',
  'Tribal',
  'Acid Punk',
  'Acid Jazz',
  'Polka',
  'Retro',
  'Musical',
  'Rock & Roll',
  'Hard Rock',
]

export function parseId3v1(tail: Uint8Array): Partial<AudioTags> {
  const tags: Partial<AudioTags> = {}
  if (tail.length < 128 || ascii(tail, 0, 3) !== 'TAG') return tags
  const field = (start: number, length: number) => {
    let end = start
    while (end < start + length && tail[end] !== 0) ++end
    return cleanTagText(decodeUtf8OrWin1251(tail.subarray(start, end)))
  }
  const title = field(3, 30)
  const artist = field(33, 30)
  const album = field(63, 30)
  const year = field(93, 4)
  if (title) tags.title = title
  if (artist) tags.artist = artist
  if (album) tags.album = album
  const parsedYear = yearFromText(year)
  if (parsedYear !== null) tags.year = parsedYear
  const genre = GENRES[b8(tail, 127)]
  if (genre) tags.genre = genre
  const trackByte = b8(tail, 126)
  if (trackByte && b8(tail, 125) === 0) tags.trackNumber = trackByte
  return tags
}

/* ------------------------------------------------------------------ FLAC */

export interface FlacBlockSpan {
  type: number
  /** Byte offset of the 4-byte block header within the file. */
  offset: number
  /** Payload length in bytes (excluding the 4-byte header). */
  size: number
  isLast: boolean
}

export interface FlacMetadataPlan {
  blocks: FlacBlockSpan[]
  hasPicture: boolean
  /** Byte offset immediately after the last header found in `bytes`, if not last. */
  nextHeaderOffset: number | null
}

/** Walks FLAC metadata block headers inside `bytes` without needing picture payloads. */
export function probeFlacMetadataPlan(bytes: Uint8Array): FlacMetadataPlan {
  const blocks: FlacBlockSpan[] = []
  let hasPicture = false
  let nextHeaderOffset: number | null = null
  if (bytes.length < 8 || ascii(bytes, 0, 4) !== 'fLaC') return { blocks, hasPicture, nextHeaderOffset }
  let offset = 4
  while (offset + 4 <= bytes.length) {
    const header = b8(bytes, offset)
    const isLast = (header & 0x80) !== 0
    const type = header & 0x7f
    const size = (b8(bytes, offset + 1) << 16) | (b8(bytes, offset + 2) << 8) | b8(bytes, offset + 3)
    blocks.push({ type, offset, size, isLast })
    if (type === 6) hasPicture = true
    const end = offset + 4 + size
    if (isLast) return { blocks, hasPicture, nextHeaderOffset: null }
    if (end + 4 > bytes.length) {
      nextHeaderOffset = end
      return { blocks, hasPicture, nextHeaderOffset }
    }
    offset = end
  }
  return { blocks, hasPicture, nextHeaderOffset }
}

export function parseFlac(bytes: Uint8Array, options: ParseOptions = {}): Partial<AudioTags> {
  const tags: Partial<AudioTags> = {}
  if (bytes.length < 42 || ascii(bytes, 0, 4) !== 'fLaC') return tags
  let offset = 4
  let sampleRate: number | null = null
  let channels: number | null = null
  let bitDepth: number | null = null
  let totalSamples: number | null = null
  while (offset + 4 <= bytes.length) {
    const header = b8(bytes, offset)
    const last = (header & 0x80) !== 0
    const type = header & 0x7f
    const size = (b8(bytes, offset + 1) << 16) | (b8(bytes, offset + 2) << 8) | b8(bytes, offset + 3)
    if (type === 6) {
      tags.hasCover = true
      if (options.skipCover) {
        offset += 4 + size
        if (last) break
        continue
      }
    }
    if (offset + 4 + size > bytes.length) break
    const body = bytes.subarray(offset + 4, offset + 4 + size)
    if (type === 0 && body.length >= 18) {
      // STREAMINFO: min/max block size, then 20 bits sample rate, 3 channels, 5 bps, 36 total samples.
      sampleRate = (b8(body, 10) << 12) | (b8(body, 11) << 4) | (b8(body, 12) >> 4) || null
      channels = ((b8(body, 12) >> 1) & 0x7) + 1
      bitDepth = (((b8(body, 12) & 1) << 4) | (b8(body, 13) >> 4)) + 1
      let samples = b8(body, 13) & 0x0f
      for (let i = 14; i < 18; ++i) samples = samples * 256 + b8(body, i)
      totalSamples = samples || null
    } else if (type === 4 && body.length >= 8) {
      let cursor = 0
      // FLAC comment fields carry little-endian lengths.
      const readLength = () => {
        const length =
          b8(body, cursor) | (b8(body, cursor + 1) << 8) | (b8(body, cursor + 2) << 16) | (b8(body, cursor + 3) << 24)
        cursor += 4
        return length
      }
      const readString = () => {
        const length = readLength()
        const value = decodeUtf8OrWin1251(body.subarray(cursor, cursor + length))
        cursor += length
        return value
      }
      // (readLength() already advanced cursor past the length field; the
      // vendor string is skipped with a plain add — `cursor += readLength()`
      // would clobber that advance because the left side is read first.)
      const vendorLength = readLength()
      cursor += vendorLength
      const count = readLength()
      for (let i = 0; i < count && cursor + 4 <= body.length; ++i) {
        const raw = readString()
        const equals = raw.indexOf('=')
        const field = (equals >= 0 ? raw.slice(0, equals) : raw).toUpperCase()
        const value = cleanTagText(equals >= 0 ? raw.slice(equals + 1) : '')
        if (field === 'TITLE') tags.title = value
        else if (field === 'ARTIST') tags.artist = value
        else if (field === 'ALBUMARTIST' && !tags.artist) tags.artist = value
        else if (field === 'ALBUM') tags.album = value
        else if (field === 'TRACKNUMBER') {
          const track = trackFromText(value)
          if (track !== null) tags.trackNumber = track
        } else if (field === 'DATE' || field === 'YEAR') {
          const year = yearFromText(value)
          if (year !== null) tags.year = year
        } else if (field === 'GENRE') tags.genre = value
        else if (field === 'LYRICS' || field === 'UNSYNCEDLYRICS') tags.lyrics = value
      }
    } else if (type === 6 && body.length >= 32 && !tags.cover) {
      // PICTURE: type, mime, description, width, height, depth, colours, data.
      let cursor = 0
      const be32 = () => {
        const value = u32(body, cursor)
        cursor += 4
        return value
      }
      const beString = (length: number) => {
        const value = new TextDecoder().decode(body.subarray(cursor, cursor + length))
        cursor += length
        return value
      }
      const picType = be32()
      const mime = beString(be32()).toLowerCase() || 'image/jpeg'
      const descriptionLength = be32()
      cursor += descriptionLength
      be32() // width
      be32() // height
      be32() // colour depth
      be32() // number of colours
      const dataLength = be32()
      const data = body.subarray(cursor, cursor + dataLength)
      if (picType === 3 && data.length)
        tags.cover = { mime: mime.startsWith('image/') ? mime : 'image/' + mime, bytes: data }
    }
    offset += 4 + size
    if (last) break
  }
  if (sampleRate) tags.sampleRate = sampleRate
  if (channels) tags.channels = channels
  if (bitDepth) tags.bitDepth = bitDepth
  if (sampleRate && totalSamples) tags.durationMs = Math.round((totalSamples * 1000) / sampleRate)
  return tags
}

/* ------------------------------------------------------------------- WAV */

export function parseWav(bytes: Uint8Array, options: ParseOptions = {}): Partial<AudioTags> {
  const tags: Partial<AudioTags> = {}
  if (bytes.length < 44 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') return tags
  // RIFF stores every integer little-endian.
  const le32 = (at: number) =>
    (b8(bytes, at) | (b8(bytes, at + 1) << 8) | (b8(bytes, at + 2) << 16) | (b8(bytes, at + 3) << 24)) >>> 0
  let offset = 12
  let byteRate: number | null = null
  let dataSize: number | null = null
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4)
    const size = le32(offset + 4)
    const body = bytes.subarray(offset + 8, Math.min(offset + 8 + size, bytes.length))
    if (id === 'fmt ' && body.length >= 16) {
      const channels = b8(body, 2) | (b8(body, 3) << 8)
      const sampleRate = le32(offset + 12)
      const bits = b8(body, 14) | (b8(body, 15) << 8)
      if (channels) tags.channels = channels
      if (sampleRate) tags.sampleRate = sampleRate
      if (bits) tags.bitDepth = bits
      byteRate = le32(offset + 16) || null
    } else if (id.toLowerCase() === 'id3 ') {
      Object.assign(tags, parseId3v2(body, options).tags)
    } else if (id === 'data') {
      dataSize = size
    }
    offset += 8 + size + (size & 1)
  }
  if (byteRate && dataSize) tags.durationMs = Math.round((dataSize * 1000) / byteRate)
  return tags
}

/* ------------------------------------------------------------------- MP3 */

const MP3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MP3_BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const MP3_SAMPLERATES = [44100, 48000, 32000, 0]

export function parseMp3(bytes: Uint8Array, audioStart: number): Partial<AudioTags> {
  const tags: Partial<AudioTags> = {}
  const limit = bytes.length
  let offset = audioStart
  while (offset + 4 <= limit) {
    if (bytes[offset] !== 0xff || (b8(bytes, offset + 1) & 0xe0) !== 0xe0) {
      ++offset
      continue
    }
    const versionBits = (b8(bytes, offset + 1) >> 3) & 0x3
    const layerBits = (b8(bytes, offset + 1) >> 1) & 0x3
    if (versionBits === 1 || layerBits === 0) {
      ++offset
      continue
    }
    const bitrateIndex = (b8(bytes, offset + 2) >> 4) & 0xf
    const sampleIndex = (b8(bytes, offset + 2) >> 2) & 0x3
    if (bitrateIndex === 0xf || bitrateIndex === 0 || sampleIndex === 3) {
      ++offset
      continue
    }
    const table = versionBits === 3 ? MP3_BITRATES : MP3_BITRATES_V2
    const bitrate = (table[bitrateIndex] ?? 0) * 1000
    const sampleRate = MP3_SAMPLERATES[sampleIndex] ?? 0
    if (!bitrate || !sampleRate) break
    tags.sampleRate = sampleRate
    tags.bitRate = bitrate
    const padding = (b8(bytes, offset + 2) >> 1) & 0x1
    const samplesPerFrame = versionBits === 3 ? 1152 : 576
    const frameSize = Math.floor(((samplesPerFrame / 8) * bitrate) / sampleRate) + padding
    if (frameSize < 24) break
    const frame = bytes.subarray(offset + 4, Math.min(offset + frameSize, limit))
    // Xing/Info sits after the side info: 32 bytes for MPEG-1 (layers I/III),
    // 17 bytes for MPEG-1 layer II and for MPEG-2/2.5.
    const xingOffset = versionBits === 3 && layerBits !== 2 ? 32 : 17
    if (ascii(frame, xingOffset, 4) === 'Xing' || ascii(frame, xingOffset, 4) === 'Info') {
      const flags = u32(frame, xingOffset + 4)
      if (flags & 0x1) {
        const frames = u32(frame, xingOffset + 8)
        if (frames) tags.durationMs = Math.round((frames * samplesPerFrame * 1000) / bitrate)
      }
      return tags
    }
    if (ascii(frame, 0, 4) === 'VBRI') {
      const frames = u32(frame, 14)
      if (frames) tags.durationMs = Math.round((frames * samplesPerFrame * 1000) / bitrate)
      return tags
    }
    // No header tag: estimate from the payload size.
    tags.durationMs = Math.round(((limit - offset) * 8 * 1000) / bitrate)
    return tags
  }
  return tags
}

/* --------------------------------------------------------------- Ogg/Opus */

export function parseOgg(bytes: Uint8Array, tail: Uint8Array | null): Partial<AudioTags> {
  const tags: Partial<AudioTags> = {}
  if (bytes.length < 27 || ascii(bytes, 0, 4) !== 'OggS') return tags
  const packets: Uint8Array[] = []
  let offset = 0
  let packet: number[] = []
  let lastGranule = 0
  while (offset + 27 <= bytes.length && packets.length < 3) {
    if (ascii(bytes, offset, 4) !== 'OggS') break
    const segments = b8(bytes, offset + 26)
    // The 64-bit granule position is little-endian; the low word is enough.
    const granule =
      (b8(bytes, offset + 6) |
        (b8(bytes, offset + 7) << 8) |
        (b8(bytes, offset + 8) << 16) |
        (b8(bytes, offset + 9) << 24)) >>>
      0
    if (granule > 0) lastGranule = granule
    if (offset + 27 + segments > bytes.length) break
    const table = bytes.subarray(offset + 27, offset + 27 + segments)
    let packetLength = 0
    for (let i = 0; i < segments; ++i) packetLength += b8(table, i)
    if (offset + 27 + segments + packetLength > bytes.length) break
    packet = packet.concat(Array.from(bytes.subarray(offset + 27 + segments, offset + 27 + segments + packetLength)))
    offset += 27 + segments + packetLength
    const continuing = segments > 0 && table[segments - 1] === 255
    if (!continuing) {
      packets.push(Uint8Array.from(packet))
      packet = []
    }
  }
  const head = packets[0]
  if (head && ascii(head, 0, 8) === 'OpusHead') {
    tags.format = 'opus'
    if (lastGranule) tags.durationMs = Math.round((lastGranule * 1000) / 48000)
  } else if (head && ascii(head, 1, 6) === 'vorbis') {
    tags.format = 'ogg'
    // The identification packet is little-endian.
    const sampleRate = (b8(head, 12) | (b8(head, 13) << 8) | (b8(head, 14) << 16) | (b8(head, 15) << 24)) >>> 0
    const channels = b8(head, 11)
    if (sampleRate) tags.sampleRate = sampleRate
    if (channels) tags.channels = channels
    if (lastGranule && sampleRate) tags.durationMs = Math.round((lastGranule * 1000) / sampleRate)
  }
  if (tail && tail.length) {
    const granule = findLastGranule(tail)
    if (granule > 0 && !tags.durationMs) {
      const sampleRate = tags.sampleRate || 48000
      tags.durationMs = Math.round((granule * 1000) / sampleRate)
    }
  }
  const comment = packets.find(
    (p) => p.length > 8 && (ascii(p, 0, 7) === '\x03vorbis' || ascii(p, 0, 8) === 'OpusTags'),
  )
  if (comment) {
    // 'OpusTags' is 8 bytes; the Ogg Vorbis comment packet magic is 7.
    let position = ascii(comment, 0, 7) === '\x03vorbis' ? 7 : 8
    const readVlq = () => {
      let value = 0
      let shift = 0
      while (position < comment.length) {
        const byte = b8(comment, position++)
        value |= (byte & 0x7f) << shift
        if (!(byte & 0x80)) break
        shift += 7
      }
      return value
    }
    const vendorLength = readVlq()
    position += vendorLength
    const count = readVlq()
    for (let i = 0; i < count && position < comment.length; ++i) {
      const fieldLength = readVlq()
      const raw = decodeUtf8OrWin1251(comment.subarray(position, position + fieldLength))
      position += fieldLength
      const equals = raw.indexOf('=')
      const field = (equals >= 0 ? raw.slice(0, equals) : raw).toUpperCase()
      const value = cleanTagText(equals >= 0 ? raw.slice(equals + 1) : '')
      if (field === 'TITLE') tags.title = value
      else if (field === 'ARTIST') tags.artist = value
      else if (field === 'ALBUMARTIST' && !tags.artist) tags.artist = value
      else if (field === 'ALBUM') tags.album = value
      else if (field === 'TRACKNUMBER') {
        const track = trackFromText(value)
        if (track !== null) tags.trackNumber = track
      } else if (field === 'DATE') {
        const year = yearFromText(value)
        if (year !== null) tags.year = year
      } else if (field === 'GENRE') tags.genre = value
    }
  }
  return tags
}

/** Last complete page granule position inside the tail window. */
function findLastGranule(tail: Uint8Array): number {
  let granule = 0
  for (let offset = 0; offset + 27 <= tail.length; ++offset) {
    if (ascii(tail, offset, 4) !== 'OggS') continue
    granule =
      (b8(tail, offset + 6) |
        (b8(tail, offset + 7) << 8) |
        (b8(tail, offset + 8) << 16) |
        (b8(tail, offset + 9) << 24)) >>>
      0
  }
  return granule
}

/* ------------------------------------------------------------------- MP4 */

const MP4_GENRES: Record<number, string> = {
  0: 'Blues',
  1: 'Classic Rock',
  2: 'Country',
  3: 'Dance',
  4: 'Disco',
  5: 'Funk',
  6: 'Grunge',
  7: 'Hip-Hop',
  8: 'Jazz',
  9: 'Metal',
  10: 'New Age',
  11: 'Oldies',
  12: 'Other',
  13: 'Pop',
  14: 'R&B',
  15: 'Rap',
  16: 'Reggae',
  17: 'Rock',
  18: 'Techno',
  19: 'Industrial',
  20: 'Alternative',
  21: 'Ska',
  22: 'Death Metal',
  23: 'Pranks',
  24: 'Soundtrack',
  25: 'Euro-Techno',
  26: 'Ambient',
  27: 'Trip-Hop',
  28: 'Vocal',
}

export interface Mp4MoovRange {
  offset: number
  size: number
}

/** Finds the top-level `moov` box inside `bytes`, or null if not yet reached. */
export function probeMp4MoovRange(bytes: Uint8Array): Mp4MoovRange | null {
  let offset = 0
  while (offset + 8 <= bytes.length) {
    const size = u32(bytes, offset)
    if (size < 8) break
    if (ascii(bytes, offset + 4, 4) === 'moov') return { offset, size }
    offset += size
  }
  return null
}

export function parseMp4(bytes: Uint8Array, options: ParseOptions = {}): Partial<AudioTags> {
  const tags: Partial<AudioTags> = {}
  const findBox = (start: number, end: number, name: string): [number, number] | null => {
    let offset = start
    while (offset + 8 <= end) {
      const size = u32(bytes, offset)
      if (size < 8) break
      if (ascii(bytes, offset + 4, 4) === name) return [offset, Math.min(offset + size, end)]
      offset += size
    }
    return null
  }
  const moov = findBox(0, bytes.length, 'moov')
  if (!moov) return tags
  const mvhd = findBox(moov[0] + 8, moov[1], 'mvhd')
  if (mvhd) {
    const version = b8(bytes, mvhd[0] + 8)
    if (version === 1) {
      const timescale = u32(bytes, mvhd[0] + 28)
      // 64-bit duration: the installed lib predates DataView.getUint64, and
      // `>>` would drop the shift, so take the halves apart by multiplication.
      const duration = u32(bytes, mvhd[0] + 32) * 2 ** 32 + u32(bytes, mvhd[0] + 36)
      if (timescale && duration) tags.durationMs = Math.round((duration * 1000) / timescale)
    } else {
      const timescale = u32(bytes, mvhd[0] + 20)
      const duration = u32(bytes, mvhd[0] + 24)
      if (timescale && duration) tags.durationMs = Math.round((duration * 1000) / timescale)
    }
  }
  const container = findBox(moov[0] + 8, moov[1], 'udta') ?? moov
  const meta = findBox(container[0] + 8, container[1], 'meta') ?? findBox(moov[0] + 8, moov[1], 'meta')
  const ilst = meta ? findBox(meta[0] + 12, meta[1], 'ilst') : null
  if (!ilst) return tags
  let offset = ilst[0] + 8
  while (offset + 8 <= ilst[1]) {
    const size = u32(bytes, offset)
    if (size < 16) break
    const id = ascii(bytes, offset + 4, 4)
    const start = ascii(bytes, offset + 12, 4) === 'data' ? offset + 24 : offset + 16
    if (id === 'covr') {
      tags.hasCover = true
      if (!options.skipCover && offset + size <= bytes.length) {
        const payload = bytes.subarray(start, offset + size)
        if (payload.length) {
          const png = payload[0] === 0x89 && payload[1] === 0x50
          tags.cover = { mime: png ? 'image/png' : 'image/jpeg', bytes: payload }
        }
      }
      offset += size
      continue
    }
    const payload = bytes.subarray(start, offset + size)
    const text = cleanTagText(decodeUtf8OrWin1251(payload))
    if (id === '©nam') tags.title = text
    else if (id === '©ART') tags.artist = text
    else if (id === 'aART' && !tags.artist) tags.artist = text
    else if (id === '©alb') tags.album = text
    else if (id === 'trkn' && payload.length >= 2) tags.trackNumber = payload[1] || null
    else if (id === '©day') {
      const year = yearFromText(text)
      if (year !== null) tags.year = year
    } else if (id === 'gnre' && payload.length >= 2) tags.genre = MP4_GENRES[b8(payload, 1)] ?? null
    offset += size
  }
  return tags
}

/* --------------------------------------------------------------- dispatch */

export function formatFromName(name: string): AudioFormat | null {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return null
  switch (name.slice(dot).toLowerCase()) {
    case '.mp3':
      return 'mp3'
    case '.flac':
      return 'flac'
    case '.m4a':
    case '.aac':
      return 'mp4'
    case '.ogg':
    case '.oga':
      return 'ogg'
    case '.opus':
      return 'opus'
    case '.wav':
      return 'wav'
    default:
      return null
  }
}

/** Extensions the manifest lists but browsers cannot play (kept out of the library). */
export const PLAYABLE = new Set<AudioFormat>(['mp3', 'flac', 'ogg', 'opus', 'wav', 'mp4'])

/**
 * Parse tags from a file's head (and, for Ogg, its tail). `head` is the first
 * bytes of the file, `tail` the last bytes (null for small files or when the
 * head already covers the whole file). When `options.skipCover` is set,
 * embedded picture bytes are skipped while `hasCover` is still detected.
 */
export function parseAudioTags(
  format: AudioFormat,
  head: Uint8Array,
  tail: Uint8Array | null,
  options: ParseOptions = {},
): AudioTags {
  const tags = emptyTags(format)
  if (ascii(head, 0, 3) === 'ID3') {
    const { tags: id3, tagSize } = parseId3v2(head, options)
    assign(tags, id3)
    if (format === 'mp3') assign(tags, parseMp3(head, tagSize))
  } else if (format === 'mp3') {
    assign(tags, parseMp3(head, 0))
  } else if (ascii(head, 0, 4) === 'fLaC') {
    assign(tags, parseFlac(head, options))
  } else if (ascii(head, 0, 4) === 'RIFF') {
    assign(tags, parseWav(head, options))
  } else if (ascii(head, 0, 4) === 'OggS') {
    assign(tags, parseOgg(head, tail))
  } else if (head.length >= 12 && (ascii(head, 4, 4) === 'ftyp' || ascii(head, 4, 4) === 'moov')) {
    assign(tags, parseMp4(head, options))
  }
  if (!tags.title && tail) {
    const start = tail.length >= 128 ? tail.length - 128 : 0
    assign(tags, parseId3v1(tail.subarray(start)))
  }
  if (tags.cover) tags.hasCover = true
  return tags
}
