<script setup lang="ts">
/**
 * Visual card folder picker for Settings → Media & folders, the Host file
 * manager and Mode settings. Host mode reads one folder at a time through
 * useHostFolder; the stock gateway keeps its shared-manifest browser.
 */
import { computed, onMounted, ref, watch } from 'vue'
import { encodeCardPath, type Manifest } from '../cardmode/scan'
import { hostNameProblem, normalizeHostPath, type HostNameProblem } from '../domain/hostFiles'
import { t, type MessageKey } from '../i18n'
import { connection } from '../stores/connection'
import { createFolderAt } from '../stores/hostFileActions'
import UiIcon from '../ui/UiIcon.vue'
import HostFolderPickerBrowser from './HostFolderPickerBrowser.vue'

const props = defineProps<{
  open: boolean
  initialPath?: string
  title?: string
  confirmLabel?: string
  isDisabled?: (path: string) => boolean
  host?: boolean
}>()
const emit = defineEmits<{
  close: []
  select: [path: string]
}>()

const effectiveHost = computed(() => props.host || connection.mediaServer)
const currentPath = ref('/')
const allDirs = ref<string[]>([])
const loading = ref(false)
const newFolderName = ref('')
const creating = ref(false)
const error = ref('')

const PROBLEM: Record<Exclude<HostNameProblem, null>, MessageKey> = {
  empty: 'files_name_empty',
  reserved: 'files_name_reserved',
  invalid: 'files_name_invalid',
}

function norm(p: string): string {
  return normalizeHostPath(p)
}

async function loadDirs(force = false): Promise<void> {
  if (effectiveHost.value) return
  loading.value = true
  error.value = ''
  try {
    const res = await fetch(force ? '/api/manifest?refresh=1' : '/api/manifest', {
      cache: force ? 'no-store' : 'no-cache',
    })
    if (!res.ok) {
      error.value = t('host_folders_failed')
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
    error.value = t('host_network_error')
  } finally {
    loading.value = false
  }
}

const breadcrumbs = computed(() => {
  const parts = currentPath.value.split('/').filter(Boolean)
  const crumbs = [{ name: t('host_root'), path: '/' }]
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
  if (creating.value) return
  if (effectiveHost.value) {
    const name = newFolderName.value
    const problem = hostNameProblem(name, currentPath.value)
    if (problem) {
      error.value = t(PROBLEM[problem])
      return
    }
    creating.value = true
    error.value = ''
    try {
      const result = await createFolderAt(currentPath.value, name)
      if (result.ok) {
        newFolderName.value = ''
        currentPath.value = result.path
      } else if (result.failure === 'conflict') error.value = t('files_exists')
      else if (result.failure === 'invalid') error.value = t('files_name_invalid')
      else if (result.failure === 'unsupported') error.value = t('host_create_failed')
      else error.value = t('host_network_error')
    } finally {
      creating.value = false
    }
    return
  }
  const name = newFolderName.value
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()
  if (!name) return
  creating.value = true
  error.value = ''
  const target = currentPath.value === '/' ? `/${name}` : `${currentPath.value}/${name}`
  try {
    const res = await fetch(`/files${encodeCardPath(target)}`, { method: 'MKCOL' })
    if (!res.ok && res.status !== 405 && res.status !== 409) {
      error.value = t('host_create_failed')
      return
    }
    newFolderName.value = ''
    if (!allDirs.value.includes(target)) allDirs.value = [...allDirs.value, target].sort()
    currentPath.value = target
  } catch {
    error.value = t('host_network_error')
  } finally {
    creating.value = false
  }
}

function selectCurrent(): void {
  emit('select', currentPath.value)
  emit('close')
}

function openDialog(): void {
  currentPath.value = norm(props.initialPath ?? '/')
  newFolderName.value = ''
  error.value = ''
  if (!effectiveHost.value) void loadDirs(false)
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) openDialog()
  },
)
watch(effectiveHost, () => {
  if (props.open) openDialog()
})

onMounted(() => {
  if (props.open) openDialog()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      role="dialog"
      aria-modal="true"
      :aria-label="title || t('host_choose_folder')"
      class="fixed inset-0 z-100 grid place-items-center bg-black/50 p-16 backdrop-blur-xs"
      @click.self="emit('close')"
      @keydown.esc.stop.prevent="emit('close')"
    >
      <div
        class="flex max-h-[86vh] w-full max-w-520 flex-col overflow-hidden rounded-16 border border-line bg-paper text-ink"
      >
        <header class="flex items-center justify-between gap-10 border-b border-line px-18 py-14">
          <strong class="truncate text-callout font-semibold">{{ title || t('host_choose_folder') }}</strong>
          <button
            type="button"
            class="grid size-28 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
            :aria-label="t('close')"
            @click="emit('close')"
          >
            <UiIcon name="close" class="size-16" />
          </button>
        </header>

        <HostFolderPickerBrowser
          v-if="effectiveHost"
          :path="currentPath"
          @navigate="currentPath = $event"
        />
        <template v-else>
          <nav
            class="flex flex-wrap items-center gap-4 border-b border-line bg-surface px-16 py-8 text-caption"
            :aria-label="t('files_breadcrumbs')"
          >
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
              :title="t('refresh')"
              :aria-label="t('refresh')"
              @click="loadDirs(true)"
            >
              <UiIcon name="refresh" class="size-13" />
            </button>
          </nav>

          <div class="min-h-180 flex-1 overflow-y-auto p-12">
            <p v-if="loading" role="status" class="m-8 text-footnote text-muted">{{ t('host_loading') }}</p>
            <p v-else-if="error" role="alert" class="m-8 text-footnote text-accent">{{ error }}</p>
            <div v-else-if="!childDirs.length" class="m-8 text-footnote text-muted">
              {{ t('host_no_subfolders') }}
              <code class="text-ink">{{ currentPath }}</code>
            </div>
            <div v-else class="grid gap-4">
              <button
                v-for="dir in childDirs"
                :key="dir.path"
                type="button"
                class="flex min-h-(--ui-control) items-center gap-10 rounded-10 px-12 py-9 text-left text-body hover:bg-soft"
                @click="currentPath = dir.path"
              >
                <UiIcon name="folder" class="size-17 shrink-0 text-accent" />
                <span class="min-w-0 flex-1 truncate">{{ dir.name }}</span>
                <UiIcon name="arrow" class="size-13 shrink-0 text-muted" />
              </button>
            </div>
          </div>
        </template>

        <form class="border-t border-line bg-surface px-14 py-10" @submit.prevent="createFolder">
          <div class="flex gap-8">
            <input
              v-model="newFolderName"
              type="text"
              :placeholder="t('host_new_folder_placeholder')"
              :aria-label="t('files_folder_name')"
              class="min-w-0 flex-1 rounded-8 border border-line bg-raised px-10 py-6 text-footnote text-ink"
            />
            <button
              type="submit"
              :disabled="!newFolderName || creating"
              class="shrink-0 rounded-8 border border-line bg-raised px-12 py-6 text-footnote font-medium hover:bg-hover disabled:opacity-40"
            >
              {{ t('files_create') }}
            </button>
          </div>
          <p v-if="error && !effectiveHost" role="alert" class="m-0 mt-6 text-footnote text-accent">{{ error }}</p>
          <p v-if="error && effectiveHost" role="alert" class="m-0 mt-6 text-footnote text-accent">{{ error }}</p>
        </form>

        <footer class="flex items-center justify-between gap-10 border-t border-line px-16 py-12">
          <code class="min-w-0 flex-1 truncate text-caption text-muted">{{ currentPath }}</code>
          <div class="flex shrink-0 gap-8">
            <button
              type="button"
              class="rounded-full border border-line bg-surface px-14 py-7 text-footnote hover:bg-hover"
              @click="emit('close')"
            >
              {{ t('files_cancel') }}
            </button>
            <button
              type="button"
              :disabled="isDisabled?.(currentPath) || creating"
              class="rounded-full bg-accent px-16 py-7 text-footnote font-semibold text-white hover:opacity-90 disabled:opacity-40"
              @click="selectCurrent"
            >
              {{ confirmLabel ?? t('host_select_folder') }}
            </button>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
