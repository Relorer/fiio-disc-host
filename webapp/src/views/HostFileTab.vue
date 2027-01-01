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
  dragStillInside,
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
const searchOpen = ref(false)
const searchPanel = ref<HTMLElement | null>(null)
const searchButton = ref<HTMLButtonElement | null>(null)
const sortMenuOpen = ref(false)
const sortMenuRoot = ref<HTMLElement | null>(null)
const sortMenuButton = ref<HTMLButtonElement | null>(null)
const sortOptions: readonly HostSortKey[] = ['name', 'size', 'modified']

const crumbs = computed(() => hostBreadcrumbs(folder.value))
const listEntries = computed(() =>
  sortHostEntries(filterHostEntries(entries.value, filter.value), sortKey.value, sortDir.value, locale.value),
)
const sortDirectionLabel = computed(() => t(sortDir.value === 'asc' ? 'host_sort_asc' : 'host_sort_desc'))
const sortLabel = computed(() => `${t('host_sort')}: ${sortDirectionLabel.value}`)
const sortKeyLabel = computed(() =>
  t(sortKey.value === 'name' ? 'host_sort_name' : sortKey.value === 'size' ? 'host_sort_size' : 'host_sort_modified'),
)
const sortMenuLabel = computed(() => `${t('host_sort')}: ${sortKeyLabel.value}, ${sortDirectionLabel.value}`)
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
function onWindowDragEnd(): void {
  rootDropState.value = null
  clearHostDragPaths()
}
function onDocumentPointerDown(event: PointerEvent): void {
  if (!sortMenuOpen.value) return
  const target = event.target
  if (!(target instanceof Node) || !sortMenuRoot.value?.contains(target)) closeSortMenu()
}
onMounted(() => {
  emitUpdate()
  void nextTick(revealCurrentCrumb)
  if (crumbNav.value && typeof ResizeObserver === 'function') {
    crumbObserver = new ResizeObserver(() => revealCurrentCrumb())
    crumbObserver.observe(crumbNav.value)
  }
  window.addEventListener('dragend', onWindowDragEnd)
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
})
onBeforeUnmount(() => {
  crumbObserver?.disconnect()
  crumbObserver = null
  window.removeEventListener('dragend', onWindowDragEnd)
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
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

function sortKeyText(key: HostSortKey): string {
  return t(key === 'name' ? 'host_sort_name' : key === 'size' ? 'host_sort_size' : 'host_sort_modified')
}

function closeSortMenu(restoreFocus = false): void {
  if (!sortMenuOpen.value) return
  sortMenuOpen.value = false
  if (restoreFocus) void nextTick(() => sortMenuButton.value?.focus())
}

function setSortKey(key: HostSortKey): void {
  sortKey.value = key
  closeSortMenu(true)
}

function setSortDir(direction: HostSortDirection): void {
  sortDir.value = direction
  closeSortMenu(true)
}

function toggleSearch(): void {
  if (searchOpen.value) {
    closeSearch()
    return
  }
  searchOpen.value = true
  void nextTick(() => searchPanel.value?.querySelector<HTMLInputElement>('input')?.focus())
}

function closeSearch(): void {
  if (!searchOpen.value) return
  searchOpen.value = false
  void nextTick(() => searchButton.value?.focus())
}

function closeToolbarOverlays(): void {
  if (sortMenuOpen.value) closeSortMenu(true)
  else if (searchOpen.value) closeSearch()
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

function selectAll(): void {
  const next = new Set(selected.value)
  let changed = false
  for (const entry of listEntries.value) {
    if (next.has(entry.path)) continue
    next.add(entry.path)
    changed = true
  }
  if (changed) selected.value = next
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

function onRootDragLeave(event: DragEvent): void {
  if (dragStillInside(event)) return
  rootDropState.value = null
}

function onFolderDragTarget(target: { path: string; state: HostDropState } | null): void {
  if (target) rootDropState.value = null
}

function onMarqueeSelect(paths: string[]): void {
  selected.value = new Set(paths)
  lastClickedPath.value = null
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
  selectAll,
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
    class="host-file-tab relative flex min-h-0 min-w-0 flex-1 flex-col gap-8 rounded-10"
    :class="[rootDropState === 'invalid' ? 'cursor-not-allowed' : '', searchOpen ? 'host-search-open' : '']"
    @dragover="onRootDragOver"
    @dragleave="onRootDragLeave"
    @drop="onRootDrop"
    @dragend="onRootDragEnd"
  >
    <div
      v-if="rootDropState"
      class="pointer-events-none absolute inset-0 z-30 rounded-10 border-2"
      :class="rootDropState === 'invalid' ? 'border-notice bg-notice/5' : 'border-accent bg-accent/5'"
      data-drop-outline
      aria-hidden="true"
    ></div>
    <div
      class="host-toolbar-row relative flex min-w-0 flex-nowrap items-center"
      data-testid="host-tab-toolbar"
      @keydown.esc.stop.prevent="closeToolbarOverlays"
    >
      <button
        type="button"
        class="host-toolbar-button"
        :disabled="!history.length"
        :aria-label="t('host_back')"
        :title="t('host_back')"
        @click="goBack"
      >
        <UiIcon name="back" class="size-14" />
      </button>
      <button
        type="button"
        class="host-toolbar-button"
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
        class="host-toolbar-crumbs flex min-w-0 flex-1 [scrollbar-width:none] flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden text-caption whitespace-nowrap [&::-webkit-scrollbar]:hidden"
      >
        <template v-for="(crumb, index) in crumbs" :key="crumb.path">
          <span v-if="index" aria-hidden="true" class="shrink-0 text-muted">/</span>
          <button
            v-if="crumb.path !== folder"
            type="button"
            class="max-w-[min(140px,100%)] shrink-0 truncate rounded-6 px-4 py-1 text-secondary hover:bg-hover hover:text-ink"
            @click="navigate(crumb.path)"
          >
            {{ crumb.name ?? t('host_root') }}
          </button>
          <strong
            v-else
            class="max-w-[min(180px,100%)] shrink-0 truncate px-4 py-1 font-semibold text-ink"
            aria-current="page"
          >
            {{ crumb.name ?? t('host_root') }}
          </strong>
        </template>
      </nav>
      <div ref="searchPanel" class="host-toolbar-search min-w-0">
        <UiTextField v-model="filter" :label="t('host_filter_placeholder')" variant="search" class="min-w-0 flex-1" />
        <button
          type="button"
          class="host-search-close shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
          :aria-label="t('close')"
          :title="t('close')"
          @click="closeSearch"
        >
          <UiIcon name="close" class="size-13" />
        </button>
      </div>
      <button
        ref="searchButton"
        type="button"
        class="host-toolbar-button host-search-button"
        :aria-label="t('host_filter_placeholder')"
        :title="t('host_filter_placeholder')"
        :aria-expanded="searchOpen"
        :aria-pressed="searchOpen || filter.length > 0"
        data-testid="host-search-toggle"
        @click="toggleSearch"
      >
        <UiIcon name="search" class="size-14" />
      </button>
      <button
        type="button"
        class="host-toolbar-button"
        :aria-label="t('refresh')"
        :title="t('refresh')"
        @click="refresh()"
      >
        <UiIcon name="refresh" class="size-14" />
      </button>
      <UiSelect size="sm" class="host-toolbar-sort-select max-w-full shrink-0">
        <select
          v-model="sortKey"
          :aria-label="t('host_sort')"
          class="ui-field host-sort-select max-w-full min-w-0 py-2 pr-22 text-caption"
        >
          <option value="name">{{ t('host_sort_name') }}</option>
          <option value="size">{{ t('host_sort_size') }}</option>
          <option value="modified">{{ t('host_sort_modified') }}</option>
        </select>
      </UiSelect>
      <button
        type="button"
        class="host-toolbar-button host-toolbar-sort-dir"
        :aria-label="sortLabel"
        :title="sortLabel"
        @click="toggleSortDir"
      >
        <UiIcon name="arrow" class="size-14" :class="sortDir === 'desc' ? '-rotate-90' : 'rotate-90'" />
      </button>
      <div ref="sortMenuRoot" class="host-toolbar-sort-compact relative shrink-0">
        <button
          ref="sortMenuButton"
          type="button"
          class="host-toolbar-button"
          :aria-label="sortMenuLabel"
          :title="sortMenuLabel"
          aria-haspopup="menu"
          :aria-expanded="sortMenuOpen"
          data-testid="host-sort-menu"
          @click="sortMenuOpen = !sortMenuOpen"
        >
          <UiIcon name="sliders" class="size-14" />
        </button>
        <div
          v-if="sortMenuOpen"
          role="menu"
          :aria-label="t('host_sort')"
          class="host-sort-menu absolute top-full right-0 z-50 mt-4 w-160 rounded-12 border border-line bg-paper p-4 text-ink shadow-lg"
        >
          <p class="m-0 px-8 pt-4 pb-2 text-caption2 font-semibold tracking-caps text-muted uppercase">
            {{ t('host_sort') }}
          </p>
          <button
            v-for="key in sortOptions"
            :key="key"
            type="button"
            role="menuitemradio"
            :aria-checked="sortKey === key"
            class="host-sort-item"
            @click="setSortKey(key)"
          >
            <span class="grid size-14 shrink-0 place-items-center text-accent">
              <UiIcon v-if="sortKey === key" name="check" class="size-13" />
            </span>
            <span class="truncate">{{ sortKeyText(key) }}</span>
          </button>
          <div role="separator" class="mx-4 my-3 h-1 bg-line"></div>
          <button
            type="button"
            role="menuitemradio"
            :aria-checked="sortDir === 'asc'"
            class="host-sort-item"
            @click="setSortDir('asc')"
          >
            <span class="grid size-14 shrink-0 place-items-center text-accent">
              <UiIcon v-if="sortDir === 'asc'" name="check" class="size-13" />
            </span>
            <span class="truncate">{{ t('host_sort_asc') }}</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            :aria-checked="sortDir === 'desc'"
            class="host-sort-item"
            @click="setSortDir('desc')"
          >
            <span class="grid size-14 shrink-0 place-items-center text-accent">
              <UiIcon v-if="sortDir === 'desc'" name="check" class="size-13" />
            </span>
            <span class="truncate">{{ t('host_sort_desc') }}</span>
          </button>
        </div>
      </div>
      <div
        role="group"
        :aria-label="t('host_view')"
        class="host-toolbar-view flex shrink-0 items-center gap-1 rounded-full border border-line bg-surface p-1"
      >
        <button
          type="button"
          class="host-view-button"
          :aria-label="t('host_view_grid')"
          :title="t('host_view_grid')"
          :aria-pressed="view === 'grid'"
          data-testid="host-view-grid"
          @click="setView('grid')"
        >
          <UiIcon name="grid" class="size-14" />
        </button>
        <button
          type="button"
          class="host-view-button"
          :aria-label="t('host_view_list')"
          :title="t('host_view_list')"
          :aria-pressed="view === 'list'"
          data-testid="host-view-list"
          @click="setView('list')"
        >
          <UiIcon name="list" class="size-14" />
        </button>
      </div>
    </div>

    <div class="relative flex min-h-0 min-w-0 flex-1 flex-col gap-8" :style="{ flex: '1 1 0%' }" data-host-file-area>
      <HostFileList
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
        @drag-target="onFolderDragTarget"
        @marquee-select="onMarqueeSelect"
      >
        <template #empty>
          <div
            v-if="failed && !entries.length"
            role="alert"
            class="ui-empty flex h-full min-h-0 w-full flex-col items-center justify-center gap-8 rounded-10"
          >
            <span>{{ t('host_failed') }}</span>
            <UiTextButton @click="refresh()">{{ t('host_retry') }}</UiTextButton>
          </div>
          <p
            v-else-if="loading && !entries.length"
            role="status"
            class="ui-empty m-0 flex h-full min-h-0 w-full flex-1 items-center justify-center rounded-10"
          >
            {{ t('host_loading') }}
          </p>
          <p
            v-else-if="!entries.length"
            class="ui-empty m-0 flex h-full min-h-0 w-full flex-1 items-center justify-center rounded-10"
          >
            {{ t('host_empty') }}
          </p>
          <p
            v-else-if="!listEntries.length"
            class="ui-empty m-0 flex h-full min-h-0 w-full flex-1 items-center justify-center rounded-10"
          >
            {{ t('host_no_matches') }}
          </p>
        </template>
      </HostFileList>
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

<style scoped>
.host-file-tab {
  container-type: inline-size;
  container-name: host-tab;
}
.host-toolbar-row {
  gap: 3px;
  min-height: 28px;
}
.host-toolbar-button {
  display: grid;
  width: 28px;
  height: 28px;
  flex: none;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--secondary);
  transition:
    background-color 150ms ease,
    color 150ms ease;
}
.host-toolbar-button:hover:enabled,
.host-view-button:hover:enabled {
  background: var(--hover);
  color: var(--ink);
}
.host-toolbar-button:disabled {
  cursor: default;
  opacity: 0.4;
}
.host-toolbar-button[aria-pressed='true'],
.host-toolbar-button[aria-expanded='true'] {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--line));
  background: color-mix(in srgb, var(--accent) 12%, var(--surface));
  color: var(--accent);
}
.host-toolbar-sort-select :deep(select) {
  height: 28px;
  min-height: 28px;
  padding-top: 2px;
  padding-bottom: 2px;
}
.host-toolbar-search {
  display: flex;
  flex: 0 1 180px;
  align-items: center;
  gap: 2px;
  min-width: 84px;
  max-width: 220px;
}
.host-toolbar-search :deep(input) {
  height: 28px;
  min-height: 28px;
  padding-top: 2px;
  padding-bottom: 2px;
  font-size: var(--text-caption);
}
.host-toolbar-search :deep(input:focus-visible) {
  outline-offset: -2px;
}
.host-search-close {
  display: none;
  width: 24px;
  height: 24px;
}
.host-search-button,
.host-toolbar-sort-compact {
  display: none;
}
.host-toolbar-view {
  min-height: 28px;
}
.host-view-button {
  display: grid;
  width: 20px;
  height: 20px;
  place-items: center;
  border-radius: 999px;
  color: var(--secondary);
  transition:
    background-color 150ms ease,
    color 150ms ease;
}
.host-view-button[aria-pressed='true'] {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--accent);
}
.host-sort-item {
  display: flex;
  width: 100%;
  min-height: 28px;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 8px;
  text-align: left;
  font-size: var(--text-footnote);
  color: var(--ink);
}
.host-sort-item:hover,
.host-sort-item:focus-visible {
  background: var(--hover);
}
@container host-tab (max-width: 500px) {
  .host-toolbar-row {
    gap: 2px;
  }
  .host-toolbar-crumbs {
    min-width: 0;
  }
  .host-toolbar-search {
    display: none;
  }
  .host-toolbar-sort-select,
  .host-toolbar-sort-dir {
    display: none;
  }
  .host-search-button {
    display: grid;
  }
  .host-toolbar-sort-compact {
    display: block;
  }
  .host-file-tab.host-search-open .host-toolbar-search {
    position: absolute;
    inset: 0;
    z-index: 30;
    display: flex;
    max-width: none;
    min-width: 0;
    flex: none;
    padding: 0 1px;
    border-radius: 999px;
    background: var(--paper);
  }
  .host-file-tab.host-search-open .host-toolbar-search :deep(input) {
    background: var(--surface);
  }
  .host-file-tab.host-search-open .host-search-close {
    display: grid;
  }
}
@media (prefers-reduced-motion: reduce) {
  .host-toolbar-button,
  .host-view-button {
    transition: none;
  }
}
</style>
