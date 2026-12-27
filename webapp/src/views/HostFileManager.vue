<script setup lang="ts">
/**
 * Full SD-card file manager shown as an optional subtab on the Card page.
 * Features: folder navigation, create folder (MKCOL), multi-select, delete
 * (with confirmation), drag-and-drop upload of whole files and folders via the
 * persistent background upload queue, and inline previews for images & video.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { encodeCardPath, type ManifestEntry } from '../cardmode/scan'
import { refreshCardAfterChange } from '../stores/hostState'
import { downloadFromPlayer } from '../stores/download'
import { getManifest, manifestSnapshot } from '../stores/manifestStore'
import { startUpload, type UploadItemWithHandle } from '../stores/uploads'
import UiIcon from '../ui/UiIcon.vue'
import FolderPickerDialog from './FolderPickerDialog.vue'

const IMG_EXT = /\.(jpe?g|png|gif|webp|bmp)$/i
const VID_EXT = /\.(mp4|m4v|mkv|webm|avi|mov)$/i
const AUD_EXT = /\.(mp3|flac|m4a|aac|ogg|oga|opus|wav)$/i

const entries = ref<ManifestEntry[]>([])
const currentPath = ref('/')
const selected = ref<Set<string>>(new Set())
const lastClickedPath = ref<string | null>(null)
const loading = ref(false)
const error = ref('')
const note = ref('')
const newFolder = ref('')
const pickingDestination = ref(false)
const moving = ref(false)
const previewItem = ref<ManifestEntry | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const dirInput = ref<HTMLInputElement | null>(null)

function norm(p: string): string {
  let clean = (p || '/').trim().replace(/\\/g, '/')
  if (!clean.startsWith('/')) clean = `/${clean}`
  clean = clean.replace(/\/+/g, '/')
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean
}

function parentDirOf(p: string): string {
  const n = norm(p)
  const slash = n.lastIndexOf('/')
  return slash <= 0 ? '/' : n.slice(0, slash)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

const isImage = (name: string) => IMG_EXT.test(name)
const isVideo = (name: string) => VID_EXT.test(name)
const isAudio = (name: string) => AUD_EXT.test(name)
const fileUrl = (path: string) => `/files${encodeCardPath(path)}`

function applyManifestEntries(raw: readonly ManifestEntry[]): void {
  entries.value = raw.map((e) => ({ ...e, path: norm(e.path) }))
}

async function load(force = false): Promise<void> {
  if (!entries.value.length && manifestSnapshot.value) {
    applyManifestEntries(manifestSnapshot.value.entries)
  }
  loading.value = !entries.value.length
  error.value = ''
  try {
    const manifest = await getManifest(force)
    if (!manifest) {
      if (!entries.value.length) error.value = 'Could not load SD card contents.'
      return
    }
    applyManifestEntries(manifest.entries)
  } catch {
    if (!entries.value.length) error.value = 'Network error.'
  } finally {
    loading.value = false
  }
}

watch(manifestSnapshot, (next) => {
  if (next?.entries) applyManifestEntries(next.entries)
})

const breadcrumbs = computed(() => {
  const parts = currentPath.value.split('/').filter(Boolean)
  const out = [{ name: 'SD Card', path: '/' }]
  let acc = ''
  for (const p of parts) {
    acc += `/${p}`
    out.push({ name: p, path: acc })
  }
  return out
})

const itemsHere = computed(() => {
  const cur = currentPath.value
  return entries.value
    .filter((e) => e.path !== cur && !e.name.startsWith('.') && parentDirOf(e.path) === cur)
    .sort((a, b) => {
      if (a.is_dir !== b.is_dir) return b.is_dir - a.is_dir
      return a.name.localeCompare(b.name)
    })
})

const allSelected = computed(
  () => itemsHere.value.length > 0 && itemsHere.value.every((e) => selected.value.has(e.path)),
)

function goTo(path: string): void {
  currentPath.value = norm(path)
  selected.value = new Set()
  lastClickedPath.value = null
}

function handleItemClick(entry: ManifestEntry, event: MouseEvent): void {
  const path = entry.path
  const list = itemsHere.value
  if (event.shiftKey && lastClickedPath.value) {
    const a = list.findIndex((e) => e.path === lastClickedPath.value)
    const b = list.findIndex((e) => e.path === path)
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a <= b ? [a, b] : [b, a]
      const next = event.ctrlKey || event.metaKey ? new Set(selected.value) : new Set<string>()
      for (let i = lo; i <= hi; ++i) {
        const item = list[i]
        if (item) next.add(item.path)
      }
      selected.value = next
      return
    }
  }
  if (event.ctrlKey || event.metaKey) {
    const next = new Set(selected.value)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    selected.value = next
    lastClickedPath.value = path
    return
  }
  // Single click selects only this item (Windows Explorer behaviour).
  selected.value = new Set([path])
  lastClickedPath.value = path
}

function handleItemDblClick(entry: ManifestEntry): void {
  if (entry.is_dir) goTo(entry.path)
  else previewItem.value = entry
}

function toggleSelectAll(): void {
  if (allSelected.value) {
    selected.value = new Set()
  } else {
    selected.value = new Set(itemsHere.value.map((e) => e.path))
  }
}

async function createDir(): Promise<void> {
  const name = newFolder.value
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()
  if (!name) return
  const target = currentPath.value === '/' ? `/${name}` : `${currentPath.value}/${name}`
  try {
    const res = await fetch(fileUrl(target), { method: 'MKCOL' })
    if (!res.ok && res.status !== 405 && res.status !== 409) {
      error.value = `Could not create folder (HTTP ${res.status})`
      return
    }
    newFolder.value = ''
    note.value = `Created ${name}`
    await load(true)
  } catch {
    error.value = 'Network error.'
  }
}

function invalidDestination(folder: string): boolean {
  if (folder === currentPath.value) return true
  for (const path of selected.value) {
    if (folder === path || folder.startsWith(path + '/')) return true
  }
  return false
}

async function moveSelected(folder: string): Promise<void> {
  if (moving.value || !selected.value.size || invalidDestination(folder)) return
  const targets = [...selected.value]
  const moved = new Map<string, string>()
  const failures: string[] = []
  moving.value = true
  error.value = note.value = ''
  try {
    for (const path of targets) {
      const name = path.slice(path.lastIndexOf('/') + 1)
      const dest = (folder === '/' ? '' : folder) + '/' + name
      try {
        const res = await fetch(fileUrl(path), {
          method: 'MOVE',
          headers: { Destination: fileUrl(dest), Overwrite: 'F' },
        })
        if (res.ok) moved.set(path, dest)
        else failures.push(name + (res.status === 412 ? ' (already exists)' : ` (HTTP ${res.status})`))
      } catch {
        failures.push(name + ' (network error)')
      }
    }
    for (const path of moved.keys()) selected.value.delete(path)
    if (moved.size) {
      note.value = `Moved ${moved.size} to ${folder}`
      await refreshCardAfterChange(new Set([...moved.keys(), ...moved.values()]))
    }
  } catch {
    failures.push('Refresh the card to see the changes.')
  } finally {
    if (failures.length) error.value = failures.join(', ')
    moving.value = false
  }
}

async function deleteSelected(): Promise<void> {
  const targets = [...selected.value]
  if (!targets.length) return
  const msg = targets.length === 1 ? `Delete "${targets[0]}"?` : `Delete ${targets.length} selected items?`
  if (!window.confirm(msg)) return
  const removed = new Set<string>()
  let fail = 0
  for (const path of targets) {
    try {
      const res = await fetch(fileUrl(path), { method: 'DELETE' })
      if (res.ok) removed.add(path)
      else fail++
    } catch {
      fail++
    }
  }
  selected.value = new Set()
  const ok = removed.size
  note.value = fail ? `Deleted ${ok}, failed ${fail}` : `Deleted ${ok}`
  if (ok) await refreshCardAfterChange(removed)
}

async function deleteSingle(entry: ManifestEntry): Promise<void> {
  if (!window.confirm(`Delete "${entry.name}"?`)) return
  try {
    const res = await fetch(fileUrl(entry.path), { method: 'DELETE' })
    if (res.ok) {
      note.value = `Deleted ${entry.name}`
      await refreshCardAfterChange(new Set([entry.path]))
    } else {
      error.value = `Delete failed (HTTP ${res.status})`
    }
  } catch {
    error.value = 'Network error.'
  }
}

async function collectDroppedEntry(entry: FileSystemEntry, prefix = ''): Promise<{ relPath: string; file: File }[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
    return [{ relPath: prefix ? `${prefix}/${file.name}` : file.name, file }]
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    const sub: { relPath: string; file: File }[] = []
    const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch.length) break
      for (const child of batch) {
        sub.push(...(await collectDroppedEntry(child, dirPrefix)))
      }
    }
    return sub
  }
  return []
}

async function onDrop(event: DragEvent): Promise<void> {
  event.preventDefault()
  const dt = event.dataTransfer
  if (!dt) return
  const uploadItems: UploadItemWithHandle[] = []
  // The drop data store is readable only during the synchronous event.
  // Capture every handle, entry and fallback File before the first await.
  const destination = currentPath.value
  const files = Array.from(dt.files)
  const sources = Array.from(dt.items)
    .filter((item) => item.kind === 'file')
    .map((item) => {
      const source = item as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }
      return {
        handle: source.getAsFileSystemHandle?.().catch(() => null),
        entry: 'webkitGetAsEntry' in item ? item.webkitGetAsEntry() : null,
        file: item.getAsFile(),
      }
    })
  for (const source of sources) {
    const handle = await source.handle
    if (handle?.kind === 'file' && source.file) {
      uploadItems.push({ relPath: source.file.name, file: source.file, handle: handle as FileSystemFileHandle })
    } else if (source.entry) {
      uploadItems.push(...(await collectDroppedEntry(source.entry)))
    } else if (source.file) {
      uploadItems.push({ relPath: source.file.name, file: source.file })
    }
  }
  if (!sources.length) {
    for (const file of files) uploadItems.push({ relPath: file.name, file })
  }
  if (!uploadItems.length) return
  note.value = `Queued ${uploadItems.length} file(s) for upload (see Uploads tab)`
  void startUpload(destination, uploadItems)
}

function onPickedFiles(files: FileList | null): void {
  if (!files?.length) return
  const items = Array.from(files).map((file) => ({
    relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    file,
  }))
  if (fileInput.value) fileInput.value.value = ''
  if (dirInput.value) dirInput.value.value = ''
  note.value = `Queued ${items.length} file(s) for upload (see Uploads tab)`
  void startUpload(currentPath.value, items)
}

function onWindowDragOver(event: DragEvent): void {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
}

function handleDrop(event: DragEvent) {
  void onDrop(event).catch(() => {
    error.value = 'Could not read the dropped files.'
  })
}

onMounted(() => {
  void load(false)
  window.addEventListener('dragover', onWindowDragOver)
  window.addEventListener('drop', handleDrop)
})
onBeforeUnmount(() => {
  window.removeEventListener('dragover', onWindowDragOver)
  window.removeEventListener('drop', handleDrop)
})
</script>

<template>
  <section class="flex min-w-0 flex-col gap-12">
    <FolderPickerDialog
      :open="pickingDestination"
      :initial-path="currentPath"
      :title="`Move selected items (${selected.size})`"
      confirm-label="Move here"
      :is-disabled="invalidDestination"
      @close="pickingDestination = false"
      @select="moveSelected"
    />
    <!-- Toolbar -->
    <div class="flex flex-wrap items-center gap-8 border-b border-line pb-12">
      <nav class="flex min-w-0 flex-1 flex-wrap items-center gap-4 text-footnote">
        <template v-for="(c, idx) in breadcrumbs" :key="c.path">
          <span v-if="idx > 0" class="text-muted">/</span>
          <button
            type="button"
            class="rounded-6 px-6 py-2 hover:bg-hover"
            :class="c.path === currentPath ? 'font-semibold text-accent' : 'text-ink'"
            @click="goTo(c.path)"
          >
            {{ c.name }}
          </button>
        </template>
      </nav>

      <input
        ref="fileInput"
        type="file"
        multiple
        class="hidden"
        @change="onPickedFiles(($event.target as HTMLInputElement).files)"
      />
      <input
        ref="dirInput"
        type="file"
        webkitdirectory
        multiple
        class="hidden"
        @change="onPickedFiles(($event.target as HTMLInputElement).files)"
      />
      <button
        type="button"
        class="inline-flex items-center gap-6 rounded-full border border-line bg-surface px-12 py-6 text-footnote hover:bg-hover"
        @click="fileInput?.click()"
      >
        <UiIcon name="upload" class="size-14" />
        <span>Upload files</span>
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-6 rounded-full border border-line bg-surface px-12 py-6 text-footnote hover:bg-hover"
        @click="dirInput?.click()"
      >
        <UiIcon name="folder" class="size-14" />
        <span>Upload folder</span>
      </button>
      <button
        type="button"
        class="grid size-30 place-items-center rounded-full border border-line bg-surface text-muted hover:bg-hover hover:text-ink"
        title="Refresh"
        @click="load(true)"
      >
        <UiIcon name="refresh" class="size-14" />
      </button>
    </div>

    <!-- New folder & bulk selection bar -->
    <div class="flex flex-wrap items-center gap-8">
      <form class="flex min-w-220 flex-1 gap-6" @submit.prevent="createDir">
        <input
          v-model="newFolder"
          type="text"
          placeholder="New folder name…"
          class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-10 py-6 text-footnote text-ink"
        />
        <button
          type="submit"
          :disabled="!newFolder.trim()"
          class="shrink-0 rounded-8 border border-line bg-surface px-12 py-6 text-footnote hover:bg-hover disabled:opacity-40"
        >
          + Folder
        </button>
      </form>

      <button
        type="button"
        :disabled="moving || !selected.size"
        class="rounded-full border border-line bg-surface px-12 py-5 text-caption font-medium hover:bg-hover disabled:opacity-45"
        @click="pickingDestination = true"
      >
        {{ moving ? 'Moving…' : 'Move…' }}
      </button>
      <button
        type="button"
        :disabled="moving || !selected.size"
        class="inline-flex shrink-0 items-center gap-6 rounded-full border px-12 py-5 text-caption font-medium transition-opacity"
        :class="
          selected.size
            ? 'border-accent/40 bg-accent/10 text-accent hover:bg-accent/20'
            : 'border-line bg-surface text-muted opacity-45'
        "
        @click="deleteSelected"
      >
        <UiIcon name="trash" class="size-13" />
        <span>Delete{{ selected.size ? ` (${selected.size})` : '' }}</span>
      </button>

      <label v-if="itemsHere.length" class="flex shrink-0 cursor-pointer items-center gap-6 text-caption text-muted">
        <input type="checkbox" :checked="allSelected" class="accent-accent" @change="toggleSelectAll" />
        <span>Select all</span>
      </label>
    </div>

    <p v-if="error" class="m-0 mb-10 text-footnote text-accent">{{ error }}</p>
    <p v-if="note" class="m-0 mb-10 text-footnote text-muted">{{ note }}</p>

    <p v-if="loading" class="m-0 text-footnote text-muted">Loading…</p>
    <p v-else-if="!itemsHere.length" class="m-0 py-20 text-center text-footnote text-muted">
      Empty folder. Drag &amp; drop files or folders here to upload.
    </p>
    <div v-else class="grid grid-cols-6 gap-12 wide:grid-cols-8 compact:grid-cols-4 phone:grid-cols-2">
      <div
        v-for="entry in itemsHere"
        :key="entry.path"
        role="button"
        tabindex="0"
        class="group relative flex cursor-pointer flex-col overflow-hidden rounded-12 border bg-raised transition-colors select-none"
        :class="
          selected.has(entry.path) ? 'border-accent bg-accent/10 ring-1 ring-accent/40' : 'border-line hover:bg-soft'
        "
        @click="handleItemClick(entry, $event)"
        @dblclick="handleItemDblClick(entry)"
      >
        <button
          type="button"
          class="absolute top-4 right-4 z-10 grid size-20 place-items-center rounded-full bg-black/45 text-white opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent"
          aria-label="Delete"
          :disabled="moving"
          @click.stop="deleteSingle(entry)"
        >
          <UiIcon name="trash" class="size-11" />
        </button>

        <div class="grid aspect-square w-full place-items-center overflow-hidden bg-soft">
          <img
            v-if="!entry.is_dir && isImage(entry.name)"
            :src="fileUrl(entry.path)"
            alt=""
            loading="lazy"
            class="size-full object-cover"
          />
          <video
            v-else-if="!entry.is_dir && isVideo(entry.name)"
            :src="`${fileUrl(entry.path)}#t=1`"
            preload="metadata"
            muted
            playsinline
            class="size-full object-cover"
          />
          <UiIcon
            v-else
            :name="entry.is_dir ? 'folder' : isAudio(entry.name) ? 'music' : 'album'"
            class="size-24"
            :class="entry.is_dir ? 'text-accent' : 'text-muted'"
          />
        </div>
        <div class="flex items-center justify-between gap-4 px-7 py-6">
          <button
            type="button"
            class="min-w-0 flex-1 cursor-pointer text-left hover:underline"
            :title="`Open ${entry.name}`"
            @click.stop="handleItemDblClick(entry)"
          >
            <span class="block truncate text-[12px] font-medium text-ink">{{ entry.name }}</span>
            <span class="block text-[10px] text-muted tabular-nums">{{
              entry.is_dir ? 'Folder' : formatBytes(entry.size)
            }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Lightweight preview dialog -->
    <Teleport to="body">
      <div
        v-if="previewItem"
        role="dialog"
        aria-modal="true"
        class="fixed inset-0 z-100 grid place-items-center bg-black/75 p-20 backdrop-blur-xs"
        @click.self="previewItem = null"
      >
        <div
          class="max-h-[90dvh] w-full max-w-820 overflow-hidden rounded-14 border border-line bg-paper p-14 text-ink"
        >
          <div class="mb-10 flex items-center justify-between gap-10">
            <strong class="truncate text-body">{{ previewItem.name }}</strong>
            <div class="flex items-center gap-8">
              <a
                :href="fileUrl(previewItem.path)"
                :download="previewItem.name"
                class="rounded-full border border-line bg-surface px-12 py-5 text-caption hover:bg-hover"
                @click.prevent="downloadFromPlayer(previewItem.path)"
              >
                Download
              </a>
              <button
                type="button"
                class="grid size-28 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
                @click="previewItem = null"
              >
                <UiIcon name="close" class="size-16" />
              </button>
            </div>
          </div>
          <img
            v-if="isImage(previewItem.name)"
            :src="fileUrl(previewItem.path)"
            alt=""
            class="mx-auto max-h-[72vh] rounded-8 object-contain"
          />
          <video
            v-else-if="isVideo(previewItem.name)"
            :src="fileUrl(previewItem.path)"
            controls
            autoplay
            class="max-h-[72vh] w-full rounded-8 bg-black"
          />
          <audio v-else-if="isAudio(previewItem.name)" :src="fileUrl(previewItem.path)" controls class="w-full" />
          <p v-else class="m-0 py-16 text-center text-footnote text-muted">
            {{ formatBytes(previewItem.size) }} — no inline preview available.
          </p>
        </div>
      </div>
    </Teleport>
  </section>
</template>
