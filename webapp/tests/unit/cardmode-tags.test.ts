/**
 * Fixtures for the card-mode tag parser are built byte by byte: every
 * container below is the minimal valid shape the parser must accept.
 */
import { describe, expect, it } from 'vitest'

import { parseAudioTags, parseFlac, parseId3v2, parseMp3, parseMp4, parseOgg, parseWav } from '../../src/cardmode/tags'

const u8 = (values: number[]) => Uint8Array.from(values)
const be32 = (value: number) => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
const le32 = (value: number) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]
const str = (text: string) => Array.from(new TextEncoder().encode(text))
const syncsafe = (value: number) => [(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]

/** ID3v2.3 frame: id + be32 size + be32 flags + body. */
function frame(id: string, body: number[]) {
  return [...str(id), ...be32(body.length), 0, 0, ...body]
}

function textFrame(id: string, text: string, encoding = 3) {
  return frame(id, [encoding, ...str(text), 0])
}

function id3v2(frames: number[][], { unsync = false } = {}) {
  const body = frames.flat()
  return [...str('ID3'), 3, 0, unsync ? 0x80 : 0, ...syncsafe(body.length), ...body]
}

/** MPEG-1 layer III 128 kbit/s 44.1 kHz frame, 417 bytes, optional Xing. */
function mp3Frame(frames: number, withXing = true) {
  const body = Array<number>(413).fill(0)
  if (withXing) {
    const xing = [...str('Xing'), ...be32(1), ...be32(frames)]
    xing.forEach((value, i) => {
      body[32 + i] = value
    })
  }
  return [0xff, 0xfb, 0x90, 0x00, ...body]
}

/** Minimal FLAC: STREAMINFO + Vorbis comments + optional front picture. */
function flac(totalSamples: number, comments: [string, string][], picture?: number[]) {
  const streaminfo = [
    0,
    0,
    0,
    0, // min/max block size
    0,
    0,
    0,
    0,
    0,
    0, // min/max frame size
    44100 >> 12,
    (44100 >> 4) & 0xff,
    ((44100 & 0xf) << 4) | ((2 - 1) << 1) | (((16 - 1) >> 4) & 1),
    (((16 - 1) & 0xf) << 4) | (Math.floor(totalSamples / 2 ** 32) & 0xf),
    (totalSamples >> 24) & 0xff,
    (totalSamples >> 16) & 0xff,
    (totalSamples >> 8) & 0xff,
    totalSamples & 0xff,
    0,
    0, // MD5 (not checked)
  ]
  const le32flac = (value: number) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]
  const comment: number[] = [...le32flac(4), ...str('test'), ...le32flac(comments.length)]
  for (const [field, value] of comments) {
    const entry = `${field}=${value}`
    comment.push(...le32flac(entry.length), ...str(entry))
  }
  const blocks: number[][] = [
    [0, ...streaminfo],
    [4, ...comment],
  ]
  if (picture) blocks.push([6, ...picture])
  const bytes = [...str('fLaC')]
  for (let i = 0; i < blocks.length; ++i) {
    const [type = 0, ...body] = blocks[i] ?? []
    bytes.push((i === blocks.length - 1 ? 0x80 : 0) | type, ...be32(body.length).slice(1), ...body)
  }
  return u8(bytes)
}

function oggPage(granule: number, packet: number[], bos = false) {
  return [
    ...str('OggS'),
    0,
    bos ? 0x02 : 0x00,
    ...le32(granule),
    ...le32(0), // granule high word (64-bit field)
    0,
    0,
    0,
    0, // serial
    ...le32(1), // page sequence
    0,
    0,
    0,
    0, // crc
    1,
    packet.length,
    ...packet,
  ]
}

const vlq = (value: number) => (value < 128 ? [value] : [(value & 0x7f) | 0x80, value >> 7])

function vorbisComment(comments: [string, string][]) {
  const all: number[] = [...str('\x03vorbis'), ...vlq(4), ...str('test'), ...vlq(comments.length)]
  for (const [field, value] of comments) {
    const entry = `${field}=${value}`
    all.push(...vlq(entry.length), ...str(entry))
  }
  return all
}

describe('ID3v2', () => {
  it('reads text frames, track, year, cover and lyrics', () => {
    const apic = frame('APIC', [0, ...str('image/jpeg'), 0, 3, 0, 0xff, 0xd8, 0xff, 0xd9])
    const uslt = frame('USLT', [3, ...str('eng'), ...str('la'), 0, ...str('hello lyrics')])
    const { tags, tagSize } = parseId3v2(
      u8(
        id3v2([
          textFrame('TIT2', 'Song'),
          textFrame('TPE1', 'Artist'),
          textFrame('TALB', 'Album'),
          textFrame('TRCK', '7/12'),
          textFrame('TYER', '2001'),
          textFrame('TCON', 'Rock'),
          apic,
          uslt,
        ]),
      ),
    )
    expect(tagSize).toBeGreaterThan(10)
    expect(tags.title).toBe('Song')
    expect(tags.artist).toBe('Artist')
    expect(tags.album).toBe('Album')
    expect(tags.trackNumber).toBe(7)
    expect(tags.year).toBe(2001)
    expect(tags.genre).toBe('Rock')
    expect(tags.cover?.mime).toBe('image/jpeg')
    expect(Array.from(tags.cover?.bytes ?? [])).toEqual([0xff, 0xd8, 0xff, 0xd9])
    expect(tags.lyrics).toBe('hello lyrics')
  })

  it('survives the global unsync flag', () => {
    // 0xFF 0x00 inside the frame is an unsync insertion; after stripping, the
    // text is 0xFF 'A' (latin-1 fallback because UTF-8 decoding fails).
    const { tags } = parseId3v2(u8(id3v2([frame('TIT2', [3, 0xff, 0x00, 0x41])], { unsync: true })))
    expect(tags.title).toBe('ÿA')
  })
})

describe('MP3', () => {
  it('takes the duration from a Xing header', () => {
    const tags = parseMp3(u8(mp3Frame(100)), 0)
    expect(tags.sampleRate).toBe(44100)
    expect(tags.bitRate).toBe(128000)
    expect(tags.durationMs).toBe(Math.round((100 * 1152 * 1000) / 128000))
  })

  it('estimates the duration without a header tag', () => {
    const body = mp3Frame(0, false).concat(Array<number>(417 * 10).fill(0))
    const tags = parseMp3(u8(body), 0)
    expect(tags.durationMs).toBeGreaterThan(0)
  })

  it('dispatches ID3v2 + frame scan + ID3v1 fallback', () => {
    const head = u8([...id3v2([textFrame('TPE1', 'Artist')]), ...mp3Frame(50)])
    const tail = Array<number>(128).fill(0)
    const write = (at: number, text: string, length: number) => {
      const bytes = str(text).slice(0, length)
      bytes.forEach((value, i) => {
        tail[at + i] = value
      })
    }
    write(0, 'TAG', 3)
    write(3, 'Title', 30)
    write(97, '', 3)
    tail[125] = 0
    tail[126] = 0
    tail[127] = 18
    const tags = parseAudioTags('mp3', head, u8(tail))
    expect(tags.artist).toBe('Artist')
    expect(tags.title).toBe('Title')
    expect(tags.genre).toBe('Techno')
    expect(tags.durationMs).toBe(Math.round((50 * 1152 * 1000) / 128000))
  })
})

describe('FLAC', () => {
  it('reads STREAMINFO, comments and a front picture', () => {
    const picture = [
      ...be32(3),
      ...be32(9),
      ...str('image/png'),
      ...be32(0),
      ...be32(10),
      ...be32(10),
      ...be32(24),
      ...be32(0),
      ...be32(4),
      1,
      2,
      3,
      4,
    ]
    const tags = parseFlac(
      flac(
        88200,
        [
          ['TITLE', 'Song'],
          ['ARTIST', 'Artist'],
          ['ALBUM', 'Album'],
          ['TRACKNUMBER', '3'],
          ['DATE', '2004-05-06'],
          ['GENRE', 'Jazz'],
        ],
        picture,
      ),
    )
    expect(tags.sampleRate).toBe(44100)
    expect(tags.channels).toBe(2)
    expect(tags.bitDepth).toBe(16)
    expect(tags.durationMs).toBe(2000)
    expect(tags.title).toBe('Song')
    expect(tags.artist).toBe('Artist')
    expect(tags.album).toBe('Album')
    expect(tags.trackNumber).toBe(3)
    expect(tags.year).toBe(2004)
    expect(tags.genre).toBe('Jazz')
    expect(tags.cover?.mime).toBe('image/png')
    expect(Array.from(tags.cover?.bytes ?? [])).toEqual([1, 2, 3, 4])
  })
})

describe('WAV', () => {
  it('reads fmt and derives the duration from the data chunk', () => {
    // RIFF chunk sizes are little-endian like every other field.
    const fmt = [...le32(16), 1, 0, 2, 0, ...le32(44100), ...le32(176400), 4, 0, 16, 0]
    const data = [...le32(352800), ...Array<number>(64).fill(0)]
    const bytes = [
      ...str('RIFF'),
      ...le32(4 + 8 + fmt.length + 8 + data.length),
      ...str('WAVE'),
      ...str('fmt '),
      ...fmt,
      ...str('data'),
      ...data,
    ]
    const tags = parseWav(u8(bytes))
    expect(tags.sampleRate).toBe(44100)
    expect(tags.channels).toBe(2)
    expect(tags.bitDepth).toBe(16)
    expect(tags.durationMs).toBe(2000)
  })
})

describe('Ogg', () => {
  it('reads Vorbis identification and comments, duration from the last page', () => {
    const idPacket = [1, ...str('vorbis'), ...le32(0), 2, ...le32(48000), ...Array<number>(16).fill(0)]
    const head = u8([
      ...oggPage(0, idPacket, true),
      ...oggPage(
        0,
        vorbisComment([
          ['TITLE', 'Song'],
          ['ARTIST', 'Artist'],
          ['ALBUM', 'Album'],
          ['TRACKNUMBER', '5'],
        ]),
      ),
    ])
    const tail = u8(oggPage(96000, [0x01, 0x02]))
    const tags = parseOgg(head, tail)
    expect(tags.format).toBe('ogg')
    expect(tags.sampleRate).toBe(48000)
    expect(tags.channels).toBe(2)
    expect(tags.title).toBe('Song')
    expect(tags.artist).toBe('Artist')
    expect(tags.album).toBe('Album')
    expect(tags.trackNumber).toBe(5)
    expect(tags.durationMs).toBe(2000)
  })

  it('reads OpusHead and OpusTags', () => {
    const headPacket = [...str('OpusHead'), 1, 2, ...le32(0), ...le32(48000), 0, 0]
    const comment = [...str('OpusTags'), ...vlq(4), ...str('test'), ...vlq(1), ...vlq(10), ...str('TITLE=Song')]
    const head = u8([...oggPage(0, headPacket, true), ...oggPage(0, comment)])
    const tail = u8(oggPage(48000 * 3, [0x01]))
    const tags = parseOgg(head, tail)
    expect(tags.format).toBe('opus')
    expect(tags.title).toBe('Song')
    expect(tags.durationMs).toBe(3000)
  })
})

describe('MP4', () => {
  it('reads mvhd duration, ilst tags and covr', () => {
    const mvhd = [0, 0, 0, 0, ...Array<number>(8).fill(0), ...be32(1000), ...be32(2000)]
    const mvhdBox = [...be32(8 + mvhd.length), ...str('mvhd'), ...mvhd]
    // iTunes atom ids carry the 0xA9 byte raw, not its UTF-8 encoding.
    const itunesId = (name: string) => [0xa9, ...str(name)]
    const ilstAtom = (id: number[], payload: number[]) => [
      ...be32(16 + payload.length),
      ...id,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...payload,
    ]
    const atoms = [
      ...ilstAtom(itunesId('nam'), str('Song')),
      ...ilstAtom(itunesId('ART'), str('Artist')),
      ...ilstAtom(itunesId('alb'), str('Album')),
      ...ilstAtom(str('trkn'), [0, 4, 0, 1]),
      ...ilstAtom(str('gnre'), [0, 17]),
      ...ilstAtom(str('covr'), [0x89, 0x50, 0x4e, 0x47]),
    ]
    const ilstBox = [...be32(8 + atoms.length), ...str('ilst'), ...atoms]
    const metaBox = [...be32(8 + 4 + ilstBox.length), ...str('meta'), 0, 0, 0, 0, ...ilstBox]
    const moov = [...be32(8 + mvhdBox.length + metaBox.length), ...str('moov'), ...mvhdBox, ...metaBox]
    const bytes = [...be32(16), ...str('ftyp'), ...str('M4A '), 0, 0, 0, 0, ...moov]
    const tags = parseMp4(u8(bytes))
    expect(tags.durationMs).toBe(2000)
    expect(tags.title).toBe('Song')
    expect(tags.artist).toBe('Artist')
    expect(tags.album).toBe('Album')
    expect(tags.trackNumber).toBe(4)
    expect(tags.genre).toBe('Rock')
    expect(tags.cover?.mime).toBe('image/png')
  })
})
