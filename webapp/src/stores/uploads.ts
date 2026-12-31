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
  createOnly?: boolean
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
  currentPath?: string
  transport?: 'usb' | 'wifi'
  fallbackReason?: string
  uploaded: number
  failed: number
  startedAt: number
  finishedAt: number | null
  files?: UploadJobFile[]
}

export interface UploadItemWithHandle extends UploadItem {
  handle?: FileSystemFileHandle
}

const STORAGE_KEY = 'fiio-disc-host.uploads.v1'
const HANDLE_DB = 'fiio-disc-host-upload-handles'
const HANDLE_STORE = 'handles'
const controllers = new Map<string, AbortController>()

function openHandleDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(HANDLE_DB, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(HANDLE_STORE)) {
          req.result.createObjectStore(HANDLE_STORE)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function saveHandles(jobId: string, items: readonly UploadItemWithHandle[]): Promise<void> {
  const withHandles = items.filter((it) => it.handle)
  if (!withHandles.length) return
  const db = await openHandleDb()
  if (!db) return
  try {
    const tx = db.transaction(HANDLE_STORE, 'readwrite')
    const store = tx.objectStore(HANDLE_STORE)
    for (const it of withHandles) {
      store.put(it.handle, `${jobId}::${it.relPath}`)
    }
  } catch {
    // Ignore IDB errors.
  } finally {
    db.close()
  }
}

async function loadHandle(jobId: string, relPath: string): Promise<FileSystemFileHandle | null> {
  const db = await openHandleDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(HANDLE_STORE, 'readonly')
      const req = tx.objectStore(HANDLE_STORE).get(`${jobId}::${relPath}`)
      req.onsuccess = () => resolve((req.result as FileSystemFileHandle | undefined) ?? null)
      req.onerror = () => resolve(null)
      tx.oncomplete = () => db.close()
    } catch {
      db.close()
      resolve(null)
    }
  })
}

async function deleteJobHandles(jobId: string): Promise<void> {
  const db = await openHandleDb()
  if (!db) return
  try {
    const tx = db.transaction(HANDLE_STORE, 'readwrite')
    const store = tx.objectStore(HANDLE_STORE)
    const prefix = `${jobId}::`
    const req = store.openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'))
    req.onsuccess = () => {
      const cursor = req.result
      if (!cursor) return
      if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) cursor.delete()
      cursor.continue()
    }
    tx.oncomplete = () => db.close()
  } catch {
    db.close()
  }
}

function loadPersistedJobs(): UploadJob[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as (UploadJob | null)[]
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((j): j is UploadJob => j !== null && typeof j.id === 'string' && typeof j.targetFolder === 'string')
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
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(unfinished))
  } catch {
    // Ignore storage errors.
  }
}

// Avoid serializing the whole queue for every short track in a folder.
let checkpoint: ReturnType<typeof setTimeout> | undefined
function checkpointProgress() {
  if (checkpoint !== undefined) return
  checkpoint = setTimeout(() => {
    checkpoint = undefined
    persistJobs()
  }, 1000)
}
if (typeof window !== 'undefined') window.addEventListener('pagehide', persistJobs)

export function uploadLocation(job: Pick<UploadJob, 'targetFolder' | 'currentPath' | 'currentName'>) {
  const relative = (job.currentPath || job.currentName).replace(/\\/g, '/').replace(/^\/+/, '')
  const split = relative.lastIndexOf('/')
  const base = job.targetFolder.replace(/\/+$/, '')
  return {
    name: relative.slice(split + 1),
    folder: (split < 0 ? base : base + '/' + relative.slice(0, split)) || '/',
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

export function formatUploadEta(remainingBytes: number, speedBps: number): string {
  if (remainingBytes <= 0 || speedBps <= 0 || !Number.isFinite(speedBps)) return ''
  const sec = Math.max(1, Math.round(remainingBytes / speedBps))
  if (sec < 60) return `~${sec}s left`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `~${min}m ${remSec}s left` : `~${min}m left`
  const hrs = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `~${hrs}h ${remMin}m left` : `~${hrs}h left`
}

let seq = 0

/** Cancel an active or interrupted upload job immediately. */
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
    void deleteJobHandles(jobId)
    persistJobs()
  }
}

/**
 * Starts uploading files in the background without tying lifecycle to any view.
 * Resolves when the batch completes so callers can optionally refresh their own list.
 */
export async function startUpload(
  targetFolder: string,
  items: readonly UploadItemWithHandle[],
): Promise<{ uploaded: number; failed: number }> {
  if (!items.length) return { uploaded: 0, failed: 0 }
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)
  const id = `up-${Date.now().toString(36)}-${++seq}`
  const controller = new AbortController()
  controllers.set(id, controller)
  void saveHandles(id, items)

  const jobFiles: UploadJobFile[] = items.map((it) => ({
    relPath: it.relPath,
    createOnly: it.createOnly,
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
    currentPath: items[0]?.relPath,
    uploaded: 0,
    failed: 0,
    startedAt: Date.now(),
    finishedAt: null,
    files: jobFiles,
  })
  state.jobs.unshift(job)
  if (state.jobs.length > 30)
    state.jobs = state.jobs.filter(
      (item, index) => index < 30 || item.status === 'uploading' || item.status === 'interrupted',
    )
  const byPath = new Map(job.files?.map((file) => [file.relPath, file]))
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
        if (p.currentName) {
          job.currentName = p.currentName
          job.currentPath = items[p.doneFiles]?.relPath
        }
        if (p.transport) job.transport = p.transport
        job.fallbackReason = p.fallbackReason
      },
      {
        signal: controller.signal,
        onFileDone: (relPath) => {
          const entry = byPath.get(relPath)
          if (entry) entry.done = true
          job.uploaded++
          checkpointProgress()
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
    void deleteJobHandles(id)
    persistJobs()
  }
}

let autoResumeStarted = false

/** Try to automatically resume interrupted jobs using saved FileSystemFileHandles. */
export async function autoResumeInterruptedUploads(): Promise<void> {
  if (autoResumeStarted) return
  autoResumeStarted = true
  const interrupted = state.jobs.filter((j) => j.status === 'interrupted')
  for (const job of interrupted) {
    const remaining = (job.files ?? []).filter((f) => !f.done)
    if (!remaining.length) {
      state.jobs = state.jobs.filter((j) => j.id !== job.id)
      void deleteJobHandles(job.id)
      persistJobs()
      continue
    }
    const items: UploadItemWithHandle[] = []
    for (const entry of remaining) {
      const handle = await loadHandle(job.id, entry.relPath)
      if (!handle) continue
      try {
        const perm = await (
          handle as FileSystemFileHandle & { queryPermission?: (opts: { mode: string }) => Promise<string> }
        ).queryPermission?.({ mode: 'read' })
        if (perm !== undefined && perm !== 'granted') continue
        const file = await handle.getFile()
        if (file.size === entry.size) items.push({ relPath: entry.relPath, createOnly: entry.createOnly, file, handle })
      } catch {
        // File moved, deleted, or permission denied — leave interrupted for manual Resume/Cancel.
      }
    }
    if (items.length === remaining.length && job.status === 'interrupted') {
      state.jobs = state.jobs.filter((j) => j.id !== job.id)
      void deleteJobHandles(job.id)
      persistJobs()
      void startUpload(job.targetFolder, items)
    }
  }
}

/**
 * Try resuming an interrupted job from saved FileSystemFileHandles first
 * (using the Resume button click as the required browser user gesture).
 * Returns true if handles were resumed, false if the caller should open a file picker.
 */
export async function resumeUploadFromHandles(jobId: string): Promise<boolean> {
  const job = state.jobs.find((j) => j.id === jobId)
  if (!job || job.status !== 'interrupted') return false
  const remaining = (job.files ?? []).filter((f) => !f.done)
  if (!remaining.length) return false
  const items: UploadItemWithHandle[] = []
  for (const entry of remaining) {
    const handle = await loadHandle(job.id, entry.relPath)
    if (!handle) continue
    try {
      const h = handle as FileSystemFileHandle & {
        queryPermission?: (opts: { mode: string }) => Promise<string>
        requestPermission?: (opts: { mode: string }) => Promise<string>
      }
      let perm = await h.queryPermission?.({ mode: 'read' })
      if (perm !== undefined && perm !== 'granted' && h.requestPermission) {
        perm = await h.requestPermission({ mode: 'read' })
      }
      if (perm !== undefined && perm !== 'granted') continue
      const file = await handle.getFile()
      if (file.size === entry.size) items.push({ relPath: entry.relPath, createOnly: entry.createOnly, file, handle })
    } catch {
      // Handle invalid or file moved/deleted.
    }
  }
  if (items.length !== remaining.length || !state.jobs.some((j) => j.id === jobId && j.status === 'interrupted'))
    return false
  state.jobs = state.jobs.filter((j) => j.id !== job.id)
  void deleteJobHandles(job.id)
  persistJobs()
  void startUpload(job.targetFolder, items)
  return true
}

/** Resume an interrupted job using re-selected files, skipping files already marked done. */
export async function resumeUpload(jobId: string, pickedFiles: FileList | File[]): Promise<void> {
  const job = state.jobs.find((j) => j.id === jobId)
  if (!job || job.status !== 'interrupted') return
  const list = Array.from(pickedFiles)
  const pending = new Map((job.files ?? []).filter((f) => !f.done).map((f) => [f.relPath, f]))
  const items: UploadItem[] = []
  for (const file of list) {
    const path = file.webkitRelativePath || file.name
    let match = pending.get(path)
    if (!match && !file.webkitRelativePath) {
      const candidates = [...pending.values()].filter((f) => f.name === file.name && f.size === file.size)
      if (candidates.length === 1) match = candidates[0]
    }
    if (!match || match.size !== file.size) continue
    items.push({ relPath: match.relPath, createOnly: match.createOnly, file })
    pending.delete(match.relPath)
  }
  if (!items.length) return
  if (pending.size) {
    job.files = [...pending.values()]
    job.totalFiles = pending.size
    job.totalBytes = job.files.reduce((sum, f) => sum + f.size, 0)
    job.loadedBytes = job.doneFiles = job.uploaded = 0
    job.currentPath = job.files[0]?.relPath
    job.currentName = job.files[0]?.name ?? ''
  } else {
    state.jobs = state.jobs.filter((j) => j.id !== jobId)
    void deleteJobHandles(jobId)
  }
  persistJobs()
  await startUpload(job.targetFolder, items)
}

export function clearFinishedUploads(): void {
  state.jobs = state.jobs.filter((j) => j.status === 'uploading' || j.status === 'interrupted')
  persistJobs()
}
