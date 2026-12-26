/**
 * Persistent background upload queue store.
 *
 * Keeps all active and recent file uploads alive across route transitions,
 * supports cancelling active jobs, and persists unfinished job metadata to
 * localStorage so interrupted uploads can be resumed after a page reload.
 */
import { computed, reactive, readonly } from 'vue'
import { uploadFilesToCard, type UploadItem, type UploadProgress } from './hostState'

export interface UploadJobFile {
  relPath: string
  name: string
  size: number
  done: boolean
}

export interface UploadJob {
  id: string
  targetFolder: string
  status: 'uploading' | 'done' | 'error' | 'cancelled' | 'interrupted'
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
  files?: UploadJobFile[]
}

const STORAGE_KEY = 'fiio-disc-host.uploads.v1'
const controllers = new Map<string, AbortController>()

function loadPersistedJobs(): UploadJob[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as UploadJob[]
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((j) => j && typeof j.id === 'string' && typeof j.targetFolder === 'string')
      .map((j) => (j.status === 'uploading' ? { ...j, status: 'interrupted' as const, speedBps: 0 } : j))
  } catch {
    return []
  }
}

const state = reactive({
  jobs: loadPersistedJobs(),
})

function persistJobs(): void {
  try {
    const unfinished = state.jobs.filter((j) => j.status === 'uploading' || j.status === 'interrupted')
    if (!unfinished.length) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(unfinished.slice(0, 10)))
  } catch {
    // Ignore storage errors.
  }
}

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

/** Cancel an active upload job immediately. */
export function cancelUpload(jobId: string): void {
  const controller = controllers.get(jobId)
  if (controller) {
    controller.abort()
    controllers.delete(jobId)
  }
  const job = state.jobs.find((j) => j.id === jobId)
  if (job && (job.status === 'uploading' || job.status === 'interrupted')) {
    job.status = 'cancelled'
    job.speedBps = 0
    job.finishedAt = Date.now()
    persistJobs()
  }
}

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
  const id = `up-${Date.now().toString(36)}-${++seq}`
  const controller = new AbortController()
  controllers.set(id, controller)

  const jobFiles: UploadJobFile[] = items.map((it) => ({
    relPath: it.relPath,
    name: it.file.name,
    size: it.file.size,
    done: false,
  }))

  const job: UploadJob = reactive({
    id,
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
    files: jobFiles,
  })
  state.jobs.unshift(job)
  if (state.jobs.length > 30) state.jobs.splice(30)
  persistJobs()

  try {
    const result = await uploadFilesToCard(
      targetFolder,
      [...items],
      (p: UploadProgress) => {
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
      },
      {
        signal: controller.signal,
        onFileDone: (relPath) => {
          const entry = job.files?.find((f) => f.relPath === relPath)
          if (entry) entry.done = true
          persistJobs()
        },
      },
    )
    job.uploaded = result.uploaded
    job.failed = result.failed
    if (result.cancelled || controller.signal.aborted) {
      job.status = 'cancelled'
    } else {
      job.status = result.failed > 0 && result.uploaded === 0 ? 'error' : 'done'
      job.loadedBytes = job.totalBytes
    }
    job.speedBps = 0
    job.finishedAt = Date.now()
    return { uploaded: result.uploaded, failed: result.failed }
  } catch {
    job.status = controller.signal.aborted ? 'cancelled' : 'error'
    job.failed = job.totalFiles - job.uploaded
    job.speedBps = 0
    job.finishedAt = Date.now()
    return { uploaded: job.uploaded, failed: job.failed }
  } finally {
    controllers.delete(id)
    persistJobs()
  }
}

/** Resume an interrupted job using re-selected files, skipping files already marked done. */
export async function resumeUpload(jobId: string, pickedFiles: FileList | File[]): Promise<void> {
  const job = state.jobs.find((j) => j.id === jobId)
  if (!job || job.status !== 'interrupted') return
  const list = Array.from(pickedFiles)
  const pending = new Set((job.files ?? []).filter((f) => !f.done).map((f) => `${f.name}\0${f.size}`))
  const items: UploadItem[] = list
    .filter((f) => !pending.size || pending.has(`${f.name}\0${f.size}`))
    .map((file) => {
      const match = job.files?.find((jf) => !jf.done && jf.name === file.name && jf.size === file.size)
      return { relPath: match?.relPath || file.name, file }
    })
  if (!items.length) return
  state.jobs = state.jobs.filter((j) => j.id !== jobId)
  persistJobs()
  await startUpload(job.targetFolder, items)
}

export function clearFinishedUploads(): void {
  state.jobs = state.jobs.filter((j) => j.status === 'uploading')
  persistJobs()
}
