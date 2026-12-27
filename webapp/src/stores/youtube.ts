/**
 * Client-side YouTube (Invidious) download queue & preview state.
 *
 * Downloads audio from configured Invidious mirrors (using `local=true`
 * proxies), optionally converts non-M4A streams (e.g. WebM/Opus) to 16-bit
 * PCM WAV directly in the browser, and uploads the result to the player via
 * `uploadFilesToCard` (USB or Wi-Fi), which automatically refreshes the card
 * manifest and triggers CLAP background auto-indexing when enabled.
 */
import { tagDownload } from '../lib/downloadTags'
import { computed, reactive, readonly } from 'vue'
import {
  convertAudioToWavInBrowser,
  downloadStreamBytes,
  fetchInvidiousVideo,
  formatBitrate,
  sanitizeFilename,
  type InvidiousQualityMode,
  type InvidiousSearchItem,
} from '../lib/invidious'
import { hostState, normalizeFolder, saveCoverSidecar, uploadFilesToCard } from './hostState'

export type YouTubeJobStatus =
  'queued' | 'resolving' | 'downloading' | 'converting' | 'uploading' | 'waiting' | 'cancelled' | 'done' | 'error'

export interface YouTubeDownloadJob {
  id: string
  videoId: string
  title: string
  author: string
  thumbnailUrl: string
  youtubeUrl: string
  targetFolder: string
  quality: InvidiousQualityMode
  status: YouTubeJobStatus
  attempt: number
  maxAttempts: number
  retryInSec: number
  formatLabel: string
  downloadedBytes: number
  totalBytes: number
  uploadPercent: number
  savedPath: string
  error: string
  addedAt: number
}

/** Max concurrent downloads (strictly serialized to protect player & mirror). */
export const YT_MAX_CONCURRENT = 1
/** Total attempts per track (initial + retries). */
export const YT_MAX_ATTEMPTS = 4
/** Base pacing delay between consecutive bulk downloads (ms). */
const INTER_TRACK_DELAY_MS = 1800
/** Extra random jitter added to pacing/backoff so requests don't look robotic (ms). */
const JITTER_MS = 900
/** Keep all active/queued jobs; trim only finished history past this limit. */
const MAX_FINISHED_JOBS = 120

const state = reactive({
  jobs: [] as YouTubeDownloadJob[],
  running: false,
})

export const youtubeJobs = readonly(state)
export const youtubeConfigured = computed(() => hostState.settings.invidiousMirrors.length > 0)
export const activeYouTubeCount = computed(
  () =>
    state.jobs.filter((j) =>
      ['queued', 'resolving', 'downloading', 'converting', 'uploading', 'waiting'].includes(j.status),
    ).length,
)

export const failedYouTubeCount = computed(() => state.jobs.filter((j) => j.status === 'error').length)

let jobSeq = 1
let queuePaused = false
const savedCoverFolders = new Set<string>()
const jobControllers = new Map<string, AbortController>()
const cancelledJobIds = new Set<string>()

/** Pure helper: decides whether an error is worth retrying with backoff. */
export function isRetryableYouTubeError(message: string): boolean {
  const lower = message.toLowerCase()
  if (lower.includes('no invidious mirrors configured')) return false
  if (lower.includes('no audio-only streams')) return false
  if (lower.includes('http 404') || lower.includes('http 403') || lower.includes('http 400')) {
    // 403 can happen transiently on expiring googlevideo URLs when resolving again, so retry only once if needed;
    // still retry HTTP 429 / 5xx / network errors unconditionally.
    return lower.includes('http 403')
  }
  return (
    lower.includes('429') ||
    lower.includes('500') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('408') ||
    lower.includes('timeout') ||
    lower.includes('abort') ||
    lower.includes('network') ||
    lower.includes('failed to fetch') ||
    lower.includes('download failed') ||
    lower.includes('upload') ||
    lower.includes('all invidious mirrors failed')
  )
}

/** Pure helper: exponential backoff delay in ms (attempt is 1-based failed attempt). */
export function computeBackoffMs(failedAttempt: number, jitterRatio = Math.random()): number {
  const schedule = [3000, 8000, 20000, 45000]
  const base = schedule[Math.min(Math.max(0, failedAttempt - 1), schedule.length - 1)] ?? 20000
  return Math.round(base + jitterRatio * JITTER_MS * Math.max(1, failedAttempt))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function trimFinishedHistory(): void {
  let finished = 0
  state.jobs = state.jobs.filter((j) => {
    if (j.status !== 'done' && j.status !== 'error' && j.status !== 'cancelled') return true
    finished++
    return finished <= MAX_FINISHED_JOBS
  })
}

function buildTargetFolder(subfolder?: string): string {
  const base = normalizeFolder(hostState.settings.musicImportFolder || '/Music')
  if (!subfolder?.trim()) return base === '/' ? '/YouTube' : `${base}/YouTube`
  const safe = sanitizeFilename(subfolder, 'Playlist')
  return base === '/' ? `/${safe}` : `${base}/${safe}`
}

export function enqueueYouTubeDownload(
  item: Pick<InvidiousSearchItem, 'id' | 'title' | 'author' | 'thumbnailUrl' | 'youtubeUrl'>,
  options?: { subfolder?: string; quality?: InvidiousQualityMode },
): YouTubeDownloadJob {
  const existing = state.jobs.find(
    (j) =>
      j.videoId === item.id &&
      ['queued', 'resolving', 'downloading', 'converting', 'uploading', 'waiting'].includes(j.status),
  )
  if (existing) return existing

  const job: YouTubeDownloadJob = {
    id: `yt-${Date.now().toString(36)}-${jobSeq++}`,
    videoId: item.id,
    title: item.title,
    author: item.author,
    thumbnailUrl: item.thumbnailUrl,
    youtubeUrl: item.youtubeUrl,
    targetFolder: buildTargetFolder(options?.subfolder),
    quality: options?.quality ?? hostState.settings.invidiousQuality,
    status: 'queued',
    attempt: 0,
    maxAttempts: YT_MAX_ATTEMPTS,
    retryInSec: 0,
    formatLabel: '',
    downloadedBytes: 0,
    totalBytes: 0,
    uploadPercent: 0,
    savedPath: '',
    error: '',
    addedAt: Date.now(),
  }
  state.jobs.unshift(job)
  trimFinishedHistory()
  queuePaused = false
  void pumpQueue()
  return job
}

export function enqueueYouTubePlaylist(
  playlistTitle: string,
  items: readonly InvidiousSearchItem[],
  quality?: InvidiousQualityMode,
): number {
  let count = 0
  for (const item of items) {
    if (item.type !== 'video' || item.liveNow) continue
    enqueueYouTubeDownload(item, { subfolder: playlistTitle, quality })
    count++
  }
  return count
}

function isJobCancelled(id: string): boolean {
  return cancelledJobIds.has(id)
}

export function cancelYouTubeJob(id: string): void {
  const job = state.jobs.find((j) => j.id === id)
  if (!job) return
  if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') return
  cancelledJobIds.add(id)
  jobControllers.get(id)?.abort()
  jobControllers.delete(id)
  job.status = 'cancelled'
  job.retryInSec = 0
  job.error = 'Cancelled'
}

export function clearFinishedYouTubeJobs(): void {
  state.jobs = state.jobs.filter((j) => j.status !== 'done' && j.status !== 'error' && j.status !== 'cancelled')
}

export function retryFailedYouTubeJobs(): number {
  let count = 0
  for (const job of state.jobs) {
    if (job.status === 'error') {
      job.status = 'queued'
      job.attempt = 0
      job.retryInSec = 0
      job.error = ''
      job.downloadedBytes = 0
      job.uploadPercent = 0
      count++
    }
  }
  if (count > 0) {
    queuePaused = false
    void pumpQueue()
  }
  return count
}

async function fetchCover(urls: string[], signal: AbortSignal): Promise<Blob | null> {
  for (const url of new Set(urls.filter(Boolean))) {
    signal.throwIfAborted()
    try {
      const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) })
      if (!res.ok) continue
      const blob = await res.blob()
      if (!blob.size || blob.size > 8 * 1024 * 1024) continue
      const bytes = new Uint8Array(await blob.slice(0, 4).arrayBuffer())
      if (bytes[0] === 255 && bytes[1] === 216) return blob.slice(0, blob.size, 'image/jpeg')
      if (bytes[0] === 137 && bytes[1] === 80) return blob.slice(0, blob.size, 'image/png')
    } catch {
      signal.throwIfAborted()
    }
  }
  return null
}

async function tryUploadTrackCover(
  trackPath: string,
  folder: string,
  blob: Blob,
  saveFolderCover: boolean,
): Promise<void> {
  try {
    // Always save per-track sidecar cover (<track>.jpg/.png) so single YouTube tracks get their own art.
    await saveCoverSidecar(trackPath, blob, true)
    if (saveFolderCover && !savedCoverFolders.has(folder)) {
      const ext = blob.type.includes('png') ? 'png' : 'jpg'
      const file = new File([blob], `cover.${ext}`, { type: blob.type })
      await uploadFilesToCard(folder, [{ relPath: `cover.${ext}`, file }])
      savedCoverFolders.add(folder)
    }
  } catch {
    // Non-fatal: cover download failure must never fail the audio import.
  }
}

async function processJobOnce(job: YouTubeDownloadJob, signal: AbortSignal): Promise<void> {
  const mirrors = hostState.settings.invidiousMirrors
  if (!mirrors.length) {
    throw new Error('No Invidious mirrors configured')
  }

  job.status = 'resolving'
  job.error = ''
  job.downloadedBytes = 0
  job.uploadPercent = 0
  const details = await fetchInvidiousVideo(mirrors, job.videoId, signal)

  const artist = details.artist || job.author
  const title = details.trackTitle || job.title || details.title
  const baseName = sanitizeFilename(artist ? [artist, title].join(' - ') : title, details.videoId)

  const wantsHighestWav = job.quality === 'highest-wav'
  const primaryFormat =
    wantsHighestWav && details.bestAudio ? details.bestAudio : (details.bestM4a ?? details.bestAudio)
  if (!primaryFormat) throw new Error('No audio-only streams available for this video')

  let finalFile: File
  if (primaryFormat.isM4a) {
    job.formatLabel = `M4A · ${formatBitrate(primaryFormat.bitrate)}`.trim()
    job.status = 'downloading'
    job.totalBytes = primaryFormat.contentLength
    const { bytes } = await downloadStreamBytes(
      primaryFormat.streamUrl,
      (loaded, total) => {
        job.downloadedBytes = loaded
        if (total > 0) job.totalBytes = total
      },
      signal,
    )
    finalFile = new File([bytes], `${baseName}.m4a`, { type: 'audio/mp4' })
  } else {
    job.formatLabel =
      `${primaryFormat.encoding.toUpperCase() || 'AUDIO'} ${formatBitrate(primaryFormat.bitrate)} → WAV`.trim()
    job.status = 'downloading'
    job.totalBytes = primaryFormat.contentLength
    const { bytes } = await downloadStreamBytes(
      primaryFormat.streamUrl,
      (loaded, total) => {
        job.downloadedBytes = loaded
        if (total > 0) job.totalBytes = total
      },
      signal,
    )
    signal.throwIfAborted()
    job.status = 'converting'
    try {
      finalFile = await convertAudioToWavInBrowser(bytes, baseName)
    } catch {
      signal.throwIfAborted()
      // Fallback to native M4A/AAC if browser cannot decode the stream format.
      if (!details.bestM4a) throw new Error('Client-side audio conversion failed')
      job.formatLabel = `M4A · ${formatBitrate(details.bestM4a.bitrate)} (fallback)`.trim()
      job.status = 'downloading'
      job.downloadedBytes = 0
      job.totalBytes = details.bestM4a.contentLength
      const fallback = await downloadStreamBytes(
        details.bestM4a.streamUrl,
        (loaded, total) => {
          job.downloadedBytes = loaded
          if (total > 0) job.totalBytes = total
        },
        signal,
      )
      finalFile = new File([fallback.bytes], `${baseName}.m4a`, { type: 'audio/mp4' })
    }
  }

  signal.throwIfAborted()
  const imageBase = details.mirror + '/vi/' + encodeURIComponent(job.videoId) + '/'
  const cover = await fetchCover(
    [
      details.thumbnailUrl,
      job.thumbnailUrl,
      imageBase + 'hqdefault.jpg',
      'https://i.ytimg.com/vi/' + encodeURIComponent(job.videoId) + '/hqdefault.jpg',
    ],
    signal,
  )
  finalFile = await tagDownload(finalFile, { artist, title, album: details.album, cover })
  if (!cover) job.formatLabel += ' (cover unavailable)'
  signal.throwIfAborted()
  job.status = 'uploading'
  job.uploadPercent = 0
  const uploadResult = await uploadFilesToCard(
    job.targetFolder,
    [{ relPath: finalFile.name, file: finalFile }],
    (progress) => {
      if (progress.fileTotalBytes > 0) {
        job.uploadPercent = Math.min(100, Math.round((progress.fileLoadedBytes / progress.fileTotalBytes) * 100))
      }
    },
    { signal },
  )
  signal.throwIfAborted()
  if (uploadResult.cancelled) throw new Error('Cancelled')
  if (uploadResult.uploaded < 1) {
    throw new Error('Failed to upload converted audio to player')
  }

  job.savedPath = `${job.targetFolder}/${finalFile.name}`.replace(/\/+/g, '/')
  job.uploadPercent = 100
  job.status = 'done'

  if (cover) {
    const isPlaylistFolder = job.targetFolder !== buildTargetFolder()
    await tryUploadTrackCover(job.savedPath, job.targetFolder, cover, isPlaylistFolder)
  }
}

async function processJobWithRetry(job: YouTubeDownloadJob): Promise<void> {
  const controller = new AbortController()
  const cancelled = () => isJobCancelled(job.id) || controller.signal.aborted
  jobControllers.set(job.id, controller)
  try {
    for (let attempt = 1; attempt <= job.maxAttempts; attempt++) {
      if (cancelled()) {
        job.status = 'cancelled'
        job.retryInSec = 0
        return
      }
      job.attempt = attempt
      try {
        await processJobOnce(job, controller.signal)
        return
      } catch (err) {
        if (cancelled()) {
          job.status = 'cancelled'
          job.retryInSec = 0
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        job.error = msg
        const canRetry = attempt < job.maxAttempts && isRetryableYouTubeError(msg)
        if (!canRetry) {
          job.status = 'error'
          job.retryInSec = 0
          return
        }
        const waitMs = computeBackoffMs(attempt)
        job.status = 'waiting'
        let remainingMs = waitMs
        while (remainingMs > 0) {
          if (cancelled()) {
            job.status = 'cancelled'
            job.retryInSec = 0
            return
          }
          job.retryInSec = Math.ceil(remainingMs / 1000)
          const step = Math.min(1000, remainingMs)
          await sleep(step)
          remainingMs -= step
        }
        job.retryInSec = 0
      }
    }
  } finally {
    jobControllers.delete(job.id)
    cancelledJobIds.delete(job.id)
  }
}

async function pumpQueue(): Promise<void> {
  if (state.running || queuePaused) return
  state.running = true
  try {
    let processedAny = false
    for (;;) {
      const next = [...state.jobs].reverse().find((j) => j.status === 'queued')
      if (!next) break
      if (processedAny) {
        // Polite pacing delay between consecutive tracks to avoid rate limits/blocks.
        const pauseMs = INTER_TRACK_DELAY_MS + Math.round(Math.random() * JITTER_MS)
        next.status = 'waiting'
        next.retryInSec = Math.ceil(pauseMs / 1000)
        await sleep(pauseMs)
        next.retryInSec = 0
      }
      await processJobWithRetry(next)
      processedAny = true
      trimFinishedHistory()
    }
  } finally {
    state.running = false
  }
}
