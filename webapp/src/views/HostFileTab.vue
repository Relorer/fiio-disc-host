<script setup lang="ts">
/**
 * One retained Host file folder tab: own folder/history, selection, filter,
 * sort and scroll position. Both panes and all tabs share useHostFolder's
 * bounded listing cache; no whole-manifest read or filter happens here.
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { encodeCardPath, type ManifestEntry } from '../cardmode/scan'
import HostFileList from '../components/host/HostFileList.vue'
import {
  captureDropTransfer,
  clearHostDragPaths,
  decodeHostDrag,
  dragTypes,
  filterHostEntries,
  hasExternalFiles,
  hasHostDrag,
  HOST_DRAG_MIME,
  hostBreadcrumbs,
  hostDropFeedback,
  invalidHostDrop,
  normalizeHostPath,
  parentHostPath,
  sortHostEntries,
  wantsCopy,
  type HostDropState,
  type HostFileTabApi,
  type HostSelectionItem,
  type HostSortDirection,
  type HostSortKey,
  type HostTabInfo,
} from '../domain/hostFiles'
import { locale, t } from '../i18n'
import { useHostFolder } from '../stores/hostFolders'
import type { UploadItemWithHandle } from '../stores/uploads'
import UiIcon from '../ui/UiIcon.vue'
import UiIconButton from '../ui/UiIconButton.vue'
import UiSelect from '../ui/UiSelect.vue'
import UiTextButton from '../ui/UiTextButton.vue'
import UiTextField from '../ui/UiTextField.vue'

const props = withDefaults(defineProps<{ tabId: string; initialFolder?: string; active: boolean }>(), {
  initialFolder: '/',
})

const emit = defineEmits<{
  update: [info: HostTabInfo]
  preview: [context: { entry: ManifestEntry; legacy: boolean }]
  transfer: [request: { paths: string[]; destination: string; copy: boolean }]
  upload: [request: { destination: string; items: UploadItemWithHandle[] }]
  notify: [notice: { text: string; error?: boolean }]
}>()

interface ListApi {
  scrollTo(top: number): void
  restoreScroll(): void
}

const folder = ref(normalizeHostPath(props.initialFolder))
const { entries, loading, failed, legacy, refresh } = useHostFolder(folder)
const history = ref<string[]>([])
const selected = ref<Set<string>>(new Set())
const lastClickedPath = ref<string | null>(null)
const filter = ref('')
const sortKey = ref<HostSortKey>('name')
const sortDir = ref<HostSortDirection>('asc')
const rootDropState = ref<HostDropState | null>(null)
const view = ref<'grid' | 'list'>('grid')
const list = ref<ListApi | null>(null)
const crumbNav = ref<HTMLElement | null>(null)

const crumbs = computed(() => hostBreadcrumbs(folder.value))
const listEntries = computed(() =>
  sortHostEntries(filterHostEntries(entries.value, filter.value), sortKey.value, sortDir.value, locale.value),
)
const allVisibleSelected = computed(
  () => listEntries.value.length > 0 && listEntries.value.every((entry) => selected.value.has(entry.path)),
)
const sortLabel = computed(
  () => `${t('host_sort')}: ${t(sortDir.value === 'asc' ? 'host_sort_asc' : 'host_sort_desc')}`,
)
const selectionItems = computed<HostSelectionItem[]>(() =>
  entries.value
    .filter((entry) => selected.value.has(entry.path))
    .map((entry) => ({ path: entry.path, name: entry.name, isDir: Boolean(entry.is_dir) })),
)

function fileUrl(path: string): string {
  return `/files${encodeCardPath(path)}`
}

function emitUpdate(): void {
  emit('update', {
    folder: folder.value,
    selection: selectionItems.value,
    legacy: legacy.value,
    loading: loading.value,
    failed: failed.value,
    count: entries.value.length,
  })
}

watch([folder, selected, entries, legacy, loading, failed], emitUpdate, { immediate: true })
function revealCurrentCrumb(): void {
  const nav = crumbNav.value
  if (nav) nav.scrollLeft = nav.scrollWidth
}

let crumbObserver: ResizeObserver | null = null
onMounted(() => {
  emitUpdate()
  void nextTick(revealCurrentCrumb)
  if (crumbNav.value && typeof ResizeObserver === 'function') {
    crumbObserver = new ResizeObserver(() => revealCurrentCrumb())
    crumbObserver.observe(crumbNav.value)
  }
})
onBeforeUnmount(() => {
  crumbObserver?.disconnect()
  crumbObserver = null
})
watch(crumbs, () => revealCurrentCrumb(), { flush: 'post' })

// KeepAlive preserves each tab when the user leaves Card. Verify the
// visible directories on return without discarding scroll or selection.
let returning = false
onDeactivated(() => {
  returning = true
})
onActivated(() => {
  if (returning && props.active) void refresh()
  returning = false
  void nextTick(() => {
    list.value?.restoreScroll()
    revealCurrentCrumb()
  })
})

watch([entries, loading], () => {
  if (loading.value) return
  const present = new Set(entries.value.map((entry) => entry.path))
  const next = new Set([...selected.value].filter((path) => present.has(path)))
  if (next.size !== selected.value.size) selected.value = next
})

function scrollListTo(top: number): void {
  void nextTick(() => list.value?.scrollTo(top))
}

watch(
  () => props.active,
  (active) => {
    if (!active) return
    void nextTick(() => {
      list.value?.restoreScroll()
      revealCurrentCrumb()
    })
  },
)

watch([filter, sortKey, sortDir], () => {
  scrollListTo(0)
})

function setView(next: 'grid' | 'list'): void {
  if (view.value === next) return
  view.value = next
}

function navigate(path: string): void {
  const target = normalizeHostPath(path)
  if (target === folder.value) return
  history.value = [...history.value, folder.value]
  folder.value = target
  selected.value = new Set()
  lastClickedPath.value = null
  scrollListTo(0)
}

function goBack(): void {
  const previous = history.value.at(-1)
  if (previous === undefined) return
  history.value = history.value.slice(0, -1)
  folder.value = previous
  selected.value = new Set()
  lastClickedPath.value = null
  scrollListTo(0)
}

function goUp(): void {
  if (folder.value === '/') return
  navigate(parentHostPath(folder.value))
}

function toggleSortDir(): void {
  sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
}

function onRowClick(entry: ManifestEntry, event: MouseEvent): void {
  const path = entry.path
  const items = listEntries.value
  if (event.shiftKey && lastClickedPath.value) {
    const from = items.findIndex((item) => item.path === lastClickedPath.value)
    const to = items.findIndex((item) => item.path === path)
    if (from >= 0 && to >= 0) {
      const [low, high] = from <= to ? [from, to] : [to, from]
      const next = event.ctrlKey || event.metaKey ? new Set(selected.value) : new Set<string>()
      for (let i = low; i <= high; ++i) {
        const item = items[i]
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
  selected.value = new Set([path])
  lastClickedPath.value = path
}

function toggleEntry(entry: ManifestEntry): void {
  const next = new Set(selected.value)
  if (next.has(entry.path)) next.delete(entry.path)
  else next.add(entry.path)
  selected.value = next
  lastClickedPath.value = entry.path
}

function selectAllVisible(): void {
  const next = new Set(selected.value)
  for (const entry of listEntries.value) next.add(entry.path)
  if (next.size !== selected.value.size) selected.value = next
}

function toggleSelectAll(): void {
  const next = new Set(selected.value)
  if (allVisibleSelected.value) {
    for (const entry of listEntries.value) next.delete(entry.path)
  } else {
    for (const entry of listEntries.value) next.add(entry.path)
  }
  selected.value = next
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  if (target.closest('input, textarea, select')) return true
  return Boolean(target.closest('[contenteditable]:not([contenteditable="false"])'))
}

function onTabKeydown(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
  if (event.key.toLowerCase() !== 'a') return
  if (isEditableTarget(event.target)) return
  event.preventDefault()
  selectAllVisible()
}

function openEntry(entry: ManifestEntry): void {
  if (entry.is_dir) navigate(entry.path)
  else emit('preview', { entry, legacy: legacy.value })
}

function handleDrop(destination: string, event: DragEvent): void {
  const transfer = event.dataTransfer
  if (!transfer) return
  const types = dragTypes(transfer)
  if (hasHostDrag(types)) {
    const paths = decodeHostDrag(transfer.getData(HOST_DRAG_MIME))
    const copy = wantsCopy(event)
    clearHostDragPaths()
    if (invalidHostDrop(paths, destination)) return
    emit('transfer', { paths, destination, copy })
    return
  }
  if (hasExternalFiles(types)) {
    clearHostDragPaths()
    const resolve = captureDropTransfer(transfer)
    void resolve()
      .then((items) => {
        if (items.length) emit('upload', { destination, items })
      })
      .catch(() => emit('notify', { text: t('host_drop_failed'), error: true }))
  }
}

function onFolderDrop(destination: string, event: DragEvent): void {
  rootDropState.value = null
  handleDrop(destination, event)
}

function onRootDragOver(event: DragEvent): void {
  const feedback = hostDropFeedback(dragTypes(event.dataTransfer), folder.value, wantsCopy(event))
  if (!feedback) return
  event.preventDefault()
  rootDropState.value = feedback.state
  if (event.dataTransfer) event.dataTransfer.dropEffect = feedback.effect
}

function onRootDragLeave(): void {
  rootDropState.value = null
}

function onRootDrop(event: DragEvent): void {
  const types = dragTypes(event.dataTransfer)
  if (!hasHostDrag(types) && !hasExternalFiles(types)) return
  event.preventDefault()
  rootDropState.value = null
  handleDrop(folder.value, event)
}

function onRootDragEnd(): void {
  rootDropState.value = null
  clearHostDragPaths()
}

function remapPath(path: string, moves: ReadonlyMap<string, string>): string {
  for (let part = path; part && part !== '/'; part = parentHostPath(part)) {
    const target = moves.get(part)
    if (target) return target + path.slice(part.length)
  }
  return path
}

function removeSelection(paths: Iterable<string>): void {
  const remove = new Set(paths)
  const next = new Set([...selected.value].filter((path) => !remove.has(path)))
  if (next.size !== selected.value.size) selected.value = next
}

function applyMoved(moves: ReadonlyMap<string, string>, completed: ReadonlySet<string>): void {
  if (moves.size) {
    const next = new Set<string>()
    for (const path of selected.value) {
      if (completed.has(path)) continue
      next.add(remapPath(path, moves))
    }
    selected.value = next
    const remappedFolder = remapPath(folder.value, moves)
    history.value = history.value.map((entry) => remapPath(entry, moves))
    if (remappedFolder !== folder.value) {
      folder.value = remappedFolder
    }
  } else if (completed.size) {
    removeSelection(completed)
  }
}

function applyDeleted(deleted: ReadonlySet<string>): void {
  if (!deleted.size) return
  function removedAncestor(path: string) {
    for (let part = path; part && part !== '/'; part = parentHostPath(part)) {
      if (deleted.has(part)) return part
    }
    return null
  }
  const next = new Set([...selected.value].filter((path) => !removedAncestor(path)))
  selected.value = next
  const leaving = removedAncestor(folder.value)
  history.value = history.value.filter((path) => !removedAncestor(path))
  if (leaving) {
    folder.value = parentHostPath(leaving)
    selected.value = new Set()
    lastClickedPath.value = null
    scrollListTo(0)
  }
}

function getFolder(): string {
  return folder.value
}

function getSelection(): HostSelectionItem[] {
  return selectionItems.value
}

function getExistingNames(): string[] {
  return entries.value.map((entry) => entry.name)
}

const api: HostFileTabApi & { navigate: (path: string) => void } = {
  getFolder,
  getSelection,
  getExistingNames,
  removeSelection,
  applyMoved,
  applyDeleted,
  refresh: () => void refresh(),
  navigate,
}
defineExpose(api)
</script>

<template>
  <div
    data-testid="host-file-tab"
    :data-view="view"
    :data-drop-state="rootDropState ?? undefined"
    class="relative flex min-h-0 min-w-0 flex-1 flex-col gap-8 rounded-10 transition-shadow"
    :class="
      rootDropState === 'invalid'
        ? 'cursor-not-allowed bg-notice/10 ring-2 ring-notice ring-inset'
        : rootDropState === 'valid'
          ? 'bg-accent/5 ring-2 ring-accent ring-inset'
          : ''
    "
    @dragover="onRootDragOver"
    @dragleave="onRootDragLeave"
    @drop="onRootDrop"
    @dragend="onRootDragEnd"
    @keydown="onTabKeydown"
  >
    <div
      v-if="rootDropState"
      class="pointer-events-none absolute inset-0 z-30 rounded-10 border-2"
      :class="rootDropState === 'invalid' ? 'border-notice bg-notice/5' : 'border-accent bg-accent/5'"
      aria-hidden="true"
    ></div>
    <div class="flex min-w-0 flex-nowrap items-center gap-2">
      <button
        type="button"
        class="grid size-(--ui-compact) shrink-0 place-items-center rounded-full border border-line bg-surface text-secondary hover:bg-hover hover:text-ink disabled:opacity-40"
        :disabled="!history.length"
        :aria-label="t('host_back')"
        :title="t('host_back')"
        @click="goBack"
      >
        <UiIcon name="back" class="size-14" />
      </button>
      <button
        type="button"
        class="grid size-(--ui-compact) shrink-0 place-items-center rounded-full border border-line bg-surface text-secondary hover:bg-hover hover:text-ink disabled:opacity-40"
        :disabled="folder === '/'"
        :aria-label="t('host_up')"
        :title="t('host_up')"
        @click="goUp"
      >
        <UiIcon name="arrow" class="size-14 -rotate-90" />
      </button>
      <nav
        ref="crumbNav"
        :aria-label="t('files_breadcrumbs')"
        class="flex min-w-0 flex-1 [scrollbar-width:none] flex-nowrap items-center gap-2 overflow-x-auto overflow-y-hidden text-footnote whitespace-nowrap [&::-webkit-scrollbar]:hidden"
      >
        <template v-for="(crumb, index) in crumbs" :key="crumb.path">
          <span v-if="index" aria-hidden="true" class="shrink-0 text-muted">/</span>
          <button
            v-if="crumb.path !== folder"
            type="button"
            class="max-w-[min(160px,100%)] shrink-0 truncate rounded-6 px-5 py-2 text-secondary hover:bg-hover hover:text-ink"
            @click="navigate(crumb.path)"
          >
            {{ crumb.name ?? t('host_root') }}
          </button>
          <strong
            v-else
            class="max-w-[min(200px,100%)] shrink-0 truncate px-5 py-2 font-semibold text-ink"
            aria-current="page"
          >
            {{ crumb.name ?? t('host_root') }}
          </strong>
        </template>
      </nav>
      <button
        type="button"
        class="grid size-(--ui-compact) shrink-0 place-items-center rounded-full border border-line bg-surface text-secondary hover:bg-hover hover:text-ink"
        :aria-label="t('refresh')"
        :title="t('refresh')"
        @click="refresh()"
      >
        <UiIcon name="refresh" class="size-14" />
      </button>
      <button
        v-if="entries.length"
        type="button"
        class="ui-chip min-h-(--ui-compact) max-w-full shrink-0 truncate px-4 py-4 text-caption disabled:opacity-40"
        :disabled="!listEntries.length"
        :aria-pressed="allVisibleSelected"
        data-testid="host-select-all"
        @click="toggleSelectAll"
      >
        {{ t('host_select_all') }}
      </button>
    </div>

    <div class="flex min-w-0 flex-nowrap items-center gap-6">
      <UiTextField v-model="filter" :label="t('host_filter_placeholder')" variant="search" class="min-w-0 flex-1" />
      <UiSelect size="sm" class="max-w-full shrink-0">
        <select
          v-model="sortKey"
          :aria-label="t('host_sort')"
          class="ui-field h-(--ui-compact) max-w-full min-w-0 py-4 pr-24 text-footnote"
        >
          <option value="name">{{ t('host_sort_name') }}</option>
          <option value="size">{{ t('host_sort_size') }}</option>
          <option value="modified">{{ t('host_sort_modified') }}</option>
        </select>
      </UiSelect>
      <UiIconButton
        small
        icon="arrow"
        :label="sortLabel"
        :class="sortDir === 'desc' ? '-rotate-90' : 'rotate-90'"
        @click="toggleSortDir"
      />
      <div
        role="group"
        :aria-label="t('host_view')"
        class="flex shrink-0 items-center gap-2 rounded-full border border-line bg-surface p-2"
      >
        <UiIconButton
          small
          icon="grid"
          :label="t('host_view_grid')"
          :pressed="view === 'grid'"
          data-testid="host-view-grid"
          @click="setView('grid')"
        />
        <UiIconButton
          small
          icon="list"
          :label="t('host_view_list')"
          :pressed="view === 'list'"
          data-testid="host-view-list"
          @click="setView('list')"
        />
      </div>
    </div>

    <div class="relative flex min-h-0 min-w-0 flex-1 flex-col gap-8" :style="{ flex: '1 1 0%' }" data-host-file-area>
      <div v-if="failed && !entries.length" role="alert" class="ui-empty flex flex-col items-center gap-8">
        <span>{{ t('host_failed') }}</span>
        <UiTextButton @click="refresh()">{{ t('host_retry') }}</UiTextButton>
      </div>
      <template v-else>
        <p v-if="loading && !entries.length" role="status" class="ui-empty">{{ t('host_loading') }}</p>
        <p v-else-if="!entries.length" class="ui-empty">{{ t('host_empty') }}</p>
        <p v-else-if="!listEntries.length" class="ui-empty">{{ t('host_no_matches') }}</p>
        <HostFileList
          v-else
          ref="list"
          :entries="listEntries"
          :selected="selected"
          :file-url="fileUrl"
          :loading="loading"
          :view="view"
          @row-click="onRowClick"
          @row-open="openEntry"
          @toggle="toggleEntry"
          @folder-drop="onFolderDrop"
        />
        <p v-if="loading && entries.length" role="status" class="m-0 text-caption text-muted">
          {{ t('host_loading') }}
        </p>
        <p
          v-if="failed && entries.length"
          role="alert"
          class="m-0 flex flex-wrap items-center gap-8 text-caption text-notice"
        >
          <span>{{ t('host_failed') }}</span>
          <UiTextButton @click="refresh()">{{ t('host_retry') }}</UiTextButton>
        </p>
      </template>
      <p v-if="legacy" role="status" class="m-0 text-caption text-notice">{{ t('host_legacy') }}</p>
      <div
        v-if="rootDropState"
        class="pointer-events-none absolute inset-0 z-30 grid place-items-center"
        aria-hidden="true"
      >
        <span
          class="grid size-32 place-items-center rounded-full border-2 bg-surface shadow-md"
          :class="rootDropState === 'invalid' ? 'border-notice text-notice' : 'border-accent text-accent'"
          :data-drop-icon="rootDropState === 'invalid' ? 'ban' : 'check'"
          aria-hidden="true"
        >
          <UiIcon :name="rootDropState === 'invalid' ? 'ban' : 'check'" class="size-18" />
        </span>
      </div>
    </div>
  </div>
</template>
