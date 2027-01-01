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
import { computed, reactive, readonly } from 'vue'
import {
  SoundCloudError,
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
  /** Called with the resolved track metadata (URL input after resolve; Track input immediately). */
  onTrack?: (track: Track) => void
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
  if (track) options.onTrack?.(track)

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

// ---------------------------------------------------------------------------
// Download queue (S12)
// ---------------------------------------------------------------------------

export type SoundCloudJobStatus =
  'queued' | 'resolving' | 'downloading' | 'packing' | 'uploading' | 'waiting' | 'done' | 'error' | 'cancelled'

export interface SoundCloudDownloadJob {
  id: string
  /** Original enqueue input (Track, bare track id or SoundCloud URL). */
  input: SoundCloudSaveInput
  /** Track id once known (empty while a URL input has not resolved yet). */
  trackId: string
  /** Trimmed URL for URL inputs, empty otherwise. */
  sourceUrl: string
  title: string
  artist: string
  permalink: string
  durationMs: number
  hasCover: boolean
  status: SoundCloudJobStatus
  /** Current/last processing attempt (1-based); 0 before the first run. */
  attempt: number
  maxAttempts: number
  /** Seconds remaining in a backoff wait, 0 when not waiting. */
  retryInSec: number
  /** Downloading: 0-based index of the part currently being fetched. */
  partIndex: number
  /** Downloading: total parts in the prepared session (0 before prepare). */
  partCount: number
  /** Downloading: bytes received for the current part. */
  partLoadedBytes: number
  /** Downloading: current part Content-Length, `null` when chunked/unknown. */
  partTotalBytes: number | null
  /** Downloading: bytes received across all parts including the current one. */
  loadedBytes: number
  /** Uploading: 0..100 for the single M4A file. */
  uploadPercent: number
  folder: string
  fileName: string
  savedPath: string
  error: string
  /** Stable error code (SoundCloudError / SoundCloudAudioError / SoundCloudSaveError). */
  errorCode: string
  /** True once the card upload phase has started for this job. */
  uploadStarted: boolean
  /**
   * True when a card write may have happened but its outcome is unknown
   * (upload started and then failed/cancelled). Such jobs are never retried
   * automatically and `retryFailedSoundCloudJobs` skips them.
   */
  writeUncertain: boolean
  /** How many times the job restarted prepare after an expired session. */
  sessionRestarts: number
  addedAt: number
  finishedAt: number
}

/** Max concurrent downloads (strictly serialized to protect the card and Host). */
export const SOUNDCLOUD_MAX_CONCURRENT = 1
/** Total attempts per track for transient network/5xx/429 errors (initial + 2 retries). */
export const SOUNDCLOUD_MAX_ATTEMPTS = 3
/** Ceiling for exponential backoff (Retry-After from 429 is respected as-is). */
export const SOUNDCLOUD_MAX_BACKOFF_MS = 30_000
const SOUNDCLOUD_BACKOFF_BASE_MS = 2000
const SOUNDCLOUD_BACKOFF_JITTER_MS = 500
/** Keep all active/queued jobs; trim only finished history past this limit. */
const MAX_FINISHED_SOUNDCLOUD_JOBS = 120

const ACTIVE_SOUNDCLOUD_STATUSES: readonly SoundCloudJobStatus[] = [
  'queued',
  'resolving',
  'downloading',
  'packing',
  'uploading',
  'waiting',
]
const FINISHED_SOUNDCLOUD_STATUSES: readonly SoundCloudJobStatus[] = ['done', 'error', 'cancelled']

const queueState = reactive({
  jobs: [] as SoundCloudDownloadJob[],
  running: false,
})

export const soundcloudJobs = readonly(queueState)

export const activeSoundCloudCount = computed(
  () => queueState.jobs.filter((job) => ACTIVE_SOUNDCLOUD_STATUSES.includes(job.status)).length,
)

export const failedSoundCloudCount = computed(() => queueState.jobs.filter((job) => job.status === 'error').length)

let jobSeq = 1
const jobControllers = new Map<string, AbortController>()

/**
 * Pure helper: exponential backoff delay in ms for a failed transient attempt
 * (attempt is 1-based). A server-provided `retryAfterSec` (429/503) always
 * wins and is not capped by the exponential ceiling.
 */
export function computeSoundCloudBackoffMs(
  failedAttempt: number,
  retryAfterSec?: number,
  jitterRatio = Math.random(),
): number {
  if (retryAfterSec !== undefined && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.round(retryAfterSec * 1000)
  }
  const exponent = Math.max(0, failedAttempt - 1)
  const base = SOUNDCLOUD_BACKOFF_BASE_MS * 2 ** exponent
  const jitter = jitterRatio * SOUNDCLOUD_BACKOFF_JITTER_MS
  return Math.round(Math.min(SOUNDCLOUD_MAX_BACKOFF_MS, base + jitter))
}

/**
 * Pure helper: only transient SoundCloud transport/5xx/429 failures are worth
 * an automatic retry. Local validation, host_unsupported, 400/404/unavailable,
 * bad responses and audio/tag failures are terminal for the current attempt.
 */
export function isRetryableSoundCloudError(error: unknown): boolean {
  if (!(error instanceof SoundCloudError)) return false
  if (
    error.code === 'network_error' ||
    error.code === 'rate_limited' ||
    error.code === 'upstream_unavailable' ||
    error.code === 'upstream_error' ||
    error.code === 'service_unavailable'
  ) {
    return true
  }
  if (error.code === 'invalid_response' || error.code === 'response_too_large') return false
  const status = error.status
  if (status === null) return false
  return status === 408 || status === 425 || status === 429 || status >= 500
}

function isSessionRestartError(error: unknown): boolean {
  return (
    error instanceof SoundCloudError &&
    (error.code === 'session_expired' || error.code === 'session_not_found' || error.status === 410)
  )
}

function normalizeInput(input: SoundCloudSaveInput): {
  track: Track | null
  trackId: string
  sourceUrl: string
} {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (TRACK_ID.test(trimmed)) return { track: null, trackId: trimmed, sourceUrl: '' }
    return { track: null, trackId: '', sourceUrl: trimmed }
  }
  return { track: input, trackId: input.id, sourceUrl: '' }
}

function inputTrackId(input: SoundCloudSaveInput): string {
  return normalizeInput(input).trackId
}

function inputSourceUrl(input: SoundCloudSaveInput): string {
  return normalizeInput(input).sourceUrl
}

function trimSoundCloudFinishedHistory(): void {
  let finished = 0
  queueState.jobs = queueState.jobs.filter((job) => {
    if (!FINISHED_SOUNDCLOUD_STATUSES.includes(job.status)) return true
    finished++
    return finished <= MAX_FINISHED_SOUNDCLOUD_JOBS
  })
}

export function enqueueSoundCloudTrack(input: SoundCloudSaveInput): SoundCloudDownloadJob {
  const id = inputTrackId(input)
  const url = inputSourceUrl(input)
  const existing = queueState.jobs.find(
    (job) =>
      ACTIVE_SOUNDCLOUD_STATUSES.includes(job.status) &&
      ((id !== '' && job.trackId === id) ||
        (url !== '' && job.sourceUrl === url) ||
        (id !== '' && inputTrackId(job.input) === id)),
  )
  if (existing) return existing

  const { track } = normalizeInput(input)
  const job: SoundCloudDownloadJob = {
    id: `sc-${Date.now().toString(36)}-${jobSeq++}`,
    input,
    trackId: id,
    sourceUrl: url,
    title: track?.title.trim() || (id !== '' ? SOUNDCLOUD_UNKNOWN_TITLE : ''),
    artist: track?.artist.trim() || (id !== '' ? SOUNDCLOUD_UNKNOWN_ARTIST : ''),
    permalink: track?.permalink ?? '',
    durationMs: track?.durationMs ?? 0,
    hasCover: track?.hasCover ?? false,
    status: 'queued',
    attempt: 0,
    maxAttempts: SOUNDCLOUD_MAX_ATTEMPTS,
    retryInSec: 0,
    partIndex: 0,
    partCount: 0,
    partLoadedBytes: 0,
    partTotalBytes: null,
    loadedBytes: 0,
    uploadPercent: 0,
    folder: '',
    fileName: '',
    savedPath: '',
    error: '',
    errorCode: '',
    uploadStarted: false,
    writeUncertain: false,
    sessionRestarts: 0,
    addedAt: Date.now(),
    finishedAt: 0,
  }
  queueState.jobs.unshift(job)
  trimSoundCloudFinishedHistory()
  void pumpSoundCloudQueue()
  return job
}

export function cancelSoundCloudJob(jobId: string): void {
  const job = queueState.jobs.find((item) => item.id === jobId)
  if (!job) return
  if (FINISHED_SOUNDCLOUD_STATUSES.includes(job.status)) return
  if (job.uploadStarted) job.writeUncertain = true
  jobControllers.get(jobId)?.abort()
  jobControllers.delete(jobId)
  job.status = 'cancelled'
  job.retryInSec = 0
  job.error = 'Cancelled'
  job.errorCode = 'cancelled'
  job.finishedAt = Date.now()
}

function resetJobForRetry(job: SoundCloudDownloadJob): void {
  job.status = 'queued'
  job.attempt = 0
  job.retryInSec = 0
  job.partIndex = 0
  job.partCount = 0
  job.partLoadedBytes = 0
  job.partTotalBytes = null
  job.loadedBytes = 0
  job.uploadPercent = 0
  job.folder = ''
  job.fileName = ''
  job.savedPath = ''
  job.error = ''
  job.errorCode = ''
  job.uploadStarted = false
  job.writeUncertain = false
  job.sessionRestarts = 0
  job.finishedAt = 0
}

/**
 * Reset failed jobs that can be retried safely (errors before any card
 * upload started). Jobs whose upload outcome is uncertain are skipped and
 * left in `error`: use `retrySoundCloudJob(id, { confirmOverwrite: true })`
 * after the user explicitly confirms re-writing the same file name.
 */
export function retryFailedSoundCloudJobs(): number {
  let count = 0
  for (const job of queueState.jobs) {
    if (job.status !== 'error' || job.writeUncertain) continue
    resetJobForRetry(job)
    count++
  }
  if (count > 0) void pumpSoundCloudQueue()
  return count
}

/**
 * Explicit single-job retry (user action). For a job whose upload may have
 * already written to the card (`writeUncertain`), `confirmOverwrite: true` is
 * required; the retry writes to the same deterministic `artist - title [id].m4a`
 * path (same id -> same name), never a second differently named copy.
 */
export function retrySoundCloudJob(jobId: string, options: { confirmOverwrite?: boolean } = {}): boolean {
  const job = queueState.jobs.find((item) => item.id === jobId)
  if (!job || job.status !== 'error') return false
  if (job.writeUncertain && !options.confirmOverwrite) return false
  resetJobForRetry(job)
  void pumpSoundCloudQueue()
  return true
}

export function removeSoundCloudJob(jobId: string): void {
  const job = queueState.jobs.find((item) => item.id === jobId)
  if (!job) return
  if (ACTIVE_SOUNDCLOUD_STATUSES.includes(job.status)) cancelSoundCloudJob(jobId)
  queueState.jobs = queueState.jobs.filter((item) => item.id !== jobId)
}

export function clearFinishedSoundCloudJobs(): void {
  queueState.jobs = queueState.jobs.filter((job) => !FINISHED_SOUNDCLOUD_STATUSES.includes(job.status))
}

/** Cancel every active job and empty the queue (all timers are cleared). */
export function clearSoundCloudJobs(): void {
  for (const job of [...queueState.jobs]) {
    if (ACTIVE_SOUNDCLOUD_STATUSES.includes(job.status)) cancelSoundCloudJob(job.id)
  }
  queueState.jobs = []
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function waitBackoff(job: SoundCloudDownloadJob, waitMs: number, signal: AbortSignal): Promise<boolean> {
  let remaining = Math.max(0, waitMs)
  job.retryInSec = Math.ceil(remaining / 1000)
  while (remaining > 0) {
    if (signal.aborted || job.status === 'cancelled') return false
    job.retryInSec = Math.max(1, Math.ceil(remaining / 1000))
    const step = Math.min(1000, remaining)
    const completed = await waitWithSignal(step, signal)
    if (!completed) return false
    remaining -= step
  }
  job.retryInSec = 0
  return !signal.aborted && job.status !== 'cancelled'
}

function applyJobProgress(job: SoundCloudDownloadJob, progress: SoundCloudSaveProgress): void {
  switch (progress.stage) {
    case 'resolving':
      job.status = 'resolving'
      break
    case 'preparing':
      job.status = 'resolving'
      break
    case 'downloading':
      job.status = 'downloading'
      if (progress.partIndex !== undefined) job.partIndex = progress.partIndex
      if (progress.partCount !== undefined) job.partCount = progress.partCount
      if (progress.partLoadedBytes !== undefined) job.partLoadedBytes = progress.partLoadedBytes
      if (progress.partTotalBytes !== undefined) job.partTotalBytes = progress.partTotalBytes
      if (progress.loadedBytes !== undefined) job.loadedBytes = progress.loadedBytes
      break
    case 'assembling':
    case 'fetching-cover':
    case 'tagging':
      job.status = 'packing'
      break
    case 'uploading':
      job.status = 'uploading'
      job.uploadStarted = true
      if (progress.uploadPercent !== undefined) job.uploadPercent = progress.uploadPercent
      break
    case 'saving-cover':
      job.status = 'uploading'
      job.uploadStarted = true
      break
    case 'done':
      break
  }
}

interface SoundCloudErrorInfo {
  code: string
  message: string
  retryAfterSec?: number
}

function errorInfo(error: unknown): SoundCloudErrorInfo {
  if (error instanceof SoundCloudError) {
    return { code: error.code, message: error.message, retryAfterSec: error.retryAfterSec }
  }
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return { code: error.code, message: errorMessage(error) }
  }
  return { code: 'error', message: errorMessage(error) }
}

async function processSoundCloudJobOnce(job: SoundCloudDownloadJob, signal: AbortSignal): Promise<void> {
  job.status = 'resolving'
  job.partIndex = 0
  job.partCount = 0
  job.partLoadedBytes = 0
  job.partTotalBytes = null
  job.loadedBytes = 0
  job.uploadPercent = 0
  job.uploadStarted = false
  job.error = ''
  job.errorCode = ''

  const result = await saveSoundCloudTrack(job.input, {
    signal,
    onTrack: (track) => {
      job.trackId = track.id
      job.title = track.title.trim() || SOUNDCLOUD_UNKNOWN_TITLE
      job.artist = track.artist.trim() || SOUNDCLOUD_UNKNOWN_ARTIST
      job.permalink = track.permalink
      job.durationMs = track.durationMs
      job.hasCover = track.hasCover
    },
    onProgress: (progress) => applyJobProgress(job, progress),
  })

  job.trackId = result.id
  job.title = result.title
  job.artist = result.artist
  if (result.track) {
    job.permalink = result.track.permalink
    job.durationMs = result.track.durationMs
    job.hasCover = result.track.hasCover
  }
  job.folder = result.folder
  job.fileName = result.fileName
  job.savedPath = result.savedPath
  job.partCount = result.partCount
  job.partIndex = Math.max(0, result.partCount - 1)
  job.uploadPercent = 100
  job.status = 'done'
  job.retryInSec = 0
  job.error = ''
  job.errorCode = ''
  job.finishedAt = Date.now()
}

async function processSoundCloudJobWithRetry(job: SoundCloudDownloadJob): Promise<void> {
  const controller = new AbortController()
  const signal = controller.signal
  jobControllers.set(job.id, controller)
  const cancelled = () => job.status === 'cancelled' || signal.aborted
  let attempt = 1
  let sessionRestartUsed = false
  try {
    for (;;) {
      if (cancelled()) return
      job.attempt = attempt
      job.retryInSec = 0
      try {
        await processSoundCloudJobOnce(job, signal)
        return
      } catch (error) {
        if (cancelled()) {
          // cancelSoundCloudJob already set status/error and marked uncertainty.
          return
        }
        const info = errorInfo(error)
        if (job.uploadStarted) {
          // Card write may have partially or fully happened: never auto-retry.
          job.writeUncertain = true
          job.status = 'error'
          job.error = info.message
          job.errorCode = info.code
          job.retryInSec = 0
          job.finishedAt = Date.now()
          return
        }
        if (isSessionRestartError(error) && !sessionRestartUsed) {
          sessionRestartUsed = true
          job.sessionRestarts += 1
          job.partIndex = 0
          job.partCount = 0
          job.partLoadedBytes = 0
          job.partTotalBytes = null
          job.loadedBytes = 0
          job.uploadPercent = 0
          job.uploadStarted = false
          job.error = ''
          job.errorCode = ''
          continue
        }
        const canRetry = attempt < job.maxAttempts && isRetryableSoundCloudError(error)
        if (!canRetry) {
          job.status = 'error'
          job.error = info.message
          job.errorCode = info.code
          job.retryInSec = 0
          job.finishedAt = Date.now()
          return
        }
        const waitMs = computeSoundCloudBackoffMs(attempt, info.retryAfterSec)
        job.status = 'waiting'
        job.error = info.message
        job.errorCode = info.code
        job.retryInSec = Math.ceil(waitMs / 1000)
        const completed = await waitBackoff(job, waitMs, signal)
        if (!completed || cancelled()) return
        attempt += 1
      }
    }
  } finally {
    jobControllers.delete(job.id)
  }
}

async function pumpSoundCloudQueue(): Promise<void> {
  if (queueState.running) return
  queueState.running = true
  try {
    for (;;) {
      // state.jobs is newest-first; process queued jobs oldest-first (FIFO).
      const next = [...queueState.jobs].reverse().find((job) => job.status === 'queued')
      if (!next) break
      await processSoundCloudJobWithRetry(next)
      trimSoundCloudFinishedHistory()
    }
  } finally {
    queueState.running = false
  }
}
