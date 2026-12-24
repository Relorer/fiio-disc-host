/**
 * The card-mode library scan: read the firmware's /api/manifest, parse the
 * tags of every playable file over HTTP Range requests (the first 256 KiB,
 * plus the last 1 KiB of bigger files), and cache the results in IndexedDB
 * keyed by `path|mtime|size`. A rescan only re-parses what changed: the
 * manifest signature (entry count + newest mtime) gates the whole pass.
 *
 * The pure helpers (path handling, sidecar picking, lyrics decoding, record
 * mapping) are exported so they can be unit-tested on Node.
 */
import { cacheGet, cacheSet } from '../lib/idb'
import { formatFromName, parseAudioTags, PLAYABLE, type AudioFormat } from './tags'
import type { TrackRecord } from './library'

export interface ManifestEntry {
  name: string
  path: string
  is_dir: number
  size: number
  mtime: number
}

export interface Manifest {
  root: string
  truncated: boolean
  entries: ManifestEntry[]
}

/** What the scan found for one file; the cacheable half of a TrackRecord. */
export interface ScannedFile {
  format: AudioFormat
  title: string | null
  artist: string | null
  album: string | null
  genre: string | null
  track: number | null
  year: number | null
  durationMs: number | null
  sampleRate: number | null
  bitDepth: number | null
  channels: number | null
  bitRate: number | null
  lyrics: string | null
  hasCover: boolean
}

export interface ScannedLibrary {
  tracks: TrackRecord[]
  /** Every manifest path, for the sidecar existence checks of the media routes. */
  paths: Set<string>
}

/** The head window every file gets (cardmode-spec.md). */
const HEAD_BYTES = 256 * 1024
/** The tail window of files bigger than the head (Ogg granule, ID3v1). */
const TAIL_BYTES = 1024
/** Files parsed at a time. */
const CONCURRENCY = 8

const SIGNATURE_KEY = 'cardmode:scan:v1'

/** The per-file cache key: `path|mtime|size` under a namespaced prefix. */
export function fileKey(path: string, mtime: number, size: number): string {
  return `cardmode:file:${path}|${mtime}|${size}`
}

/** The embedded-cover key: the Blob alone, beside the parsed record. */
export function coverKey(path: string, mtime: number, size: number): string {
  return `cardmode:cover:${path}|${mtime}|${size}`
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The file name without its extension: the title fallback and sidecar stem. */
export function fileStem(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

/** The manifest's playable files, in PATH order (the stable library order). */
export function playableEntries(manifest: Manifest): ManifestEntry[] {
  return manifest.entries
    .filter((entry) => {
      if (entry.is_dir) return false
      const format = formatFromName(entry.name)
      return format !== null && PLAYABLE.has(format)
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/**
 * What decides whether a rescan is needed: the entry count plus the newest
 * mtime (a superset of the spec's "last mtime"; depth-first order makes the
 * literal last entry a weak signal).
 */
export function manifestSignature(entries: readonly ManifestEntry[]): string {
  let newest = 0
  for (const entry of entries) if (entry.mtime > newest) newest = entry.mtime
  return `${entries.length}:${newest}`
}

/** A card path as /files URL path segments (each component percent-encoded). */
export function encodeCardPath(path: string): string {
  return path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
}

/**
 * The absolute card path behind /api/media/<route>/<encoded path>. Each
 * segment is decoded (the client encodes component by component); a malformed
 * escape is null, which the media routes answer as a refused path (403).
 */
export function cardPathFromUrl(encoded: string): string | null {
  if (!encoded.startsWith('/')) return null
  try {
    return encoded
      .split('/')
      .map((part) => decodeURIComponent(part))
      .join('/')
  } catch {
    return null
  }
}

/**
 * The cover files a track may carry beside itself, in lookup order: the
 * folder covers first, then the track's own stem. Absolute card paths.
 */
export function coverSidecars(path: string): string[] {
  const dir = path.slice(0, path.lastIndexOf('/') + 1)
  const stem = fileStem(basename(path))
  const names = [
    'folder.jpg',
    'folder.png',
    'cover.jpg',
    'cover.png',
    'poster.jpg',
    'poster.png',
    `${stem}.jpg`,
    `${stem}.jpeg`,
    `${stem}.png`,
    `${stem}.webp`,
  ]
  return names.map((name) => `${dir}${name}`)
}

/** The lyrics file a track may carry beside itself: <stem>.lrc. */
export function lyricsSidecarPath(path: string): string {
  const dir = path.slice(0, path.lastIndexOf('/') + 1)
  return `${dir}${fileStem(basename(path))}.lrc`
}

/**
 * Lyrics bytes as text: a UTF-8 BOM is stripped, the body must be valid
 * UTF-8, else the legacy encoding the collection most likely uses
 * (windows-1251). Same rule the client applies to whatever we answer
 * (decodeLyrics in src/gateway/media.ts), done here so the SW answers clean
 * UTF-8.
 */
export function decodeLyricsBytes(bytes: Uint8Array): string {
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    return new TextDecoder('windows-1251').decode(body)
  }
}

/** The library record of one manifest entry plus its parsed file. */
export function trackFromScan(entry: ManifestEntry, file: ScannedFile): TrackRecord {
  const name = basename(entry.path)
  const title = file.title !== null && file.title.trim() !== '' ? file.title : fileStem(name)
  return {
    id: 0,
    path: entry.path,
    name,
    title,
    artist: file.artist,
    album: file.album,
    // Stock keeps one artist string for both roles.
    albumArtist: file.artist,
    genre: file.genre,
    disc: file.track !== null ? 1 : null,
    track: file.track,
    durationMs: file.durationMs,
    sampleRate: file.sampleRate,
    bitDepth: file.bitDepth,
    channels: file.channels,
    bitRate: file.bitRate,
    year: file.year,
    format: file.format,
    addTime: entry.mtime,
    size: entry.size,
    mtime: entry.mtime,
    hasCover: file.hasCover,
    hasEmbeddedLyrics: file.lyrics !== null && file.lyrics.trim() !== '',
  }
}

function emptyFile(format: AudioFormat): ScannedFile {
  return {
    format,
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
  }
}

/**
 * Parse one file: the head window, the tail window when the file outgrew the
 * head, then the tags. A file that cannot be read still lands in the library
 * (title falls back to the stem), like stock lists untagged files.
 */
async function parseFile(entry: ManifestEntry, fetchImpl: typeof fetch): Promise<ScannedFile> {
  const format = formatFromName(entry.name) ?? 'other'
  const file = emptyFile(format)
  const url = `/files${encodeCardPath(entry.path)}`
  try {
    const headResponse = await fetchImpl(url, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}` } })
    if (headResponse.ok || headResponse.status === 206) {
      const head = new Uint8Array(await headResponse.arrayBuffer())
      let tail: Uint8Array | null = null
      if (entry.size > HEAD_BYTES) {
        const first = entry.size - TAIL_BYTES
        const tailResponse = await fetchImpl(url, {
          headers: { Range: `bytes=${first}-${entry.size - 1}` },
        })
        if (tailResponse.ok || tailResponse.status === 206) tail = new Uint8Array(await tailResponse.arrayBuffer())
      }
      const tags = parseAudioTags(format, head, tail)
      file.title = tags.title
      file.artist = tags.artist
      file.album = tags.album
      file.genre = tags.genre
      file.track = tags.trackNumber
      file.year = tags.year
      file.durationMs = tags.durationMs
      file.sampleRate = tags.sampleRate
      file.bitDepth = tags.bitDepth
      file.channels = tags.channels
      file.bitRate = tags.bitRate
      file.lyrics = tags.lyrics
      file.hasCover = tags.cover !== null
      if (tags.cover) {
        // The copy gives the Blob a dedicated ArrayBuffer: a BlobPart may not
        // alias a SharedArrayBuffer-backed view.
        await cacheSet(
          coverKey(entry.path, entry.mtime, entry.size),
          new Blob([new Uint8Array(tags.cover.bytes)], { type: tags.cover.mime }),
        )
      }
    }
  } catch {
    // Unreachable or unreadable: the fallback record keeps the row.
  }
  await cacheSet(fileKey(entry.path, entry.mtime, entry.size), file)
  return file
}

async function scanFile(entry: ManifestEntry, fetchImpl: typeof fetch): Promise<TrackRecord> {
  const key = fileKey(entry.path, entry.mtime, entry.size)
  const file = (await cacheGet<ScannedFile>(key)) ?? (await parseFile(entry, fetchImpl))
  return trackFromScan(entry, file)
}

interface CachedScan {
  signature: string
  tracks: TrackRecord[]
}

/**
 * One scan pass: the manifest, then every playable file (bounded concurrency,
 * per-file cache hits skip the Range fetches). Returns the track table with
 * IDs assigned in PATH order and the manifest paths for sidecar lookups.
 */
export async function scanLibrary(
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<ScannedLibrary> {
  const response = await fetchImpl('/api/manifest', { cache: 'no-store' })
  if (!response.ok) throw new Error(`Manifest read failed: HTTP ${String(response.status)}`)
  const manifest = (await response.json()) as Manifest
  const entries = playableEntries(manifest)
  const paths = new Set(manifest.entries.map((entry) => entry.path))
  const signature = manifestSignature(manifest.entries)
  const cached = await cacheGet<CachedScan>(SIGNATURE_KEY)
  if (cached && cached.signature === signature) return { tracks: cached.tracks, paths }
  const tracks: TrackRecord[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      if (index >= entries.length) return
      next = index + 1
      const entry = entries[index]
      if (!entry) return
      tracks[index] = await scanFile(entry, fetchImpl)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, worker))
  tracks.forEach((track, index) => {
    track.id = index + 1
  })
  await cacheSet(SIGNATURE_KEY, { signature, tracks })
  return { tracks, paths }
}
