import { expect, it } from 'vitest'
import { parseAudioTags } from '../../src/cardmode/tags'
import { tagDownload } from '../../src/lib/downloadTags'

const picture = new Uint8Array([255, 216, 255, 1, 2, 255, 217])
const tags = {
  title: 'Thunder',
  artist: 'Imagine Dragons',
  album: 'Тест',
  cover: new Blob([picture], { type: 'image/jpeg' }),
}

it('writes WAV ID3 and keeps the original PCM data', async () => {
  const bytes = new Uint8Array(48)
  const view = new DataView(bytes.buffer)
  for (const [at, value] of [
    [0, 'RIFF'],
    [8, 'WAVEfmt '],
    [36, 'data'],
  ] as const)
    bytes.set(new TextEncoder().encode(value), at)
  view.setUint32(16, 16, true)
  view.setUint32(28, 4000, true)
  view.setUint32(40, 4, true)
  bytes.set([1, 2, 3, 4], 44)
  const result = await tagDownload(new File([bytes], 'a.wav', { type: 'audio/wav' }), tags)
  const out = new Uint8Array(await result.arrayBuffer())
  expect(new DataView(out.buffer).getUint32(4, true)).toBe(out.length - 8)
  expect(out.slice(-12)).toEqual(bytes.slice(36))
  expect(parseAudioTags('wav', out, null)).toMatchObject({ ...tags, cover: { bytes: picture }, durationMs: 1 })
})

it('writes M4A metadata and moves fast-start chunk offsets with the audio', async () => {
  const bytes = new Uint8Array(49)
  const view = new DataView(bytes.buffer)
  for (const [at, name, size] of [
    [0, 'ftyp', 12],
    [12, 'moov', 28],
    [20, 'stco', 20],
    [40, 'mdat', 9],
  ] as const) {
    view.setUint32(at, size)
    bytes.set(new TextEncoder().encode(name), at + 4)
  }
  view.setUint32(32, 1)
  view.setUint32(36, 48)
  bytes[48] = 42
  const result = await tagDownload(new File([bytes], 'a.m4a', { type: 'audio/mp4' }), tags)
  const out = new Uint8Array(await result.arrayBuffer())
  const at = String.fromCharCode(...out).indexOf('stco')
  expect(new DataView(out.buffer).getUint32(at + 12)).toBe(out.length - 1)
  expect(out.at(-1)).toBe(42)
  expect(parseAudioTags('mp4', out, null)).toMatchObject({ ...tags, cover: { bytes: picture } })
})
import { musicMetadata } from '../../src/lib/invidious'

it('separates artist and title without using the VEVO channel as the artist', () => {
  expect(musicMetadata({ title: 'Imagine Dragons - Thunder', author: 'ImagineDragonsVEVO' })).toEqual({
    title: 'Thunder',
    artist: 'Imagine Dragons',
    album: '',
  })
})
it('reads the release from a generated description and prefers explicit credits', () => {
  const data = { description: 'Provided to YouTube by Label\n\nThunder · Imagine Dragons\n\nEvolve\n\n℗ 2017' }
  expect(musicMetadata(data)).toEqual({ title: 'Thunder', artist: 'Imagine Dragons', album: 'Evolve' })
  expect(musicMetadata({ ...data, musicTracks: [{ artist: 'A', album: 'B' }] })).toMatchObject({
    artist: 'A',
    album: 'B',
  })
})
