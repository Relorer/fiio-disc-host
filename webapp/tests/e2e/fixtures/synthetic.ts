/** Synthetic media bytes for browser layout fixtures (fictional content, no card data). */

function syncsafe(value: number): Buffer {
  return Buffer.from([(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f])
}

function id3Frame(id: string, text: string): Buffer {
  const body = Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')])
  const header = Buffer.alloc(10)
  header.write(id, 0, 4, 'ascii')
  header.writeUInt32BE(body.length, 4)
  return Buffer.concat([header, body])
}

/** A short PCM WAV carrying ID3v2.3 tags in an `id3 ` RIFF chunk, as the card scanner reads. */
export function taggedWav(tags: {
  title: string
  artist: string
  album: string
  genre?: string
  track?: string
}): Buffer {
  const frames = Buffer.concat([
    id3Frame('TIT2', tags.title),
    id3Frame('TPE1', tags.artist),
    id3Frame('TALB', tags.album),
    id3Frame('TCON', tags.genre ?? 'Electronic'),
    id3Frame('TRCK', tags.track ?? '1'),
  ])
  const id3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0]), syncsafe(frames.length), frames])
  const fmtBody = Buffer.alloc(16)
  fmtBody.writeUInt16LE(1, 0)
  fmtBody.writeUInt16LE(1, 2)
  fmtBody.writeUInt32LE(8000, 4)
  fmtBody.writeUInt32LE(16000, 8)
  fmtBody.writeUInt16LE(2, 12)
  fmtBody.writeUInt16LE(16, 14)
  const fmt = Buffer.concat([Buffer.from('fmt '), Buffer.from([16, 0, 0, 0]), fmtBody])
  const id3Header = Buffer.alloc(8)
  id3Header.write('id3 ', 0, 4, 'ascii')
  id3Header.writeUInt32LE(id3.length, 4)
  const id3Chunk = Buffer.concat([id3Header, id3, id3.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)])
  const data = Buffer.alloc(1600)
  const dataHeader = Buffer.alloc(8)
  dataHeader.write('data', 0, 4, 'ascii')
  dataHeader.writeUInt32LE(data.length, 4)
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, id3Chunk, dataHeader, data])
  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 4, 'ascii')
  riff.writeUInt32LE(body.length, 4)
  return Buffer.concat([riff, body])
}
