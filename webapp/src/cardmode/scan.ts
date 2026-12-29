/**
 * The card-mode library scan with adaptive metadata reading:
 *
 *  - Checks GET /api/library/status first (tiny response, no TF-card walk).
 *  - Uses versioned IndexedDB snapshots (deviceId + cardId + revision) for
 *    instant stale-while-revalidate startup.
 *  - Fetches /api/manifest with If-None-Match ETag revalidation only when needed.
 *  - Optionally hydrates from the shared on-card index (/api/library/index)
 *    so a second phone/computer reuses an existing scan in one request.
 *  - Reads only 16 KiB per file initially (instead of 256 KiB + 1 KiB tail),
 *    fetching extra bytes only when the format header says metadata sits
 *    further in. Embedded cover bytes are deferred until requested.
 *  - Runs tag parsing inside a Web Worker when available, falling back to
 *    in-page parsing automatically (Node tests, restricted contexts).
 *  - Emits immediate filename-based tracks plus throttled progress batches.
 */
import { cacheGet, cacheSet } from '../lib/idb'
import { networkScheduler, RequestPriority } from './scheduler'
import { loadLibrarySnapshot, saveLibrarySnapshot, SNAPSHOT_SCHEMA_VERSION } from './snapshot'
import {
  cleanTagText,
  formatFromName,
  parseAudioTags,
  PLAYABLE,
  probeFlacMetadataPlan,
  probeId3v2Size,
  probeMp4MoovRange,
  type AudioFormat,
  type AudioTags,
  type ParseOptions,
} from './tags'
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
  deviceId?: string
  cardId?: string
  revision?: string
  tracks?: number
  truncated: boolean
  entries: ManifestEntry[]
}

export interface LibraryStatus {
  deviceId: string
  cardId: string
  revision: string
  etag: string | null
  tracks: number
  entries: number
  truncated: boolean
  cached: boolean
  dirty: boolean
  scanning: boolean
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
  deviceId?: string
  cardId?: string
  revision?: string
  etag?: string | null
}

export interface ScanProgress {
  done: number
  total: number
  /** Filename preview on the first update only. Final tags arrive in the scan result. */
  tracks?: TrackRecord[]
  paths: Set<string>
}

export interface ScanOptions {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  forceRefresh?: boolean
  manifest?: Manifest
  changedAudio?: ReadonlySet<string>
  onProgress?: (progress: ScanProgress) => void
  /** Override minimum batch interval in ms (default 300). */
  progressIntervalMs?: number
  /** Skip checking/uploading the optional shared server index (/api/library/index). */
  useSharedIndex?: boolean
}

/** Initial adaptive window: 16 KiB covers headers + text tags of most files. */
const INITIAL_BYTES = 16 * 1024
/** Upper bound when fetching an extended header (ID3v2 / FLAC / MP4 moov). */
const MAX_EXTENDED_BYTES = 256 * 1024
/** Upper bound for lazy embedded cover extraction (8 MiB, matches gateway MAX_COVER_BYTES). */
const MAX_COVER_FETCH_BYTES = 8 * 1024 * 1024
/** In-memory set of cover keys confirmed to have no embedded image. */
const missedCoverKeys = new Set<string>()
/** Tail window fetched only when a format needs ID3v1 or Ogg last granule. */
const TAIL_BYTES = 1024
const LEGACY_SIGNATURE_KEY = 'cardmode:scan:v1'

/** The per-file cache key: `path|mtime|size` under a namespaced prefix. */
export function fileKey(path: string, mtime: number, size: number): string {
  return `cardmode:file:v4:${path}|${mtime}|${size}`
}

/** The embedded-cover key: the Blob alone, beside the parsed record. */
export function coverKey(path: string, mtime: number, size: number): string {
  return `cardmode:cover:v3:${path}|${mtime}|${size}`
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
 * (windows-1251).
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
  const name = cleanTagText(basename(entry.path))
  const rawTitle = file.title !== null ? cleanTagText(file.title) : ''
  const title = rawTitle !== '' ? rawTitle : cleanTagText(fileStem(name))
  const artist = file.artist !== null ? cleanTagText(file.artist) || null : null
  const album = file.album !== null ? cleanTagText(file.album) || null : null
  const genre = file.genre !== null ? cleanTagText(file.genre) || null : null
  return {
    id: 0,
    path: entry.path,
    name,
    title,
    artist,
    album,
    albumArtist: artist,
    genre,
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

/** Instant placeholder track records derived strictly from manifest filenames. */
export function stubTracksFromEntries(entries: readonly ManifestEntry[]): TrackRecord[] {
  return entries.map((entry, index) => {
    const format = formatFromName(entry.name) ?? 'other'
    const track = trackFromScan(entry, emptyFile(format))
    track.id = index + 1
    return track
  })
}

/* ----------------------------------------------------- Off-thread Worker */

let tagWorker: Worker | null = null
let workerFailed = false
let workerSeq = 0
const workerPending = new Map<number, (tags: AudioTags) => void>()

function getTagWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null
  if (!tagWorker) {
    try {
      tagWorker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' })
      tagWorker.onmessage = (event: MessageEvent<{ id: number; tags: AudioTags }>) => {
        const resolve = workerPending.get(event.data.id)
        if (resolve) {
          workerPending.delete(event.data.id)
          resolve(event.data.tags)
        }
      }
      tagWorker.onerror = () => {
        workerFailed = true
        tagWorker?.terminate()
        tagWorker = null
        workerPending.clear()
      }
    } catch {
      workerFailed = true
      return null
    }
  }
  return tagWorker
}

async function parseTagsOffThread(
  format: AudioFormat,
  head: Uint8Array,
  tail: Uint8Array | null,
  options: ParseOptions = {},
): Promise<AudioTags> {
  const worker = getTagWorker()
  if (!worker) return parseAudioTags(format, head, tail, options)
  return new Promise<AudioTags>((resolve) => {
    const id = ++workerSeq
    workerPending.set(id, resolve)
    try {
      worker.postMessage({ id, format, head, tail, options })
    } catch {
      workerPending.delete(id)
      resolve(parseAudioTags(format, head, tail, options))
    }
  })
}

/* ------------------------------------------------- Adaptive Range Reads */

async function fetchRange(
  url: string,
  start: number,
  endInclusive: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const response = await fetchImpl(url, {
    headers: { Range: `bytes=${start}-${endInclusive}` },
    signal,
  })
  if (!response.ok && response.status !== 206) return null
  return new Uint8Array(await response.arrayBuffer())
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/**
 * Adaptive metadata fetch:
 *  - Starts with 16 KiB head window.
 *  - For MP3: parses ID3v2 header first; only reads tail (ID3v1) if no title
 *    was found and the file extends past the head window.
 *  - For FLAC: walks block headers; only fetches extra non-picture blocks
 *    that sit beyond the initial 16 KiB.
 *  - For MP4/M4A: reads `moov` box by exact offset if it lies past 16 KiB.
 *  - For OGG/OPUS: reads tail (1 KiB) only when duration wasn't found in head.
 *  - Skips embedded cover payload bytes during indexing (lazy loaded later).
 */
async function parseFile(entry: ManifestEntry, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<ScannedFile> {
  const format = formatFromName(entry.name) ?? 'other'
  const file = emptyFile(format)
  const url = `/files${encodeCardPath(entry.path)}`
  try {
    const headEnd = Math.min(entry.size > 0 ? entry.size - 1 : 0, INITIAL_BYTES - 1)
    let head = await fetchRange(url, 0, headEnd, fetchImpl, signal)
    if (!head) return file

    let tail: Uint8Array | null = null
    let tags = await parseTagsOffThread(format, head, null, { skipCover: true })

    if (format === 'wav' && tags.hasCover && !tags.durationMs) {
      // Skip a large embedded picture and read just the following data header.
      const view = new DataView(head.buffer, head.byteOffset, head.length)
      let offset = 12
      while (offset + 8 <= head.length) {
        const size = view.getUint32(offset + 4, true)
        offset += 8 + size + (size & 1)
      }
      if (offset + 8 <= entry.size && view.getUint32(12) === 0x666d7420) {
        const header = await fetchRange(url, offset, offset + 7, fetchImpl, signal)
        if (header && header.length >= 8) {
          const data = new DataView(header.buffer, header.byteOffset, header.length)
          const rate = view.getUint32(28, true)
          if (rate && data.getUint32(0) === 0x64617461)
            tags.durationMs = Math.round((data.getUint32(4, true) * 1000) / rate)
        }
      }
    } else if (format === 'mp3') {
      const id3Size = probeId3v2Size(head)
      // If ID3v2 extends past the 16 KiB head window and ANY core text tag is still
      // missing (e.g. a podcast APIC cover sits before TPE1/TALB/TCON), jump to the
      // remainder of the tag when reasonable, or skip past oversized APIC frames.
      const missingCore = !tags.title || !tags.artist || !tags.album || !tags.genre || !tags.hasCover
      if (id3Size > head.length && missingCore && entry.size > head.length) {
        if (id3Size <= MAX_EXTENDED_BYTES) {
          const wantEnd = Math.min(entry.size - 1, id3Size + 4096)
          const more = await fetchRange(url, head.length, wantEnd, fetchImpl, signal)
          if (more) {
            head = concatBytes(head, more)
            tags = await parseTagsOffThread(format, head, null, { skipCover: true })
          }
        } else {
          // Oversized ID3v2 (> 256 KiB) almost always holds an embedded cover (common in podcasts).
          // Mark hasCover optimistically so lazy fetchEmbeddedCover() extracts it on demand.
          tags.hasCover = true
          // Inspect the tail of the tag (last 16 KiB) where players commonly place text frames.
          const probeStart = Math.max(head.length, id3Size - INITIAL_BYTES)
          const probeEnd = Math.min(entry.size - 1, id3Size + 4096)
          if (probeEnd > probeStart) {
            const after = await fetchRange(url, probeStart, probeEnd, fetchImpl, signal)
            if (after) {
              const dv = new DataView(after.buffer, after.byteOffset, after.byteLength)
              const txt = (pos: number, len: number) => String.fromCharCode(...after.subarray(pos, pos + len))
              // Scan aligned frame headers near the end of the tag.
              for (let pos = 0; pos + 10 <= after.length; ++pos) {
                const id = txt(pos, 4)
                if (id !== 'TIT2' && id !== 'TPE1' && id !== 'TPE2' && id !== 'TALB' && id !== 'TCON') continue
                const fsize = dv.getUint32(pos + 4)
                if (fsize <= 0 || fsize > 4096 || pos + 10 + fsize > after.length) continue
                const synthetic = new Uint8Array(10 + 10 + fsize)
                synthetic.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0], 0)
                const total = 10 + fsize
                synthetic[6] = (total >> 21) & 0x7f
                synthetic[7] = (total >> 14) & 0x7f
                synthetic[8] = (total >> 7) & 0x7f
                synthetic[9] = total & 0x7f
                synthetic.set(after.subarray(pos, pos + 10 + fsize), 10)
                const extra = await parseTagsOffThread('mp3', synthetic, null, { skipCover: true })
                if (!tags.title && extra.title) tags.title = extra.title
                if (!tags.artist && extra.artist) tags.artist = extra.artist
                if (!tags.album && extra.album) tags.album = extra.album
                if (!tags.genre && extra.genre) tags.genre = extra.genre
                pos += 9 + fsize
              }
            }
          }
        }
      }
      // Only read ID3v1 tail when title or artist is still missing on a larger file.
      if ((!tags.title || !tags.artist) && entry.size > head.length) {
        tail = await fetchRange(url, Math.max(0, entry.size - TAIL_BYTES), entry.size - 1, fetchImpl, signal)
        if (tail) {
          const withTail = await parseTagsOffThread(format, head, tail, { skipCover: true })
          if (!tags.title && withTail.title) tags.title = withTail.title
          if (!tags.artist && withTail.artist) tags.artist = withTail.artist
          if (!tags.album && withTail.album) tags.album = withTail.album
          if (!tags.genre && withTail.genre) tags.genre = withTail.genre
          if (tags.year === null && withTail.year !== null) tags.year = withTail.year
        }
      }
    } else if (format === 'flac') {
      const plan = probeFlacMetadataPlan(head)
      if (plan.hasPicture) tags.hasCover = true
      // Only fetch further metadata blocks if Vorbis comments or STREAMINFO were missing.
      if ((!tags.title || !tags.durationMs) && plan.nextHeaderOffset !== null && plan.nextHeaderOffset < entry.size) {
        let cursor = plan.nextHeaderOffset
        let attempts = 0
        while (cursor < entry.size && attempts < 4 && (!tags.title || !tags.durationMs)) {
          attempts++
          const blockHdr = await fetchRange(url, cursor, Math.min(entry.size - 1, cursor + 3), fetchImpl, signal)
          if (!blockHdr || blockHdr.length < 4) break
          const isLast = ((blockHdr[0] ?? 0) & 0x80) !== 0
          const type = (blockHdr[0] ?? 0) & 0x7f
          const size = ((blockHdr[1] ?? 0) << 16) | ((blockHdr[2] ?? 0) << 8) | (blockHdr[3] ?? 0)
          if (type === 6) {
            tags.hasCover = true
          } else if (type === 4 && size > 0 && size <= MAX_EXTENDED_BYTES) {
            const commentEnd = Math.min(entry.size - 1, cursor + 3 + size)
            const body = await fetchRange(url, cursor, commentEnd, fetchImpl, signal)
            if (body) {
              // Build a minimal synthetic FLAC chunk with fLaC + block header/body to reuse parseFlac.
              const synthetic = new Uint8Array(4 + body.length)
              synthetic.set([0x66, 0x4c, 0x61, 0x43], 0)
              synthetic.set(body, 4)
              synthetic[4] = (synthetic[4] ?? 0) | 0x80
              // Keep STREAMINFO from initial parse; merge comment tags.
              const extra = await parseTagsOffThread('flac', synthetic, null, { skipCover: true })
              tags.title = extra.title ?? tags.title
              tags.artist = extra.artist ?? tags.artist
              tags.album = extra.album ?? tags.album
              tags.genre = extra.genre ?? tags.genre
              tags.trackNumber = extra.trackNumber ?? tags.trackNumber
              tags.year = extra.year ?? tags.year
              tags.lyrics = extra.lyrics ?? tags.lyrics
            }
          }
          if (isLast) break
          cursor += 4 + size
        }
      }
    } else if (format === 'mp4') {
      const moov = probeMp4MoovRange(head)
      if (moov && moov.offset + moov.size > head.length && entry.size > head.length) {
        const wantEnd = Math.min(entry.size - 1, moov.offset + Math.min(moov.size, MAX_EXTENDED_BYTES) - 1)
        const moovBytes = await fetchRange(url, moov.offset, wantEnd, fetchImpl, signal)
        if (moovBytes)
          tags = await parseTagsOffThread(format, moovBytes, null, {
            skipCover: true,
          })
      } else if (!moov && entry.size > head.length) {
        // Non-faststart M4A: walk top-level box headers to find moov cheaply.
        let cursor = 0
        let hops = 0
        while (cursor + 8 <= entry.size && hops < 8) {
          hops++
          const hdr =
            cursor + 8 <= head.length
              ? head.subarray(cursor, cursor + 8)
              : await fetchRange(url, cursor, cursor + 7, fetchImpl, signal)
          if (!hdr || hdr.length < 8) break
          const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength)
          const size = dv.getUint32(0)
          const name = String.fromCharCode(hdr[4] ?? 0, hdr[5] ?? 0, hdr[6] ?? 0, hdr[7] ?? 0)
          if (size < 8) break
          if (name === 'moov') {
            const readSize = Math.min(size, MAX_EXTENDED_BYTES)
            const moovBytes = await fetchRange(
              url,
              cursor,
              Math.min(entry.size - 1, cursor + readSize - 1),
              fetchImpl,
              signal,
            )
            if (moovBytes) {
              tags = await parseTagsOffThread(format, moovBytes, null, { skipCover: true })
            }
            break
          }
          cursor += size
        }
      }
    } else if ((format === 'ogg' || format === 'opus') && !tags.durationMs && entry.size > head.length) {
      // Ogg/Opus stores duration in the last page granule position.
      tail = await fetchRange(url, Math.max(0, entry.size - TAIL_BYTES), entry.size - 1, fetchImpl, signal)
      if (tail) tags = await parseTagsOffThread(format, head, tail, { skipCover: true })
    }

    file.title = tags.title
    file.artist = tags.artist
    file.album = tags.album
    file.genre = tags.genre
    file.track = tags.trackNumber
    file.year = tags.year
    file.durationMs = tags.durationMs
    if (file.durationMs === null && tags.bitRate && tags.bitRate > 0 && entry.size > 0) {
      const headerOffset = format === 'mp3' ? Math.min(entry.size, probeId3v2Size(head)) : 0
      const audioBytes = Math.max(0, entry.size - headerOffset)
      if (audioBytes > 0) file.durationMs = Math.round((audioBytes * 8 * 1000) / tags.bitRate)
    }
    file.sampleRate = tags.sampleRate
    file.bitDepth = tags.bitDepth
    file.channels = tags.channels
    file.bitRate = tags.bitRate
    file.lyrics = tags.lyrics
    file.hasCover = Boolean(tags.hasCover || tags.cover)
  } catch {
    // A transient failure must not permanently cache an empty tag record.
    return file
  }
  if (!signal?.aborted) await cacheSet(fileKey(entry.path, entry.mtime, entry.size), file)
  return file
}

/**
 * Lazy on-demand embedded cover extraction: called only when a cover is
 * actually requested for display and not yet cached in IndexedDB.
 */
export async function fetchEmbeddedCover(
  track: Pick<TrackRecord, 'path' | 'mtime' | 'size' | 'format'>,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  signal?: AbortSignal,
): Promise<Blob | null> {
  const key = coverKey(track.path, track.mtime, track.size)
  if (missedCoverKeys.has(key)) return null
  const cached = await cacheGet<Blob>(key)
  if (cached) return cached
  const url = `/files${encodeCardPath(track.path)}`
  const maxBytes = Math.min(track.size, MAX_COVER_FETCH_BYTES)
  if (maxBytes <= 0) return null
  try {
    const head = await fetchRange(url, 0, Math.min(maxBytes - 1, MAX_EXTENDED_BYTES - 1), fetchImpl, signal)
    if (!head) return null
    let tags = parseAudioTags(track.format as AudioFormat, head, null, { skipCover: false })
    if (!tags.cover && track.size > head.length) {
      let end = Math.min(maxBytes, MAX_COVER_FETCH_BYTES)
      if (track.format === 'mp3') {
        const id3Size = probeId3v2Size(head)
        if (id3Size > head.length) end = Math.min(maxBytes, id3Size)
      }
      if (end > head.length) {
        const rest = await fetchRange(url, head.length, end - 1, fetchImpl, signal)
        if (rest)
          tags = parseAudioTags(track.format as AudioFormat, concatBytes(head, rest), null, { skipCover: false })
      }
    }
    if (!tags.cover) {
      missedCoverKeys.add(key)
      return null
    }
    let blob = new Blob([new Uint8Array(tags.cover.bytes)], { type: tags.cover.mime })
    blob = await normalizeCoverBlob(blob)
    await cacheSet(key, blob)
    return blob
  } catch {
    return null
  }
}

/**
 * Normalize extracted cover art into a compact browser-friendly JPEG preview
 * when the original is not JPEG/PNG (e.g. BMP/GIF/WebP) or exceeds 512px/400KB.
 */
async function normalizeCoverBlob(blob: Blob): Promise<Blob> {
  const needsTranscode = (blob.type !== 'image/jpeg' && blob.type !== 'image/png') || blob.size > 400 * 1024
  if (!needsTranscode || typeof createImageBitmap !== 'function' || typeof document === 'undefined') return blob
  try {
    const bitmap = await createImageBitmap(blob)
    const maxDim = 512
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      bitmap.close()
      return blob
    }
    ctx.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88))
    return jpeg && jpeg.size > 0 ? jpeg : blob
  } catch {
    return blob
  }
}

async function scanFile(entry: ManifestEntry, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<TrackRecord> {
  const key = fileKey(entry.path, entry.mtime, entry.size)
  const cached = await cacheGet<ScannedFile>(key)
  const file =
    cached ??
    (await networkScheduler.schedule(RequestPriority.BackgroundScan, () => parseFile(entry, fetchImpl, signal), signal))
  return trackFromScan(entry, file)
}

/* ------------------------------------------- Status & Shared Index API */

export async function fetchLibraryStatus(
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  signal?: AbortSignal,
): Promise<LibraryStatus | null> {
  try {
    const response = await fetchImpl('/api/library/status', { cache: 'no-store', signal })
    if (!response.ok) return null
    return (await response.json()) as LibraryStatus
  } catch {
    return null
  }
}

interface SharedIndexPayload {
  schemaVersion: number
  cardId: string
  revision: string
  tracks: TrackRecord[]
}

async function tryLoadSharedIndex(
  cardId: string,
  revision: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<TrackRecord[] | null> {
  try {
    const response = await fetchImpl('/api/library/index', { cache: 'no-cache', signal })
    if (!response.ok) return null
    const data = (await response.json()) as SharedIndexPayload
    if (
      data.schemaVersion === SNAPSHOT_SCHEMA_VERSION &&
      data.cardId === cardId &&
      data.revision === revision &&
      Array.isArray(data.tracks)
    ) {
      return data.tracks
    }
    return null
  } catch {
    return null
  }
}

async function trySaveSharedIndex(
  cardId: string,
  revision: string,
  tracks: TrackRecord[],
  fetchImpl: typeof fetch,
): Promise<void> {
  try {
    const payload: SharedIndexPayload = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      cardId,
      revision,
      tracks,
    }
    const body = JSON.stringify(payload)
    // Skip uploading huge payloads automatically.
    if (body.length > 8 * 1024 * 1024) return
    await fetchImpl('/api/library/index', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
  } catch {
    // Best-effort: read-only cards or older servers simply ignore it.
  }
}

interface CachedScan {
  signature: string
  tracks: TrackRecord[]
}

/**
 * One scan pass with SWR snapshot check, ETag revalidation, optional shared
 * index hydration, adaptive range reading, and progressive batched updates.
 */
export async function scanLibrary(
  fetchImplOrOptions: typeof fetch | ScanOptions = (input, init) => fetch(input, init),
): Promise<ScannedLibrary> {
  const options: ScanOptions =
    typeof fetchImplOrOptions === 'function' ? { fetchImpl: fetchImplOrOptions } : fetchImplOrOptions
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init))
  const { signal, forceRefresh = false, onProgress, progressIntervalMs = 300, useSharedIndex = true } = options

  const snapshot = forceRefresh && !options.changedAudio ? null : await loadLibrarySnapshot()
  const status = options.manifest ? null : await fetchLibraryStatus(fetchImpl, signal)

  // Fast path: status endpoint confirms our IndexedDB snapshot is up to date (zero manifest walk!).
  if (
    !forceRefresh &&
    snapshot &&
    status &&
    !status.dirty &&
    status.revision !== '0' &&
    snapshot.deviceId === status.deviceId &&
    snapshot.cardId === status.cardId &&
    snapshot.revision === status.revision &&
    snapshot.tracks.length > 0
  ) {
    return {
      tracks: snapshot.tracks,
      paths: new Set(snapshot.paths),
      deviceId: snapshot.deviceId,
      cardId: snapshot.cardId,
      revision: snapshot.revision,
      etag: snapshot.etag,
    }
  }

  // Fetch /api/manifest with ETag conditional revalidation.
  const headers: Record<string, string> = {}
  if (!forceRefresh && snapshot?.etag) headers['If-None-Match'] = snapshot.etag
  const manifestUrl = forceRefresh ? '/api/manifest?refresh=1' : '/api/manifest'
  const response = options.manifest ? null : await fetchImpl(manifestUrl, { cache: 'no-cache', headers, signal })

  if (response?.status === 304 && snapshot) {
    return {
      tracks: snapshot.tracks,
      paths: new Set(snapshot.paths),
      deviceId: snapshot.deviceId,
      cardId: snapshot.cardId,
      revision: snapshot.revision,
      etag: snapshot.etag,
    }
  }
  if (response && !response.ok) throw new Error(`Manifest read failed: HTTP ${String(response.status)}`)

  const manifest = options.manifest ?? ((await response?.json()) as Manifest)
  const entries = playableEntries(manifest)
  const paths = new Set(manifest.entries.map((entry) => entry.path))
  const signature = manifestSignature(manifest.entries)
  const deviceId = manifest.deviceId ?? status?.deviceId ?? ''
  const cardId = manifest.cardId ?? status?.cardId ?? ''
  const revision = manifest.revision ?? status?.revision ?? signature
  const etag = response?.headers.get('ETag') ?? status?.etag ?? null

  // Same count and newest mtime do not rule out renames or replacements.
  const matches = (rows: TrackRecord[]) =>
    rows.length === entries.length &&
    rows.every((row, i) => {
      const entry = entries[i]
      return entry && row.path === entry.path && row.size === entry.size && row.mtime === entry.mtime
    })
  if (
    !forceRefresh &&
    snapshot &&
    snapshot.signature === signature &&
    snapshot.cardId === cardId &&
    snapshot.deviceId === deviceId &&
    matches(snapshot.tracks)
  ) {
    await saveLibrarySnapshot({
      ...snapshot,
      paths: [...paths],
      deviceId,
      cardId,
      revision,
      etag,
      updatedAt: Date.now(),
    })
    return { tracks: snapshot.tracks, paths, deviceId, cardId, revision, etag }
  }
  if (!forceRefresh && !snapshot) {
    const legacy = await cacheGet<CachedScan>(LEGACY_SIGNATURE_KEY)
    if (legacy && legacy.signature === signature && matches(legacy.tracks)) {
      await saveLibrarySnapshot({
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        deviceId,
        cardId,
        revision,
        etag,
        signature,
        updatedAt: Date.now(),
        tracks: legacy.tracks,
        paths: [...paths],
      })
      return { tracks: legacy.tracks, paths, deviceId, cardId, revision, etag }
    }
  }

  // Optional shared server index: reuse another device's completed scan in one request.
  if (useSharedIndex && !forceRefresh && cardId && revision) {
    const shared = await tryLoadSharedIndex(cardId, revision, fetchImpl, signal)
    if (shared && matches(shared)) {
      await saveLibrarySnapshot({
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        deviceId,
        cardId,
        revision,
        etag,
        signature,
        updatedAt: Date.now(),
        tracks: shared,
        paths: [...paths],
      })
      return { tracks: shared, paths, deviceId, cardId, revision, etag }
    }
  }

  // Emit instant filename-based tracks so the UI is usable immediately!
  const previous =
    options.changedAudio && snapshot?.cardId === cardId && snapshot.deviceId === deviceId
      ? new Map(snapshot.tracks.map((track) => [track.path, track]))
      : undefined
  const tracks = stubTracksFromEntries(entries)
  if (onProgress && entries.length > 0) {
    onProgress({ done: 0, total: entries.length, tracks: [...tracks], paths })
  }

  let next = 0
  let done = 0
  let lastEmit = Date.now()
  const workerCount = Math.max(1, Math.min(networkScheduler.concurrency || 2, entries.length))

  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) return
      const index = next
      if (index >= entries.length) return
      next = index + 1
      const entry = entries[index]
      if (!entry) return
      const prior = previous?.get(entry.path)
      if (options.changedAudio?.has(entry.path)) {
        const file = await networkScheduler.schedule(
          RequestPriority.BackgroundScan,
          () => parseFile(entry, fetchImpl, signal),
          signal,
        )
        tracks[index] = { ...trackFromScan(entry, file), id: index + 1 }
      } else if (prior && prior.mtime === entry.mtime && prior.size === entry.size) {
        tracks[index] = { ...prior, id: index + 1 }
      } else {
        tracks[index] = { ...(await scanFile(entry, fetchImpl, signal)), id: index + 1 }
      }
      done++
      if (onProgress && (done === entries.length || Date.now() - lastEmit >= progressIntervalMs)) {
        lastEmit = Date.now()
        onProgress({ done, total: entries.length, paths })
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, worker))
  if (signal?.aborted) {
    return { tracks, paths, deviceId, cardId, revision, etag }
  }

  await saveLibrarySnapshot({
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    deviceId,
    cardId,
    revision,
    etag,
    signature,
    updatedAt: Date.now(),
    tracks,
    paths: [...paths],
  })
  await cacheSet(LEGACY_SIGNATURE_KEY, { signature, tracks })

  // Best-effort upload to shared card index when a real card/revision is present.
  if (!signal?.aborted && useSharedIndex && cardId && revision && entries.length > 0) {
    void trySaveSharedIndex(cardId, revision, tracks, fetchImpl)
  }

  return { tracks, paths, deviceId, cardId, revision, etag }
}
