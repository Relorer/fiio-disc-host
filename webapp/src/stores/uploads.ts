/**
 * Persistent background upload queue store.
 *
 * Keeps all active and recent file uploads alive across route transitions
 * so navigating between pages never interrupts or resets an upload.
 */
import { computed, reactive, readonly } from 'vue'
import { uploadFilesToCard, type UploadItem, type UploadProgress } from './hostState'

export interface UploadJob {
  id: string
  targetFolder: string
  status: 'uploading' | 'done' | 'error'
  doneFiles: number
  totalFiles: number
  loadedBytes: number
  totalBytes: number
  fileLoadedBytes: number
  fileTotalBytes: number
  speedBps: number
  currentName: string
  transport?: 'usb' | 'wifi'
  fallbackReason?: string
  uploaded: number
  failed: number
  startedAt: number
  finishedAt: number | null
}

const state = reactive({
  jobs: [] as UploadJob[],
})

export const uploadJobs = readonly(state)
export const hasActiveUploads = computed(() => state.jobs.some((j) => j.status === 'uploading'))
export const activeUploadCount = computed(() => state.jobs.filter((j) => j.status === 'uploading').length)

export function formatUploadBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

let seq = 0

/**
 * Starts uploading files in the background without tying lifecycle to any view.
 * Resolves when the batch completes so callers can optionally refresh their own list.
 */
export async function startUpload(
  targetFolder: string,
  items: readonly UploadItem[],
): Promise<{ uploaded: number; failed: number }> {
  if (!items.length) return { uploaded: 0, failed: 0 }
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)
  const job: UploadJob = reactive({
    id: `up-${Date.now().toString(36)}-${++seq}`,
    targetFolder,
    status: 'uploading',
    doneFiles: 0,
    totalFiles: items.length,
    loadedBytes: 0,
    totalBytes,
    fileLoadedBytes: 0,
    fileTotalBytes: 0,
    speedBps: 0,
    currentName: items[0]?.file.name ?? '',
    uploaded: 0,
    failed: 0,
    startedAt: Date.now(),
    finishedAt: null,
  })
  state.jobs.unshift(job)
  if (state.jobs.length > 30) state.jobs.splice(30)

  try {
    const result = await uploadFilesToCard(targetFolder, [...items], (p: UploadProgress) => {
      job.doneFiles = p.doneFiles
      job.totalFiles = p.totalFiles
      job.loadedBytes = p.loadedBytes
      job.totalBytes = p.totalBytes
      job.fileLoadedBytes = p.fileLoadedBytes
      job.fileTotalBytes = p.fileTotalBytes
      job.speedBps = p.speedBps
      job.currentName = p.currentName
      if (p.transport) job.transport = p.transport
      job.fallbackReason = p.fallbackReason
    })
    job.uploaded = result.uploaded
    job.failed = result.failed
    job.status = result.failed > 0 && result.uploaded === 0 ? 'error' : 'done'
    job.loadedBytes = job.totalBytes
    job.speedBps = 0
    job.finishedAt = Date.now()
    return result
  } catch {
    job.status = 'error'
    job.failed = job.totalFiles - job.uploaded
    job.speedBps = 0
    job.finishedAt = Date.now()
    return { uploaded: job.uploaded, failed: job.failed }
  }
}

export function clearFinishedUploads(): void {
  state.jobs = state.jobs.filter((j) => j.status === 'uploading')
}
