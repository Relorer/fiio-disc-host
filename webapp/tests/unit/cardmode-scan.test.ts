/**
 * The pure half of the card-mode scan: manifest filtering and signatures,
 * path handling, sidecar picking, lyrics decoding and the record mapping
 * (including the title fallback the spec requires).
 */
import { describe, expect, it } from 'vitest'

import {
  basename,
  cardPathFromUrl,
  coverKey,
  coverSidecars,
  decodeLyricsBytes,
  encodeCardPath,
  fileKey,
  fileStem,
  isSharedCoverSidecar,
  lyricsSidecarPath,
  manifestSignature,
  pickCoverSidecar,
  playableEntries,
  trackFromScan,
  type CoverDirEntry,
  type Manifest,
  type ManifestEntry,
  type ScannedFile,
} from '../../src/cardmode/scan'

function entry(path: string, overrides: Partial<ManifestEntry> = {}): ManifestEntry {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return { name, path, is_dir: 0, size: 1000, mtime: 1_790_000_000, ...overrides }
}

function file(overrides: Partial<ScannedFile> = {}): ScannedFile {
  return {
    format: 'flac',
    title: null,
    artist: null,
    album: null,
    genre: null,
    track: null,
    year: null,
    durationMs: null,
    sampleRate: null,
    bitDepth: null,
    channels: null,
    bitRate: null,
    lyrics: null,
    hasCover: false,
    ...overrides,
  }
}

describe('cardmode manifest filtering', () => {
  it('keeps playable audio only, sorted by path', () => {
    const manifest: Manifest = {
      root: '/',
      truncated: false,
      entries: [
        entry('/Music/notes.txt'),
        entry('/Music/cover.jpg'),
        entry('/Music/Album/Z - last.flac'),
        entry('/Music', { is_dir: 1 }),
        entry('/Music/Album/A - first.mp3'),
        entry('/Music/Album/broken.xyz'),
        entry('/Music/Album/cue.cue'),
        entry('/Music/Album/song.m4a'),
        entry('/Music/Album/loop.ogg'),
        entry('/Music/Album/voice.opus'),
        entry('/Music/Album/tone.wav'),
        entry('/Music/Album/ring.aac'),
      ],
    }
    const kept = playableEntries(manifest)
    expect(kept.map((item) => item.path)).toEqual([
      '/Music/Album/A - first.mp3',
      '/Music/Album/Z - last.flac',
      '/Music/Album/loop.ogg',
      '/Music/Album/ring.aac',
      '/Music/Album/song.m4a',
      '/Music/Album/tone.wav',
      '/Music/Album/voice.opus',
    ])
  })

  it('changes the signature when the count or an mtime changes', () => {
    const base = [entry('/a.mp3', { mtime: 100 }), entry('/b.mp3', { mtime: 200 })]
    expect(manifestSignature(base)).toBe('2:200')
    expect(manifestSignature([...base, entry('/c.mp3', { mtime: 50 })])).not.toBe(manifestSignature(base))
    expect(manifestSignature([entry('/a.mp3', { mtime: 999 }), entry('/b.mp3', { mtime: 200 })])).not.toBe(
      manifestSignature(base),
    )
    expect(manifestSignature([])).toBe('0:0')
  })
})

describe('cardmode path helpers', () => {
  it('takes the file name and the stem', () => {
    expect(basename('/Music/A - B/01 track.flac')).toBe('01 track.flac')
    expect(fileStem('01 track.flac')).toBe('01 track')
    expect(fileStem('no-extension')).toBe('no-extension')
  })

  it('round-trips card paths through URL encoding', () => {
    const path = '/Music/Берег - Тихий океан/01 Волны (live).flac'
    expect(cardPathFromUrl(encodeCardPath(path))).toBe(path)
  })

  it('refuses malformed and relative media paths', () => {
    expect(cardPathFromUrl('/Music/%E0%D0.flac')).toBeNull()
    expect(cardPathFromUrl('relative/path')).toBeNull()
    expect(cardPathFromUrl('')).toBeNull()
  })

  it('keys the per-file caches by path|mtime|size', () => {
    expect(fileKey('/a b.flac', 100, 200)).toBe('cardmode:file:v4:/a b.flac|100|200')
    expect(coverKey('/a b.flac', 100, 200)).toBe('cardmode:cover:v3:/a b.flac|100|200')
  })
})

describe('cardmode sidecar picking', () => {
  it('lists folder covers before the track stem, in the same directory', () => {
    expect(coverSidecars('/Music/Album/01 track.flac')).toEqual([
      '/Music/Album/folder.jpg',
      '/Music/Album/folder.png',
      '/Music/Album/cover.jpg',
      '/Music/Album/cover.png',
      '/Music/Album/poster.jpg',
      '/Music/Album/poster.png',
      '/Music/Album/01 track.jpg',
      '/Music/Album/01 track.jpeg',
      '/Music/Album/01 track.png',
      '/Music/Album/01 track.webp',
    ])
  })

  it('handles a file at the root of the share', () => {
    expect(coverSidecars('/song.flac')).toEqual([
      '/folder.jpg',
      '/folder.png',
      '/cover.jpg',
      '/cover.png',
      '/poster.jpg',
      '/poster.png',
      '/song.jpg',
      '/song.jpeg',
      '/song.png',
      '/song.webp',
    ])
    expect(lyricsSidecarPath('/song.flac')).toBe('/song.lrc')
  })

  it('names the lyrics sidecar after the track stem', () => {
    expect(lyricsSidecarPath('/Music/A - B/02 track.wav')).toBe('/Music/A - B/02 track.lrc')
  })

  it('does not repeat a folder name when the track stem is cover', () => {
    expect(coverSidecars('/Music/cover.mp3')).toEqual([
      '/Music/folder.jpg',
      '/Music/folder.png',
      '/Music/cover.jpg',
      '/Music/cover.png',
      '/Music/poster.jpg',
      '/Music/poster.png',
      '/Music/cover.jpeg',
      '/Music/cover.webp',
    ])
  })
})

describe('cardmode sidecar resolution', () => {
  const dirEntry = (path: string): CoverDirEntry => ({ name: basename(path), path, is_dir: 0 })

  it('picks the first existing extension case-insensitively with its exact path', () => {
    const entries = [
      dirEntry('/Music/Album/Folder.PNG'),
      dirEntry('/Music/Album/Track.FLAC'),
      dirEntry('/Music/Album/Track.jpeg'),
      dirEntry('/Music/Album/Track.webp'),
    ]
    expect(pickCoverSidecar('/Music/Album/Track.flac', entries)).toEqual({
      path: '/Music/Album/Folder.PNG',
      shared: true,
    })
    expect(pickCoverSidecar('/Music/Album/Track.flac', entries.slice(1))).toEqual({
      path: '/Music/Album/Track.jpeg',
      shared: false,
    })
  })

  it('marks folder/cover/poster covers shared, including a track named cover.mp3', () => {
    const entries = [dirEntry('/Music/cover.mp3'), dirEntry('/Music/cover.jpg'), dirEntry('/Music/other.flac')]
    expect(pickCoverSidecar('/Music/cover.mp3', entries)).toEqual({ path: '/Music/cover.jpg', shared: true })
    expect(pickCoverSidecar('/Music/other.flac', entries)).toEqual({ path: '/Music/cover.jpg', shared: true })
  })

  it('marks a stem cover shared when two audio files carry the same stem', () => {
    const entries = [
      dirEntry('/Music/Track.flac'),
      dirEntry('/Music/Track.mp3'),
      dirEntry('/Music/Track.jpg'),
      dirEntry('/Music/Solo.flac'),
      dirEntry('/Music/Solo.jpg'),
    ]
    expect(pickCoverSidecar('/Music/Track.flac', entries)).toEqual({ path: '/Music/Track.jpg', shared: true })
    expect(pickCoverSidecar('/Music/Solo.flac', entries)).toEqual({ path: '/Music/Solo.jpg', shared: false })
  })

  it('treats an unknown owner as shared so a delete is refused', () => {
    expect(isSharedCoverSidecar('/Music/song.jpg', '/Music/song.mp3', [])).toBe(true)
    expect(isSharedCoverSidecar('/Music/song.jpg', '/Music/song.mp3', ['/Music/other.flac'])).toBe(true)
    expect(isSharedCoverSidecar('/Music/song.jpg', '/Music/song.mp3', ['/Music/song.mp3'])).toBe(false)
  })
})

describe('cardmode lyrics decoding', () => {
  it('decodes plain UTF-8 and strips the BOM', () => {
    expect(decodeLyricsBytes(new TextEncoder().encode('[00:01.00]hello\n'))).toBe('[00:01.00]hello\n')
    const bommed = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('привет')])
    expect(decodeLyricsBytes(bommed)).toBe('привет')
  })

  it('falls back to windows-1251 for legacy bytes', () => {
    // 0xE0 0xB0 is "а°" in windows-1251 (0xE0 is the Cyrillic а) and an
    // invalid UTF-8 sequence, so the decoder must take the legacy path.
    expect(decodeLyricsBytes(Uint8Array.from([0xe0, 0xb0]))).toBe('а°')
  })
})

describe('cardmode record mapping', () => {
  it('falls back to the file-name stem for an untagged file', () => {
    const track = trackFromScan(entry('/Music/tone.wav'), file({ format: 'wav' }))
    expect(track.title).toBe('tone')
    expect(track.name).toBe('tone.wav')
    expect(track.addTime).toBe(1_790_000_000)
    expect(track.size).toBe(1000)
  })

  it('keeps a parsed title and trims blanks into the fallback', () => {
    expect(trackFromScan(entry('/a.mp3'), file({ format: 'mp3', title: 'Real Title' })).title).toBe('Real Title')
    expect(trackFromScan(entry('/a.mp3'), file({ format: 'mp3', title: '   ' })).title).toBe('a')
  })

  it('mirrors the artist into albumArtist and sets the disc with the track', () => {
    const tagged = trackFromScan(entry('/a.flac'), file({ artist: 'Someone', track: 3 }))
    expect(tagged.albumArtist).toBe('Someone')
    expect(tagged.disc).toBe(1)
    expect(tagged.track).toBe(3)
    const bare = trackFromScan(entry('/a.flac'), file())
    expect(bare.albumArtist).toBeNull()
    expect(bare.disc).toBeNull()
  })

  it('flags embedded lyrics only when there is text', () => {
    expect(trackFromScan(entry('/a.flac'), file({ lyrics: '[00:01.00]x' })).hasEmbeddedLyrics).toBe(true)
    expect(trackFromScan(entry('/a.flac'), file({ lyrics: '   ' })).hasEmbeddedLyrics).toBe(false)
    expect(trackFromScan(entry('/a.flac'), file()).hasEmbeddedLyrics).toBe(false)
  })
})
