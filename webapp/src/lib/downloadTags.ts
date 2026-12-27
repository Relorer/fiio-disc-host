/** Tag browser-generated PCM WAV and YouTube AAC without re-encoding audio. */
interface MusicTags {
  title: string
  artist: string
  album: string
  cover: Blob | null
}
const utf8 = (s: string) => new TextEncoder().encode(s)
const fourCC = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0))
function word(n: number, little = false) {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, n, little)
  return bytes
}
function chunk(name: string, body: Blob) {
  return new Blob([fourCC(name), word(body.size, true), body, new Uint8Array(body.size % 2)])
}

async function wav(file: File, t: MusicTags) {
  // The browser encoder always produces a 36-byte RIFF/fmt prefix followed by data.
  const header = new Uint8Array(await file.slice(0, 44).arrayBuffer())
  if (String.fromCharCode(...header.slice(36, 40)) !== 'data') throw new Error('Unexpected WAV header')
  const frames: Blob[] = []
  const info: BlobPart[] = ['INFO']
  function frame(id: string, value: Blob) {
    frames.push(new Blob([id, word(value.size), new Uint8Array(2), value]))
  }
  for (const [id, key, value] of [
    ['TIT2', 'INAM', t.title],
    ['TPE1', 'IART', t.artist],
    ['TALB', 'IPRD', t.album],
  ] as const) {
    if (!value) continue
    info.push(chunk(key, new Blob([value, '\0'])))
    const chars = new Uint8Array(value.length * 2)
    const view = new DataView(chars.buffer)
    for (let i = 0; i < value.length; i++) view.setUint16(i * 2, value.charCodeAt(i), true)
    frame(id, new Blob([new Uint8Array([1, 255, 254]), chars]))
  }
  if (t.cover) frame('APIC', new Blob(['\0', t.cover.type, new Uint8Array([0, 3, 0]), t.cover]))
  const body = new Blob(frames)
  const size = Uint8Array.from([21, 14, 7, 0], (shift) => (body.size >>> shift) & 127)
  const tags = new Blob([
    chunk('LIST', new Blob(info)),
    chunk('id3 ', new Blob(['ID3', new Uint8Array([3, 0, 0]), size, body])),
  ])
  return ['RIFF', word(file.size - 8 + tags.size, true), file.slice(8, 36), tags, file.slice(36)]
}

function box(id: string, ...parts: BlobPart[]) {
  const body = new Blob(parts)
  return new Blob([word(body.size + 8), fourCC(id), body])
}

async function m4a(file: File, t: MusicTags) {
  const items: Blob[] = []
  for (const [key, val] of [
    ['©nam', t.title],
    ['©ART', t.artist],
    ['©alb', t.album],
  ] as const) {
    if (val) items.push(box(key, box('data', word(1), word(0), utf8(val))))
  }
  if (t.cover) items.push(box('covr', box('data', word(t.cover.type === 'image/png' ? 14 : 13), word(0), t.cover)))
  const handler = box('hdlr', word(0), word(0), 'mdir', 'appl', new Uint8Array(9))
  const meta = box('meta', word(0), handler, box('ilst', ...items))
  // Read only box headers and moov. Leave large media payloads as File slices.
  let pos = 0
  while (pos + 8 <= file.size) {
    const head = new DataView(await file.slice(pos, pos + 8).arrayBuffer())
    const length = head.getUint32(0)
    if (length < 8 || pos + length > file.size) break
    if (head.getUint32(4) !== 0x6d6f6f76) {
      pos += length
      continue
    } // moov
    const bytes = new Uint8Array(await file.slice(pos, pos + length).arrayBuffer())
    const view = new DataView(bytes.buffer)
    const tables: number[] = []
    function children(from: number, end: number) {
      const result: Uint8Array<ArrayBuffer>[] = []
      for (let p = from; p + 8 <= end;) {
        const n = view.getUint32(p)
        if (n < 8 || p + n > end) throw new Error('Invalid MP4 box')
        const name = String.fromCharCode(...bytes.subarray(p + 4, p + 8))
        if (['trak', 'mdia', 'minf', 'stbl'].includes(name)) children(p + 8, p + n)
        if (name === 'stco' || name === 'co64') {
          const stride = name === 'stco' ? 4 : 8
          if (n < 16 || view.getUint32(p + 12) * stride > n - 16) throw new Error('Invalid chunk table')
          for (let i = 0; i < view.getUint32(p + 12); i++) tables.push(p + 16 + i * stride + stride - 4)
        }
        if (name !== 'udta' && name !== 'meta') result.push(bytes.subarray(p, p + n))
        p += n
      }
      return result
    }
    const parts = children(8, length)
    const user = box('udta', meta)
    const delta = 8 + parts.reduce((sum, b) => sum + b.length, 0) + user.size - length
    // Fast-start files store absolute sample offsets after moov.
    for (const at of tables) {
      const old = view.getUint32(at)
      if (old >= pos + length) view.setUint32(at, old + delta)
    }
    return [file.slice(0, pos), box('moov', user, ...parts), file.slice(pos + length)]
  }
  throw new Error('Missing MP4 movie header')
}

export async function tagDownload(file: File, tags: MusicTags) {
  const parts = await (file.type === 'audio/wav' ? wav : m4a)(file, tags)
  return new File(parts, file.name, { type: file.type })
}
