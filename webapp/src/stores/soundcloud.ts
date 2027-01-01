/**
 * Saving one SoundCloud track to the player card.
 *
 * The store drives the Host SoundCloud session (prepare, sequential parts,
 * close), assembles a normal M4A in the browser, writes tags/cover metadata,
 * uploads the audio through the usual `uploadFilesToCard` path and stores the
 * optional per-track cover sidecar. The exported `saveSoundCloudTrack` is a
 * plain async function so the S12 download queue and the S13 screen reuse the
 * same pipeline without duplicating any step. Contract: docs/soundcloud.md.
 */
import { tagDownload } from '../lib/downloadTags'
import {
  closeSession,
  fetchCover,
  fetchPart,
  prepareSoundCloud,
  resolveSoundCloudTrack,
  type CoverImage,
  type PreparedSession,
  type Track,
} from '../lib/soundcloud'
import { hostState, normalizeFolder, refreshCardAfterChange, saveCoverSidecar, uploadFilesToCard } from './hostState'

/** Store-level failures with a stable code (SoundCloud API/audio errors keep their own classes). */
export type SoundCloudSaveErrorCode = 'cancelled' | 'upload_failed' | 'tag_failed'

export class SoundCloudSaveError extends Error {
  readonly code: SoundCloudSaveErrorCode

  constructor(code: SoundCloudSaveErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, { cause: options.cause })
    this.name = 'SoundCloudSaveError'
    this.code = code
  }
}

/**
 * A full `Track` from search/resolve, a bare numeric track id (metadata falls
 * back to Unknown Artist / Unknown Title and the track duration comes from
 * prepare), or a SoundCloud track URL resolved first via `resolveSoundCloudTrack`.
 */
export type SoundCloudSaveInput = Track | string

export type SoundCloudSaveStage =
  | 'resolving'
  | 'preparing'
  | 'downloading'
  | 'assembling'
  | 'fetching-cover'
  | 'tagging'
  | 'uploading'
  | 'saving-cover'
  | 'done'

export interface SoundCloudSaveProgress {
  stage: SoundCloudSaveStage
  /** Downloading: 0-based index of the part currently being fetched. */
  partIndex?: number
  /** Downloading: total parts in the prepared session. */
  partCount?: number
  /** Downloading: bytes received for the current part. */
  partLoadedBytes?: number
  /** Downloading: current part Content-Length, `null` when the Host streams chunked. */
  partTotalBytes?: number | null
  /** Downloading: bytes received across all parts including the current one. */
  loadedBytes?: number
  /** Uploading: 0..100 for the single M4A file. */
  uploadPercent?: number
}

export interface SoundCloudSaveOptions {
  signal?: AbortSignal
  onProgress?: (progress: SoundCloudSaveProgress) => void
}

export interface SoundCloudSaveResult {
  id: string
  /** Resolved track metadata when the input was a Track or URL; null for a bare id. */
  track: Track | null
  artist: string
  title: string
  album: string
  /** Target folder on the card, e.g. `/Music/SoundCloud`. */
  folder: string
  /** Audio file name, e.g. `Synthetic Artist - Daylight Test Tone [1000001].m4a`. */
  fileName: string
  /** Absolute card path of the written audio file. */
  savedPath: string
  /** Size in bytes of the tagged M4A written to the card. */
  byteLength: number
  durationMs: number
  sampleRate: number
  channels: number
  container: string
  partCount: number
  quality: string
  /** True when the track cover was fetched and embedded into the tags. */
  coverTagged: boolean
  /** True when the per-track cover sidecar was written next to the audio. */
  coverSaved: boolean
  /** Cover fetch/sidecar failure message; the audio save still succeeded. */
  coverError: string | null
  uploaded: number
  failed: number
}

export const SOUNDCLOUD_ALBUM = 'SoundCloud'
export const SOUNDCLOUD_FOLDER_NAME = 'SoundCloud'
/** Used when only a track id is known or when a metadata field is blank. */
export const SOUNDCLOUD_UNKNOWN_ARTIST = 'Unknown Artist'
export const SOUNDCLOUD_UNKNOWN_TITLE = 'Unknown Title'
/**
 * Whole-file name cap in UTF-8 bytes (including the ` [id].m4a` suffix). The
 * card filesystem allows 255 UTF-16 code units; 180 UTF-8 bytes is always at
 * most 180 UTF-16 units and stays well below that limit, leaving headroom for
 * long folder paths while keeping the id suffix intact.
 */
export const SOUNDCLOUD_FILENAME_MAX_BYTES = 180

const TRACK_ID = /^[1-9][0-9]{0,19}$/
const utf8 = new TextEncoder()

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  )
}

function isAbortLike(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || isAbortError(error)
}

/** Re-throw an abort unchanged (using the signal reason when it was aborted). */
function abortError(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason ?? error
  return error
}

function utf8Length(value: string): number {
  return utf8.encode(value).byteLength
}

/** Trim a UTF-8 byte budget without splitting a code point or ending in a dot/space. */
function truncateUtf8(value: string, maxBytes: number): string {
  let out = ''
  let used = 0
  for (const char of value) {
    const size = utf8Length(char)
    if (used + size > maxBytes) break
    out += char
    used += size
  }
  return out.replace(/[ .]+$/g, '')
}

/**
 * Make one artist/title component safe for FAT/exFAT names: forbidden path
 * characters and control characters become spaces, whitespace runs collapse,
 * repeated dots collapse, and leading/trailing spaces/dots are removed.
 */
export function sanitizeSoundCloudFilenamePart(raw: string): string {
  return (
    raw
      // eslint-disable-next-line no-control-regex -- control characters are invalid in FAT file names
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\.{2,}/g, '.')
      .replace(/^[ .]+/, '')
      .replace(/[ .]+$/, '')
  )
}

/**
 * Build `artist - title [id].m4a` with a sanitized artist/title and a suffix
 * whose `[id]` and `.m4a` are never truncated. Long names are shortened to
 * `SOUNDCLOUD_FILENAME_MAX_BYTES` UTF-8 bytes, preferring to keep both sides
 * (artist capped at 40% of the budget when the full name does not fit).
 */
export function buildSoundCloudFilename(track: { id: string; artist?: string | null; title?: string | null }): string {
  const id = track.id
  const suffix = ` [${id}].m4a`
  const artist = sanitizeSoundCloudFilenamePart(track.artist ?? '') || SOUNDCLOUD_UNKNOWN_ARTIST
  const title = sanitizeSoundCloudFilenamePart(track.title ?? '') || SOUNDCLOUD_UNKNOWN_TITLE
  const base = `${artist} - ${title}`
  const budget = SOUNDCLOUD_FILENAME_MAX_BYTES - utf8Length(suffix)
  if (utf8Length(base) <= budget) return `${base}${suffix}`

  const separator = ' - '
  const artistBudget = Math.max(1, Math.floor(budget * 0.4))
  const shortArtist = truncateUtf8(artist, Math.min(utf8Length(artist), artistBudget))
  const titleBudget = budget - utf8Length(shortArtist) - utf8Length(separator)
  if (shortArtist && titleBudget >= 1) {
    const shortTitle = truncateUtf8(title, titleBudget)
    if (shortTitle) return `${shortArtist}${separator}${shortTitle}${suffix}`
  }
  const shortBase = truncateUtf8(base, Math.max(1, budget))
  return `${shortBase}${suffix}`
}

/**
 * Target folder: the configured music import folder (default `/Music`) plus
 * `/SoundCloud`. The card root `/` becomes `/SoundCloud` and a blank setting
 * becomes `/Music/SoundCloud`; no double slashes are produced.
 */
export function soundCloudTargetFolder(musicImportFolder: string): string {
  const raw = typeof musicImportFolder === 'string' ? musicImportFolder : ''
  const base = raw.trim() ? normalizeFolder(raw) : '/Music'
  return base === '/' ? `/${SOUNDCLOUD_FOLDER_NAME}` : `${base}/${SOUNDCLOUD_FOLDER_NAME}`
}

interface TrackIdentity {
  id: string
  track: Track | null
  artist: string
  title: string
  /** undefined only for a bare id, where the cover capability is unknown. */
  hasCover: boolean | undefined
}

async function identifyInput(input: SoundCloudSaveInput, options: SoundCloudSaveOptions): Promise<TrackIdentity> {
  const { signal, onProgress } = options
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (TRACK_ID.test(trimmed)) {
      return {
        id: trimmed,
        track: null,
        artist: SOUNDCLOUD_UNKNOWN_ARTIST,
        title: SOUNDCLOUD_UNKNOWN_TITLE,
        hasCover: undefined,
      }
    }
    onProgress?.({ stage: 'resolving' })
    const track = await resolveSoundCloudTrack(trimmed, { signal })
    const artist = track.artist.trim() || SOUNDCLOUD_UNKNOWN_ARTIST
    const title = track.title.trim() || SOUNDCLOUD_UNKNOWN_TITLE
    return { id: track.id, track, artist, title, hasCover: track.hasCover }
  }
  return {
    id: input.id,
    track: input,
    artist: input.artist.trim() || SOUNDCLOUD_UNKNOWN_ARTIST,
    title: input.title.trim() || SOUNDCLOUD_UNKNOWN_TITLE,
    hasCover: input.hasCover,
  }
}

/**
 * Download, assemble, tag and save one SoundCloud track to the card.
 *
 * Order: resolve (URL input only) -> prepare -> parts 0..partCount-1
 * (seq, closing the Host session in `finally` even on cancel/error) ->
 * assemble M4A (dynamic import of `lib/soundcloudAudio`) -> optional cover
 * fetch -> tagDownload -> uploadFilesToCard -> optional saveCoverSidecar ->
 * refreshCardAfterChange. No card write happens unless assembly produced a
 * complete, validated M4A. Cover failures are reported in `coverError` and
 * never fail or repeat the audio upload. Aborts reject with the signal
 * reason/AbortError.
 */
export async function saveSoundCloudTrack(
  input: SoundCloudSaveInput,
  options: SoundCloudSaveOptions = {},
): Promise<SoundCloudSaveResult> {
  const { signal, onProgress } = options
  signal?.throwIfAborted()

  const identity = await identifyInput(input, options)
  const { id, track, artist, title, hasCover } = identity

  const fileName = buildSoundCloudFilename({ id, artist, title })
  const folder = soundCloudTargetFolder(hostState.settings.musicImportFolder)

  const parts: Array<{ index: number; bytes: Uint8Array<ArrayBuffer> }> = []
  let prepared: PreparedSession | null = null
  try {
    onProgress?.({ stage: 'preparing' })
    const session = await prepareSoundCloud(id, { signal })
    prepared = session
    const partCount = session.partCount
    let completedBytes = 0
    for (let index = 0; index < partCount; index++) {
      signal?.throwIfAborted()
      onProgress?.({
        stage: 'downloading',
        partIndex: index,
        partCount,
        partLoadedBytes: 0,
        partTotalBytes: null,
        loadedBytes: completedBytes,
      })
      const bytes = await fetchPart(session.session, index, {
        signal,
        onProgress: (loaded, total) => {
          onProgress?.({
            stage: 'downloading',
            partIndex: index,
            partCount,
            partLoadedBytes: loaded,
            partTotalBytes: total,
            loadedBytes: completedBytes + loaded,
          })
        },
      })
      signal?.throwIfAborted()
      completedBytes += bytes.byteLength
      parts.push({ index, bytes })
    }
  } finally {
    if (prepared) {
      try {
        // Cleanup must never mask the main result/error and must run even for
        // an aborted signal, so the DELETE request gets no aborted signal.
        await closeSession(prepared.session)
      } catch {
        // Idempotent cleanup: 404 and transport failures are ignored.
      }
    }
  }
  signal?.throwIfAborted()
  onProgress?.({ stage: 'assembling' })
  const { assembleSoundCloudM4A } = await import('../lib/soundcloudAudio')
  const assembled = await assembleSoundCloudM4A(parts, {
    hasInit: prepared.hasInit,
    expectedDurationMs: prepared.durationMs,
    signal,
  })
  signal?.throwIfAborted()

  let cover: CoverImage | null = null
  let coverError: string | null = null
  if (hasCover !== false) {
    onProgress?.({ stage: 'fetching-cover' })
    try {
      cover = await fetchCover(id, { signal })
    } catch (error) {
      if (isAbortLike(error, signal)) throw abortError(error, signal)
      coverError = errorMessage(error)
    }
  }
  const coverBlob = cover ? new Blob([cover.bytes], { type: cover.mimeType }) : null

  signal?.throwIfAborted()
  onProgress?.({ stage: 'tagging' })
  const m4a = new File([assembled.blob], fileName, { type: 'audio/mp4' })
  let tagged: File
  try {
    tagged = await tagDownload(m4a, { artist, title, album: SOUNDCLOUD_ALBUM, cover: coverBlob })
  } catch (error) {
    if (isAbortLike(error, signal)) throw abortError(error, signal)
    throw new SoundCloudSaveError('tag_failed', `tagDownload failed: ${errorMessage(error)}`, { cause: error })
  }
  signal?.throwIfAborted()

  onProgress?.({ stage: 'uploading', uploadPercent: 0 })
  let uploadResult: { uploaded: number; failed: number; cancelled: boolean }
  try {
    uploadResult = await uploadFilesToCard(
      folder,
      [{ relPath: tagged.name, file: tagged }],
      (progress) => {
        const percent =
          progress.fileTotalBytes > 0
            ? Math.min(100, Math.round((progress.fileLoadedBytes / progress.fileTotalBytes) * 100))
            : 0
        onProgress?.({ stage: 'uploading', uploadPercent: percent })
      },
      { signal },
    )
  } catch (error) {
    if (isAbortLike(error, signal)) throw abortError(error, signal)
    throw new SoundCloudSaveError('upload_failed', `upload failed: ${errorMessage(error)}`, { cause: error })
  }
  if (uploadResult.cancelled) {
    if (signal?.aborted) {
      throw abortError(new DOMException('The operation was aborted', 'AbortError'), signal)
    }
    throw new SoundCloudSaveError('cancelled', 'Upload was cancelled')
  }
  if (uploadResult.uploaded < 1 || uploadResult.failed > 0) {
    throw new SoundCloudSaveError(
      'upload_failed',
      `upload failed: uploaded=${uploadResult.uploaded} failed=${uploadResult.failed}`,
    )
  }
  signal?.throwIfAborted()
  onProgress?.({ stage: 'uploading', uploadPercent: 100 })

  const savedPath = folder === '/' ? `/${tagged.name}` : `${folder}/${tagged.name}`

  let coverSaved = false
  if (coverBlob) {
    onProgress?.({ stage: 'saving-cover' })
    try {
      coverSaved = await saveCoverSidecar(savedPath, coverBlob, true)
      if (!coverSaved && coverError === null) coverError = 'Cover sidecar was not saved'
    } catch (error) {
      if (coverError === null) coverError = errorMessage(error)
    }
  }

  // Standard library refresh after a card write (same path host file actions
  // use); the audio upload already triggers its own refresh, this final pass
  // also covers the sidecar written after it.
  const changed = new Set<string>([savedPath])
  if (coverSaved && cover) {
    const dot = tagged.name.lastIndexOf('.')
    const stem = dot > 0 ? tagged.name.slice(0, dot) : tagged.name
    const ext = cover.mimeType === 'image/png' ? '.png' : '.jpg'
    changed.add(folder === '/' ? `/${stem}${ext}` : `${folder}/${stem}${ext}`)
  }
  try {
    await refreshCardAfterChange(changed)
  } catch {
    // The audio and sidecar are already written; refresh is best-effort.
  }

  onProgress?.({ stage: 'done' })
  return {
    id,
    track,
    artist,
    title,
    album: SOUNDCLOUD_ALBUM,
    folder,
    fileName: tagged.name,
    savedPath,
    byteLength: tagged.size,
    durationMs: assembled.durationMs,
    sampleRate: assembled.sampleRate,
    channels: assembled.channels,
    container: assembled.container,
    partCount: assembled.partCount,
    quality: prepared.quality,
    coverTagged: coverBlob !== null,
    coverSaved,
    coverError,
    uploaded: uploadResult.uploaded,
    failed: uploadResult.failed,
  }
}
