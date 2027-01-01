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
import { readHostFolder, type HostListing } from '../lib/hostFolderRead'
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
  signature?: string
  /** All manifest entries when known, retained for incremental updates. */
  entries?: ManifestEntry[]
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
 * A stem such as "cover" can repeat a folder name; the first occurrence wins.
 */
export function coverSidecars(path: string): string[] {
  const dir = path.slice(0, path.lastIndexOf('/') + 1)
  const stem = fileStem(basename(path))
  const names = [
    ...new Set([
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
    ]),
  ]
  return names.map((name) => `${dir}${name}`)
}

/** One child of a track's folder, as a manifest or directory listing gives it. */
export interface CoverDirEntry {
  name: string
  path: string
  is_dir: number
}

/** Names that describe the folder's own cover, shared by every track in it. */
const SHARED_COVER_STEMS = new Set(['folder', 'cover', 'poster'])

function trackFolder(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1)
}

/**
 * Whether deleting this sidecar would take away a cover other tracks rely on.
 * folder/cover/poster belong to the folder; a stem cover is shared when
 * another playable audio file in the same folder has the same stem. When the
 * owner cannot be established (the track itself is not in the listing), the
 * cover is treated as shared so a DELETE is refused.
 */
export function isSharedCoverSidecar(sidecarPath: string, trackPath: string, audioPaths: readonly string[]): boolean {
  const stem = fileStem(basename(sidecarPath)).toLowerCase()
  if (SHARED_COVER_STEMS.has(stem)) return true
  const dir = trackFolder(sidecarPath).toLowerCase()
  const target = trackPath.toLowerCase()
  let owners = 0
  let hasTarget = false
  for (const audioPath of audioPaths) {
    const name = basename(audioPath)
    const format = formatFromName(name)
    if (!format || !PLAYABLE.has(format)) continue
    if (trackFolder(audioPath).toLowerCase() !== dir) continue
    if (fileStem(name).toLowerCase() !== stem) continue
    owners++
    if (audioPath.toLowerCase() === target) hasTarget = true
    if (owners > 1) return true
  }
  return !hasTarget
}

export interface ResolvedSidecar {
  /** The exact path from the listing, keeping its on-card case. */
  path: string
  shared: boolean
}

/**
 * Pick the first sidecar that exists beside a track. Comparison is
 * case-insensitive (FAT names are), but the returned path is the listing's
 * own spelling. Entries may be the whole card's files or one fresh listing;
 * only children of the track's folder are considered.
 */
export function pickCoverSidecar(path: string, entries: readonly CoverDirEntry[]): ResolvedSidecar | null {
  const dir = trackFolder(path)
  const dirLower = dir.toLowerCase()
  const byLower = new Map<string, CoverDirEntry[]>()
  const audioPaths: string[] = []
  for (const entry of entries) {
    if (entry.is_dir) continue
    if (trackFolder(entry.path).toLowerCase() !== dirLower) continue
    const key = entry.name.toLowerCase()
    const list = byLower.get(key)
    if (list) list.push(entry)
    else byLower.set(key, [entry])
    const format = formatFromName(entry.name)
    if (format && PLAYABLE.has(format)) audioPaths.push(entry.path)
  }
  for (const candidate of coverSidecars(path)) {
    const name = basename(candidate)
    const matches = byLower.get(name.toLowerCase())
    const first = matches?.[0]
    if (!matches || !first) continue
    const picked = matches.find((entry) => entry.name === name) ?? first
    return { path: picked.path, shared: isSharedCoverSidecar(picked.path, path, audioPaths) }
  }
  return null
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
interface ParseFileOptions {
  prefetchedHead?: Uint8Array
  prefetchedSize?: number
  cache?: boolean
}

interface ParsedFileResult {
  file: ScannedFile
  error: string | null
}

async function parseFileDetailed(
  inputEntry: ManifestEntry,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  options: ParseFileOptions = {},
): Promise<ParsedFileResult> {
  const prefetchedHead = options.prefetchedHead
  const resolvedEntry =
    options.prefetchedSize !== undefined ? { ...inputEntry, size: options.prefetchedSize } : inputEntry

  const format = formatFromName(resolvedEntry.name) ?? 'other'
  const file = emptyFile(format)
  const url = `/files${encodeCardPath(resolvedEntry.path)}`
  try {
    let head: Uint8Array | null
    if (prefetchedHead) {
      head = prefetchedHead
    } else {
      const headEnd = Math.min(resolvedEntry.size > 0 ? resolvedEntry.size - 1 : 0, INITIAL_BYTES - 1)
      head = await fetchRange(url, 0, headEnd, fetchImpl, signal)
    }
    if (!head) return { file, error: `Could not read ${resolvedEntry.path}` }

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
      if (offset + 8 <= resolvedEntry.size && view.getUint32(12) === 0x666d7420) {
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
      if (id3Size > head.length && missingCore && resolvedEntry.size > head.length) {
        if (id3Size <= MAX_EXTENDED_BYTES) {
          const wantEnd = Math.min(resolvedEntry.size - 1, id3Size + 4096)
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
          const probeEnd = Math.min(resolvedEntry.size - 1, id3Size + 4096)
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
      if ((!tags.title || !tags.artist) && resolvedEntry.size > head.length) {
        tail = await fetchRange(
          url,
          Math.max(0, resolvedEntry.size - TAIL_BYTES),
          resolvedEntry.size - 1,
          fetchImpl,
          signal,
        )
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
      if (
        (!tags.title || !tags.durationMs) &&
        plan.nextHeaderOffset !== null &&
        plan.nextHeaderOffset < resolvedEntry.size
      ) {
        let cursor = plan.nextHeaderOffset
        let attempts = 0
        while (cursor < resolvedEntry.size && attempts < 4 && (!tags.title || !tags.durationMs)) {
          attempts++
          const blockHdr = await fetchRange(
            url,
            cursor,
            Math.min(resolvedEntry.size - 1, cursor + 3),
            fetchImpl,
            signal,
          )
          if (!blockHdr || blockHdr.length < 4) break
          const isLast = ((blockHdr[0] ?? 0) & 0x80) !== 0
          const type = (blockHdr[0] ?? 0) & 0x7f
          const size = ((blockHdr[1] ?? 0) << 16) | ((blockHdr[2] ?? 0) << 8) | (blockHdr[3] ?? 0)
          if (type === 6) {
            tags.hasCover = true
          } else if (type === 4 && size > 0 && size <= MAX_EXTENDED_BYTES) {
            const commentEnd = Math.min(resolvedEntry.size - 1, cursor + 3 + size)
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
      if (moov && moov.offset + moov.size > head.length && resolvedEntry.size > head.length) {
        const wantEnd = Math.min(resolvedEntry.size - 1, moov.offset + Math.min(moov.size, MAX_EXTENDED_BYTES) - 1)
        const moovBytes = await fetchRange(url, moov.offset, wantEnd, fetchImpl, signal)
        if (moovBytes)
          tags = await parseTagsOffThread(format, moovBytes, null, {
            skipCover: true,
          })
      } else if (!moov && resolvedEntry.size > head.length) {
        // Non-faststart M4A: walk top-level box headers to find moov cheaply.
        let cursor = 0
        let hops = 0
        while (cursor + 8 <= resolvedEntry.size && hops < 8) {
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
              Math.min(resolvedEntry.size - 1, cursor + readSize - 1),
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
    } else if ((format === 'ogg' || format === 'opus') && !tags.durationMs && resolvedEntry.size > head.length) {
      // Ogg/Opus stores duration in the last page granule position.
      tail = await fetchRange(
        url,
        Math.max(0, resolvedEntry.size - TAIL_BYTES),
        resolvedEntry.size - 1,
        fetchImpl,
        signal,
      )
      if (tail) tags = await parseTagsOffThread(format, head, tail, { skipCover: true })
    }

    file.title = tags.title
    file.artist = tags.artist
    file.album = tags.album
    file.genre = tags.genre
    file.track = tags.trackNumber
    file.year = tags.year
    file.durationMs = tags.durationMs
    if (file.durationMs === null && tags.bitRate && tags.bitRate > 0 && resolvedEntry.size > 0) {
      const headerOffset = format === 'mp3' ? Math.min(resolvedEntry.size, probeId3v2Size(head)) : 0
      const audioBytes = Math.max(0, resolvedEntry.size - headerOffset)
      if (audioBytes > 0) file.durationMs = Math.round((audioBytes * 8 * 1000) / tags.bitRate)
    }
    file.sampleRate = tags.sampleRate
    file.bitDepth = tags.bitDepth
    file.channels = tags.channels
    file.bitRate = tags.bitRate
    file.lyrics = tags.lyrics
    file.hasCover = Boolean(tags.hasCover || tags.cover)
  } catch (error) {
    // A transient failure must not permanently cache an empty tag record.
    return { file, error: error instanceof Error ? error.message : String(error) }
  }
  if (options.cache !== false && !signal?.aborted) {
    await cacheSet(fileKey(resolvedEntry.path, resolvedEntry.mtime, resolvedEntry.size), file)
  }
  return { file, error: null }
}

async function parseFile(entry: ManifestEntry, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<ScannedFile> {
  const { file } = await parseFileDetailed(entry, fetchImpl, signal)
  return file
}

export type EmbeddedLyricsRead =
  { status: 'found'; text: string; bytes: number } | { status: 'absent' } | { status: 'error'; message: string }

export interface EmbeddedLyricsInput {
  path: string
  /** Full audio file size when already known; discovered from Content-Range otherwise. */
  size?: number
  /** File mtime when known; enables the scanner tag cache. */
  mtime?: number
  format?: string
}

/**
 * Read a track's embedded lyrics through the scanner's adaptive metadata
 * parser. Unlike `hasEmbeddedLyrics` this actually looks at the tags; a read
 * or parse failure is reported as `error`, never as `absent`. The body of the
 * audio file is never read (only the same metadata windows the scan uses).
 */
export async function readEmbeddedLyrics(
  input: EmbeddedLyricsInput,
  fetchImpl: typeof fetch = (url, init) => fetch(url, init),
  signal?: AbortSignal,
): Promise<EmbeddedLyricsRead> {
  const name = basename(input.path)
  let size = input.size && input.size > 0 ? input.size : 0
  let prefetchedHead: Uint8Array | undefined
  try {
    if (!size) {
      const url = `/files${encodeCardPath(input.path)}`
      const response = await fetchImpl(url, {
        headers: { Range: `bytes=0-${INITIAL_BYTES - 1}` },
        signal,
      })
      if (!response.ok && response.status !== 206) {
        return { status: 'error', message: `Could not read ${input.path} (HTTP ${response.status})` }
      }
      prefetchedHead = new Uint8Array(await response.arrayBuffer())
      const range = response.headers.get('content-range')
      const total = range ? Number(/\/(\d+)$/.exec(range)?.[1] ?? Number.NaN) : Number.NaN
      if (Number.isFinite(total) && total > 0) size = total
      else if (response.status === 200 || !range) size = prefetchedHead.length
      if (!size) return { status: 'error', message: `Could not determine the size of ${input.path}` }
      if (prefetchedHead.length > size) prefetchedHead = prefetchedHead.subarray(0, size)
    }
    const entry: ManifestEntry = {
      name,
      path: input.path,
      is_dir: 0,
      size,
      mtime: input.mtime ?? 0,
    }
    const cached =
      input.mtime !== undefined && input.mtime > 0 && !prefetchedHead
        ? await cacheGet<ScannedFile>(fileKey(input.path, input.mtime, size))
        : undefined
    if (cached) {
      if (cached.lyrics !== null && cached.lyrics.trim() !== '') {
        return { status: 'found', text: cached.lyrics, bytes: new TextEncoder().encode(cached.lyrics).length }
      }
      return { status: 'absent' }
    }
    const parsed = await parseFileDetailed(entry, fetchImpl, signal, {
      ...(prefetchedHead ? { prefetchedHead } : {}),
      prefetchedSize: size,
      cache: input.mtime !== undefined && input.mtime > 0,
    })
    if (parsed.error) return { status: 'error', message: parsed.error }
    const text = parsed.file.lyrics
    if (text === null || text.trim() === '') return { status: 'absent' }
    return { status: 'found', text, bytes: new TextEncoder().encode(text).length }
  } catch (error) {
    if (signal?.aborted) return { status: 'error', message: 'Cancelled' }
    return { status: 'error', message: error instanceof Error ? error.message : String(error) }
  }
}
export type EmbeddedCoverResult = { state: 'present'; blob: Blob } | { state: 'absent' } | { state: 'unknown' }

/** Range read for cover probing: null means the read failed, not "no cover". */
async function fetchCoverRange(
  url: string,
  start: number,
  endInclusive: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  try {
    const response = await fetchImpl(url, {
      headers: { Range: `bytes=${start}-${endInclusive}` },
      signal,
    })
    if (!response.ok) return null
    return new Uint8Array(await response.arrayBuffer())
  } catch {
    return null
  }
}

/**
 * Lazy on-demand embedded cover extraction: called only when a cover is
 * actually requested for display and not yet cached in IndexedDB. A failed
 * range read is `unknown`, never a cached miss; only a parsed file with no
 * picture is remembered as `absent`.
 */
export async function probeEmbeddedCover(
  track: Pick<TrackRecord, 'path' | 'mtime' | 'size' | 'format'>,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  signal?: AbortSignal,
): Promise<EmbeddedCoverResult> {
  const key = coverKey(track.path, track.mtime, track.size)
  if (missedCoverKeys.has(key)) return { state: 'absent' }
  const cached = await cacheGet<Blob>(key)
  if (cached) return { state: 'present', blob: cached }
  const url = `/files${encodeCardPath(track.path)}`
  const maxBytes = Math.min(track.size, MAX_COVER_FETCH_BYTES)
  if (maxBytes <= 0) return { state: 'absent' }
  try {
    const head = await fetchCoverRange(url, 0, Math.min(maxBytes - 1, MAX_EXTENDED_BYTES - 1), fetchImpl, signal)
    if (!head) return { state: 'unknown' }
    let tags = parseAudioTags(track.format as AudioFormat, head, null, { skipCover: false })
    if (!tags.cover && track.size > head.length) {
      let end = Math.min(maxBytes, MAX_COVER_FETCH_BYTES)
      if (track.format === 'mp3') {
        const id3Size = probeId3v2Size(head)
        if (id3Size > head.length) end = Math.min(maxBytes, id3Size)
      }
      if (end > head.length) {
        const rest = await fetchCoverRange(url, head.length, end - 1, fetchImpl, signal)
        if (!rest) return { state: 'unknown' }
        tags = parseAudioTags(track.format as AudioFormat, concatBytes(head, rest), null, { skipCover: false })
      }
    }
    if (!tags.cover) {
      missedCoverKeys.add(key)
      return { state: 'absent' }
    }
    let blob = new Blob([new Uint8Array(tags.cover.bytes)], { type: tags.cover.mime })
    blob = await normalizeCoverBlob(blob)
    await cacheSet(key, blob)
    return { state: 'present', blob }
  } catch {
    return { state: 'unknown' }
  }
}

/** Blob-only wrapper used where an unreadable cover is simply "no cover". */
export async function fetchEmbeddedCover(
  track: Pick<TrackRecord, 'path' | 'mtime' | 'size' | 'format'>,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  signal?: AbortSignal,
): Promise<Blob | null> {
  const result = await probeEmbeddedCover(track, fetchImpl, signal)
  return result.state === 'present' ? result.blob : null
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
      signature: snapshot.signature,
      entries: snapshot.entries,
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
      signature: snapshot.signature,
      entries: snapshot.entries,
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
      entries: manifest.entries,
      updatedAt: Date.now(),
    })
    return { tracks: snapshot.tracks, paths, deviceId, cardId, revision, etag, signature, entries: manifest.entries }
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
        entries: manifest.entries,
      })
      return { tracks: legacy.tracks, paths, deviceId, cardId, revision, etag, signature, entries: manifest.entries }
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
        entries: manifest.entries,
      })
      return { tracks: shared, paths, deviceId, cardId, revision, etag, signature, entries: manifest.entries }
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
    return { tracks, paths, deviceId, cardId, revision, etag, signature, entries: manifest.entries }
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
    entries: manifest.entries,
  })
  await cacheSet(LEGACY_SIGNATURE_KEY, { signature, tracks })

  // Best-effort upload to shared card index when a real card/revision is present.
  if (!signal?.aborted && useSharedIndex && cardId && revision && entries.length > 0) {
    void trySaveSharedIndex(cardId, revision, tracks, fetchImpl)
  }

  return { tracks, paths, deviceId, cardId, revision, etag, signature, entries: manifest.entries }
}

/* ------------------------------------------------- Incremental index update */

export interface ReconcileLibraryOptions {
  changed: ReadonlySet<string>
  moves?: ReadonlyMap<string, string>
  tracks: readonly TrackRecord[]
  paths: readonly string[] | ReadonlySet<string>
  entries?: readonly ManifestEntry[]
  fetchImpl?: typeof fetch
  /** Injectable folder reader for tests; production shares readHostFolder. */
  readFolder?: (path: string) => Promise<HostListing>
  signal?: AbortSignal
}

export interface ReconcileLibraryResult {
  tracks: TrackRecord[]
  paths: Set<string>
  entries?: ManifestEntry[]
  signature: string
  /** Number of audio files whose metadata was actually read. */
  scanned: number
  /** True when the changed paths could not be reconciled from directory listings. */
  fallback: boolean
}

export function normalizeCardPath(path: string): string {
  let clean = path.trim().replace(/\\/g, '/')
  if (!clean) return ''
  if (!clean.startsWith('/')) clean = `/${clean}`
  clean = clean.replace(/\/+/g, '/')
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean
}

function parentFolder(path: string): string {
  if (path === '/') return '/'
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index] as T)
    }
  })
  await Promise.all(workers)
  return results
}

function trackAtMovedPath(track: TrackRecord, path: string): TrackRecord {
  const name = basename(path)
  if (name === track.name) return { ...track, path }
  const oldStem = cleanTagText(fileStem(track.name))
  const title = track.title === oldStem ? cleanTagText(fileStem(name)) : track.title
  return { ...track, path, name, title }
}

/**
 * Reconcile a warm library snapshot with changed paths without walking the
 * whole card. Only affected parent folders are listed, moved subtrees reuse
 * their existing track metadata, and only genuinely new/changed playable
 * files are read. Any unsupported or inconsistent response falls back.
 */
export async function reconcileLibraryChanges(options: ReconcileLibraryOptions): Promise<ReconcileLibraryResult> {
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init))
  const signal = options.signal
  const fallback = (): ReconcileLibraryResult => ({
    tracks: [...options.tracks],
    paths: new Set(options.paths),
    entries: options.entries ? options.entries.map((entry) => ({ ...entry })) : undefined,
    signature: '',
    scanned: 0,
    fallback: true,
  })

  const changed = new Set<string>()
  for (const raw of options.changed) {
    const path = normalizeCardPath(raw)
    if (path) changed.add(path)
  }
  const moves = new Map<string, string>()
  if (options.moves) {
    for (const [rawOld, rawNew] of options.moves) {
      const oldPath = normalizeCardPath(rawOld)
      const newPath = normalizeCardPath(rawNew)
      if (!oldPath || !newPath || oldPath === newPath) continue
      moves.set(oldPath, newPath)
      changed.add(oldPath)
      changed.add(newPath)
    }
  }
  if (!changed.size && !moves.size) {
    const tracks = [...options.tracks]
    const paths = new Set(options.paths)
    return {
      tracks,
      paths,
      entries: options.entries ? options.entries.map((entry) => ({ ...entry })) : undefined,
      signature: options.entries ? manifestSignature(options.entries) : `${paths.size}:0`,
      scanned: 0,
      fallback: false,
    }
  }

  // Look up moved ancestors by path segment. Remap the index once for a
  // whole batch instead of copying the card once per selected item.
  const destinations = new Set(moves.values())
  const mapPath = (path: string) => {
    if (!moves.size) return path
    let current = path
    const seen = new Set<string>()
    let part = current
    while (part !== '/' && part) {
      const target = moves.get(part)
      if (!target) {
        part = parentFolder(part)
        continue
      }
      if (seen.has(part)) break
      seen.add(part)
      current = target + current.slice(part.length)
      part = current
    }
    return current
  }
  const tracksByPath = new Map<string, TrackRecord>()
  for (const track of options.tracks) {
    const mapped = mapPath(track.path)
    tracksByPath.set(mapped, mapped === track.path ? track : trackAtMovedPath(track, mapped))
  }
  const paths = new Set<string>()
  for (const path of options.paths) paths.add(mapPath(path))
  const entryMap = options.entries ? new Map<string, ManifestEntry>() : undefined
  if (entryMap && options.entries) {
    for (const entry of options.entries) {
      const mapped = mapPath(entry.path)
      entryMap.set(mapped, mapped === entry.path ? entry : { ...entry, path: mapped, name: basename(mapped) })
    }
  }
  const affectedParents = new Set<string>()
  for (const path of changed) affectedParents.add(parentFolder(path))

  const listingCache = new Map<string, Promise<{ entries: ManifestEntry[]; legacy: boolean; missing: boolean }>>()
  const loadListing = (folder: string) => {
    let pending = listingCache.get(folder)
    if (!pending) {
      pending = (async () => {
        try {
          const listing = options.readFolder ? await options.readFolder(folder) : await readHostFolder(folder)
          return { entries: [...listing.entries], legacy: listing.legacy, missing: false }
        } catch (error: unknown) {
          if (error instanceof Error && error.message === '404') {
            return { entries: [], legacy: false, missing: true }
          }
          throw error
        }
      })()
      listingCache.set(folder, pending)
    }
    return pending
  }

  const missingFolders = new Set<string>()
  const loadedListings: [string, { entries: ManifestEntry[]; legacy: boolean; missing: boolean }][] = []
  try {
    const folders = [...affectedParents].sort()
    const loaded = await mapConcurrent(folders, 4, async (folder) => [folder, await loadListing(folder)] as const)
    for (const [folder, result] of loaded) {
      if (result.legacy) return fallback()
      if (result.missing) {
        const underChanged = [...changed].some((path) => folder === path || folder.startsWith(`${path}/`))
        if (folder !== '/' && underChanged) {
          missingFolders.add(folder)
          loadedListings.push([folder, result])
          continue
        }
        return fallback()
      }
      loadedListings.push([folder, result])
    }
  } catch {
    return fallback()
  }

  const pendingEntries = new Map<string, ManifestEntry>()
  const appliedFolders = new Set<string>()
  const pathsByParent = new Map<string, Set<string>>()
  const indexPath = (path: string) => {
    const parent = parentFolder(path)
    let children = pathsByParent.get(parent)
    if (!children) {
      children = new Set()
      pathsByParent.set(parent, children)
    }
    children.add(path)
  }
  for (const path of paths) indexPath(path)
  const addPath = (path: string) => {
    if (paths.has(path)) return false
    paths.add(path)
    indexPath(path)
    return true
  }
  const removeSubtree = (path: string) => {
    const stack = [path]
    while (stack.length) {
      const current = stack.pop() as string
      const children = pathsByParent.get(current)
      if (children) {
        for (const child of children) stack.push(child)
        pathsByParent.delete(current)
      }
      if (paths.delete(current)) {
        const parent = parentFolder(current)
        const set = pathsByParent.get(parent)
        if (set) {
          set.delete(current)
          if (!set.size) pathsByParent.delete(parent)
        }
      }
      tracksByPath.delete(current)
      pendingEntries.delete(current)
      entryMap?.delete(current)
    }
  }
  for (const folder of missingFolders) removeSubtree(folder)
  let discoveredEntries = 0
  const MAX_DISCOVERED_ENTRIES = 20_000
  const directoryQueue: string[] = []
  const queuedDirs = new Set<string>()
  const enqueueDirectory = (path: string) => {
    if (appliedFolders.has(path) || queuedDirs.has(path)) return
    queuedDirs.add(path)
    directoryQueue.push(path)
  }

  const applyListing = (folder: string, entries: ManifestEntry[]) => {
    if (appliedFolders.has(folder)) return
    appliedFolders.add(folder)
    const listed = new Map(entries.map((entry) => [entry.path, entry]))
    for (const path of [...(pathsByParent.get(folder) ?? [])]) {
      if (!listed.has(path)) removeSubtree(path)
    }
    for (const entry of entries) {
      discoveredEntries++
      const path = entry.path
      const existed = !addPath(path)
      if (entryMap) entryMap.set(path, { ...entry })
      if (entry.is_dir) {
        tracksByPath.delete(path)
        pendingEntries.delete(path)
        if (!existed) enqueueDirectory(path)
        continue
      }
      const format = formatFromName(entry.name)
      if (format && PLAYABLE.has(format)) {
        const existing = changed.has(path) && !destinations.has(path) ? undefined : tracksByPath.get(path)
        if (existing && existing.mtime === entry.mtime && existing.size === entry.size) {
          pendingEntries.delete(path)
        } else {
          tracksByPath.delete(path)
          pendingEntries.set(path, entry)
        }
      } else {
        tracksByPath.delete(path)
        pendingEntries.delete(path)
      }
    }
  }

  for (const [folder, result] of loadedListings.sort(([a], [b]) => a.localeCompare(b))) {
    if (result.missing) continue
    applyListing(folder, result.entries)
  }

  // Newly added folders (MKCOL/COPY) have no prior metadata to reuse; read
  // their trees lazily. Existing folders only have their changed children.
  let cursor = 0
  while (cursor < directoryQueue.length) {
    if (signal?.aborted || discoveredEntries > MAX_DISCOVERED_ENTRIES || listingCache.size > 4096) return fallback()
    const folders = directoryQueue.slice(cursor, cursor + 4)
    // New descendants are appended as we apply the batch. Advance past
    // exactly the number requested, even when the first level is narrow.
    cursor += folders.length
    try {
      const results = await Promise.all(folders.map(async (folder) => ({ folder, ...(await loadListing(folder)) })))
      for (const result of results) {
        if (result.legacy || result.missing) return fallback()
        applyListing(result.folder, result.entries)
      }
    } catch {
      return fallback()
    }
  }
  if (signal?.aborted) return fallback()
  if (discoveredEntries > MAX_DISCOVERED_ENTRIES) return fallback()

  const pendingList = [...pendingEntries.values()]
  let scanned = 0
  let next = 0
  const scanWorker = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) return
      const entry = pendingList[next++]
      if (!entry) return
      // FAT timestamps can be identical after a same-size overwrite.
      const track =
        changed.has(entry.path) && !destinations.has(entry.path)
          ? trackFromScan(
              entry,
              await networkScheduler.schedule(
                RequestPriority.BackgroundScan,
                () => parseFile(entry, fetchImpl, signal),
                signal,
              ),
            )
          : await scanFile(entry, fetchImpl, signal)
      if (signal?.aborted) return
      tracksByPath.set(entry.path, track)
      scanned++
    }
  }
  const workerCount = Math.max(1, Math.min(networkScheduler.concurrency || 2, pendingList.length || 1))
  await Promise.all(Array.from({ length: workerCount }, scanWorker))
  if (signal?.aborted) return fallback()

  // A text, image or sidecar edit normally leaves the complete track table
  // intact. Reuse those records and avoid sorting and cleaning all tags again.
  const sameTracks =
    tracksByPath.size === options.tracks.length &&
    options.tracks.every((track) => tracksByPath.get(track.path) === track)
  const tracks = sameTracks
    ? [...options.tracks]
    : [...tracksByPath.values()]
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map((track, index) => ({ ...track, id: index + 1 }))
  const entries = entryMap ? [...entryMap.values()] : undefined
  const signature = entries
    ? manifestSignature(entries)
    : `${paths.size}:${tracks.reduce((max, track) => Math.max(max, track.mtime), 0)}`
  return { tracks, paths, entries, signature, scanned, fallback: false }
}
