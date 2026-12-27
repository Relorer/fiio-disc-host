<script setup lang="ts">
/**
 * Visual SD-card folder picker modal for Settings → Media & folders.
 * Lists folders from /api/manifest, supports breadcrumb navigation, selecting
 * any directory, and creating new folders directly on the card via MKCOL.
 */
import { computed, onMounted, ref, watch } from 'vue'
import { encodeCardPath, type Manifest } from '../cardmode/scan'
import UiIcon from '../ui/UiIcon.vue'

const props = defineProps<{
  open: boolean
  initialPath?: string
  title?: string
  confirmLabel?: string
  isDisabled?: (path: string) => boolean
}>()
const emit = defineEmits<{
  close: []
  select: [path: string]
}>()

const currentPath = ref('/')
const allDirs = ref<string[]>([])
const loading = ref(false)
const newFolderName = ref('')
const creating = ref(false)
const error = ref('')

function norm(p: string): string {
  let clean = (p || '/').trim().replace(/\\/g, '/')
  if (!clean.startsWith('/')) clean = `/${clean}`
  clean = clean.replace(/\/+/g, '/')
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean
}

async function loadDirs(force = false): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const res = await fetch(force ? '/api/manifest?refresh=1' : '/api/manifest', {
      cache: force ? 'no-store' : 'no-cache',
    })
    if (!res.ok) {
      error.value = 'Could not read SD card folders.'
      return
    }
    const manifest = (await res.json()) as Manifest
    const set = new Set<string>(['/'])
    for (const entry of manifest.entries) {
      if (entry.is_dir && entry.path && !entry.path.startsWith('/.')) {
        set.add(norm(entry.path))
      }
    }
    allDirs.value = [...set].sort((a, b) => a.localeCompare(b))
  } catch {
    error.value = 'Network error.'
  } finally {
    loading.value = false
  }
}

const breadcrumbs = computed(() => {
  const parts = currentPath.value.split('/').filter(Boolean)
  const crumbs = [{ name: 'SD Card', path: '/' }]
  let acc = ''
  for (const p of parts) {
    acc += `/${p}`
    crumbs.push({ name: p, path: acc })
  }
  return crumbs
})

const childDirs = computed(() => {
  const base = currentPath.value === '/' ? '' : currentPath.value
  const prefix = `${base}/`
  const children = new Set<string>()
  for (const dir of allDirs.value) {
    if (dir === currentPath.value || !dir.startsWith(prefix)) continue
    const rest = dir.slice(prefix.length)
    const slash = rest.indexOf('/')
    const name = slash >= 0 ? rest.slice(0, slash) : rest
    if (name && !name.startsWith('.')) children.add(name)
  }
  return [...children].sort((a, b) => a.localeCompare(b)).map((name) => ({ name, path: `${base}/${name}` }))
})

async function createFolder(): Promise<void> {
  const name = newFolderName.value.trim().replace(/[\\/:*?"<>|]+/g, ' ').trim()
  if (!name || creating.value) return
  creating.value = true
  error.value = ''
  const target = currentPath.value === '/' ? `/${name}` : `${currentPath.value}/${name}`
  try {
    const res = await fetch(`/files${encodeCardPath(target)}`, { method: 'MKCOL' })
    if (!res.ok && res.status !== 405 && res.status !== 409) {
      error.value = `Failed to create folder (HTTP ${res.status})`
      return
    }
    newFolderName.value = ''
    if (!allDirs.value.includes(target)) allDirs.value = [...allDirs.value, target].sort()
    currentPath.value = target
  } catch {
    error.value = 'Network error while creating folder.'
  } finally {
    creating.value = false
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      currentPath.value = norm(props.initialPath ?? '/')
      newFolderName.value = ''
      error.value = ''
      void loadDirs(false)
    }
  },
)

onMounted(() => {
  if (props.open) {
    currentPath.value = norm(props.initialPath ?? '/')
    void loadDirs(false)
  }
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      role="dialog"
      aria-modal="true"
      class="fixed inset-0 z-100 grid place-items-center bg-black/50 p-16 backdrop-blur-xs"
      @click.self="emit('close')"
    >
      <div class="flex max-h-[82vh] w-full max-w-520 flex-col overflow-hidden rounded-16 border border-line bg-paper text-ink shadow-2xl">
        <header class="flex items-center justify-between gap-10 border-b border-line px-18 py-14">
          <strong class="truncate text-callout font-semibold">{{ title || 'Choose folder on SD card' }}</strong>
          <button
            type="button"
            class="grid size-28 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
            aria-label="Close"
            @click="emit('close')"
          >
            <UiIcon name="close" class="size-16" />
          </button>
        </header>

        <!-- Breadcrumbs -->
        <nav class="flex flex-wrap items-center gap-4 border-b border-line bg-surface px-16 py-8 text-caption">
          <template v-for="(c, idx) in breadcrumbs" :key="c.path">
            <span v-if="idx > 0" class="text-muted">/</span>
            <button
              type="button"
              class="rounded-6 px-6 py-2 hover:bg-hover"
              :class="c.path === currentPath ? 'font-semibold text-accent' : 'text-ink'"
              @click="currentPath = c.path"
            >
              {{ c.name }}
            </button>
          </template>
          <button
            type="button"
            class="ml-auto rounded-6 px-6 py-2 text-muted hover:bg-hover hover:text-ink"
            title="Refresh"
            @click="loadDirs(true)"
          >
            <UiIcon name="refresh" class="size-13" />
          </button>
        </nav>

        <!-- Folder list -->
        <div class="min-h-180 flex-1 overflow-y-auto p-12">
          <p v-if="loading" class="m-8 text-footnote text-muted">Loading folders…</p>
          <p v-else-if="error" class="m-8 text-footnote text-accent">{{ error }}</p>
          <div v-else-if="!childDirs.length" class="m-8 text-footnote text-muted">
            No subfolders inside <code class="text-ink">{{ currentPath }}</code>.
          </div>
          <div v-else class="grid gap-4">
            <button
              v-for="dir in childDirs"
              :key="dir.path"
              type="button"
              class="flex items-center gap-10 rounded-10 px-12 py-9 text-left text-body hover:bg-soft"
              @click="currentPath = dir.path"
            >
              <UiIcon name="folder" class="size-17 shrink-0 text-accent" />
              <span class="min-w-0 flex-1 truncate">{{ dir.name }}</span>
              <UiIcon name="arrow" class="size-13 shrink-0 text-muted" />
            </button>
          </div>
        </div>

        <!-- Create new folder -->
        <form class="flex gap-8 border-t border-line bg-surface px-14 py-10" @submit.prevent="createFolder">
          <input
            v-model="newFolderName"
            type="text"
            placeholder="New folder name…"
            class="min-w-0 flex-1 rounded-8 border border-line bg-raised px-10 py-6 text-footnote text-ink"
          />
          <button
            type="submit"
            :disabled="!newFolderName.trim() || creating"
            class="shrink-0 rounded-8 border border-line bg-raised px-12 py-6 text-footnote font-medium hover:bg-hover disabled:opacity-40"
          >
            + Create
          </button>
        </form>

        <!-- Footer -->
        <footer class="flex items-center justify-between gap-10 border-t border-line px-16 py-12">
          <code class="min-w-0 flex-1 truncate text-caption text-muted">{{ currentPath }}</code>
          <div class="flex shrink-0 gap-8">
            <button
              type="button"
              class="rounded-full border border-line bg-surface px-14 py-7 text-footnote hover:bg-hover"
              @click="emit('close')"
            >
              Cancel
            </button>
            <button
              type="button"
              :disabled="isDisabled?.(currentPath)"
              class="rounded-full bg-accent px-16 py-7 text-footnote font-semibold text-white hover:opacity-90 disabled:opacity-40"
              @click="emit('select', currentPath); emit('close')"
            >
              {{ confirmLabel ?? 'Select folder' }}
            </button>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
