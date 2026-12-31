<script setup lang="ts">
/**
 * Host Card → Files workspace: one or two panes, independent retained tabs,
 * virtualized lists, drag/move/copy, create/rename/delete, background uploads
 * and downloads, previews with conditional text editing. Every listing uses
 * useHostFolder; mutations go through stores/hostFileActions and refresh once
 * per batch through hostState.
 */
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import type { ManifestEntry } from '../cardmode/scan'
import HostConfirmDialog from '../components/host/HostConfirmDialog.vue'
import HostFileNameDialog from '../components/host/HostFileNameDialog.vue'
import { pickedFiles } from '../lib/dropFiles'
import {
  captureDropTransfer,
  decodeHostDrag,
  dragTypes,
  hasExternalFiles,
  hasHostDrag,
  HOST_DRAG_MIME,
  hostBaseName,
  invalidHostDrop,
  normalizeHostPath,
  parentHostPath,
  wantsCopy,
  type HostFileTabApi,
  type HostSelectionItem,
  type HostTabInfo,
} from '../domain/hostFiles'
import { t } from '../i18n'
import { downloadFromPlayer } from '../stores/download'
import { downloadHostArchive } from '../stores/hostArchive'
import {
  createFileAt,
  createFolderAt,
  deleteHostEntries,
  renameHostEntry,
  transferHostEntries,
  type HostOpFailure,
} from '../stores/hostFileActions'
import { startUpload, type UploadItemWithHandle } from '../stores/uploads'
import UiIcon from '../ui/UiIcon.vue'
import FolderPickerDialog from './FolderPickerDialog.vue'
import HostFilePreviewDialog from './HostFilePreviewDialog.vue'
import HostFileTab from './HostFileTab.vue'

interface TabState {
  id: string
  initialFolder: string
}

interface PaneState {
  id: string
  tabs: TabState[]
  activeTabId: string
}

type NameMode = 'new-folder' | 'new-file' | 'rename'

interface NameDialogState {
  mode: NameMode
  parent: string
  initial: string
  targetPath?: string
  takenNames: string[]
  isDir: boolean
}

interface PickerState {
  paths: string[]
  sourceFolder: string
  mode: 'move' | 'copy'
}

interface DeleteDialogState {
  targets: HostSelectionItem[]
}

const EMPTY_INFO: HostTabInfo = {
  folder: '/',
  selection: [],
  legacy: false,
  loading: false,
  failed: false,
  count: 0,
}

let tabSequence = 0
const tabInfo = reactive<Record<string, HostTabInfo>>({})
const tabRefs = new Map<string, HostFileTabApi>()

function newTab(initialFolder: string): TabState {
  const id = `host-tab-${++tabSequence}`
  const folder = normalizeHostPath(initialFolder)
  tabInfo[id] = { ...EMPTY_INFO, folder, selection: [] }
  return { id, initialFolder: folder }
}

const props = defineProps<{ initialFolder?: string }>()
const firstTab = newTab(props.initialFolder || '/')
const panes = reactive<PaneState[]>([
  { id: 'pane-1', tabs: [firstTab], activeTabId: firstTab.id },
  { id: 'pane-2', tabs: [], activeTabId: '' },
])

const showSecond = ref(false)
const splitDirection = ref<'side' | 'stacked'>(
  typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth <= 700 ? 'stacked' : 'side',
)
const activePaneId = ref('pane-1')
const busy = ref(false)
const notice = ref('')
const error = ref('')
const tabDragOverId = ref<string | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const dirInput = ref<HTMLInputElement | null>(null)
const nameDialog = ref<NameDialogState | null>(null)
const nameError = ref('')
const deleteDialog = ref<DeleteDialogState | null>(null)
const pickerState = ref<PickerState | null>(null)
const preview = ref<{ entry: ManifestEntry; legacy: boolean } | null>(null)

const activePaneIndex = computed(() =>
  Math.max(
    0,
    panes.findIndex((pane) => pane.id === activePaneId.value),
  ),
)
const activePane = computed(() => panes[activePaneIndex.value] ?? panes[0])
const activeTab = computed(() => {
  const pane = activePane.value
  if (!pane) return undefined
  return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0]
})
const activeInfo = computed<HostTabInfo>(() => {
  const tab = activeTab.value
  return (tab && tabInfo[tab.id]) || EMPTY_INFO
})
const activeSelection = computed<HostSelectionItem[]>(() => activeInfo.value.selection)
const pickerTitle = computed(() => {
  const state = pickerState.value
  if (!state) return ''
  return t(state.mode === 'move' ? 'host_move_title' : 'host_copy_title', { count: state.paths.length })
})
const pickerConfirm = computed(() =>
  pickerState.value ? t(pickerState.value.mode === 'move' ? 'host_move_here' : 'host_copy_here') : '',
)
const nameDialogTitle = computed(() => {
  const state = nameDialog.value
  if (!state) return ''
  if (state.mode === 'new-folder') return t('host_new_folder')
  if (state.mode === 'new-file') return t('host_new_file')
  return t('host_rename_title', { name: state.initial })
})
const nameDialogLabel = computed(() => {
  const state = nameDialog.value
  if (!state) return ''
  return state.isDir ? t('host_folder_name') : t('host_file_name')
})
const nameDialogConfirm = computed(() => (nameDialog.value?.mode === 'rename' ? t('host_rename') : t('files_create')))
const deleteMessage = computed(() => {
  const state = deleteDialog.value
  if (!state) return ''
  if (state.targets.length === 1) return t('host_delete_confirm_one', { name: state.targets[0]?.name ?? '' })
  return t('host_delete_confirm_many', { count: state.targets.length })
})
const deleteDetail = computed(() =>
  deleteDialog.value?.targets.some((item) => item.isDir) ? t('host_delete_confirm_folder') : '',
)

function setTabRef(id: string, element: unknown): void {
  if (element && typeof element === 'object' && 'getFolder' in element && 'getSelection' in element) {
    tabRefs.set(id, element as HostFileTabApi)
  } else {
    tabRefs.delete(id)
  }
}

function setActivePane(id: string): void {
  if (id === 'pane-2' && !showSecond.value) return
  activePaneId.value = id
}

function updateTabInfo(id: string, info: HostTabInfo): void {
  if (tabInfo[id]) tabInfo[id] = info
}

function addTab(paneId: string, initialFolder = '/', activatePane = true): void {
  const pane = panes.find((item) => item.id === paneId)
  if (!pane) return
  const tab = newTab(initialFolder)
  pane.tabs.push(tab)
  pane.activeTabId = tab.id
  if (activatePane) setActivePane(paneId)
}

function selectTab(paneId: string, tabId: string): void {
  const pane = panes.find((item) => item.id === paneId)
  if (!pane) return
  pane.activeTabId = tabId
  setActivePane(paneId)
}

function closeTab(paneId: string, tabId: string): void {
  const pane = panes.find((item) => item.id === paneId)
  if (!pane || pane.tabs.length <= 1) return
  const index = pane.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return
  pane.tabs.splice(index, 1)
  Reflect.deleteProperty(tabInfo, tabId)
  tabRefs.delete(tabId)
  if (pane.activeTabId === tabId) {
    const next = pane.tabs[Math.min(index, pane.tabs.length - 1)]
    if (next) pane.activeTabId = next.id
  }
}

function setShowSecond(show: boolean): void {
  if (show) {
    if (!panes[1]?.tabs.length) addTab('pane-2', '/', false)
    showSecond.value = true
    return
  }
  showSecond.value = false
  if (activePaneId.value === 'pane-2') activePaneId.value = 'pane-1'
}

function tabFolder(tabId: string): string {
  for (const pane of panes) {
    const tab = pane.tabs.find((item) => item.id === tabId)
    if (tab) return tabInfo[tab.id]?.folder ?? tab.initialFolder
  }
  return '/'
}

function tabLabel(tab: TabState): string {
  const folder = tabInfo[tab.id]?.folder ?? tab.initialFolder
  return folder === '/' ? t('host_root') : hostBaseName(folder)
}

function failureReason(failure: HostOpFailure): string {
  if (failure === 'conflict') return t('host_conflict')
  if (failure === 'same') return t('host_same_folder')
  if (failure === 'missing') return t('host_missing')
  if (failure === 'unsupported') return t('host_unsupported')
  if (failure === 'network') return t('host_network_error')
  if (failure === 'incomplete') return t('host_incomplete')
  if (failure === 'invalid') return t('host_invalid_target')
  if (failure === 'validator') return t('host_preview_no_validator')
  return t('host_op_failed')
}

function formatFailure(item: { name: string; failure: HostOpFailure }): string {
  return `${item.name} (${failureReason(item.failure)})`
}

function beginAction(): void {
  busy.value = true
  notice.value = ''
  error.value = ''
}

function handleTabNotify(payload: { text: string; error?: boolean }): void {
  if (payload.error) {
    error.value = payload.text
    notice.value = ''
  } else {
    notice.value = payload.text
    error.value = ''
  }
}

function updateAllTabsMoved(moves: ReadonlyMap<string, string>, completed: readonly string[]): void {
  const removed = new Set(completed)
  for (const tabRef of tabRefs.values()) tabRef.applyMoved(moves, removed)
}

function updateAllTabsDeleted(completed: readonly string[]): void {
  const removed = new Set(completed)
  for (const tabRef of tabRefs.values()) tabRef.applyDeleted(removed)
}

async function performTransfer(paths: string[], destination: string, mode: 'move' | 'copy'): Promise<void> {
  if (busy.value) return
  beginAction()
  try {
    const result = await transferHostEntries(paths, destination, mode)
    if (mode === 'move' && result.completed.length) updateAllTabsMoved(result.moved, result.completed)
    if (result.completed.length) {
      notice.value = t(mode === 'move' ? 'host_moved_count' : 'host_copied_count', { count: result.completed.length })
    }
    if (result.failed.length) error.value = result.failed.map(formatFailure).join('; ')
  } finally {
    busy.value = false
  }
}

function handleTabTransfer(request: { paths: string[]; destination: string; copy: boolean }): void {
  void performTransfer(request.paths, request.destination, request.copy ? 'copy' : 'move')
}

function uploadItems(
  items: readonly { relPath: string; file: File; handle?: FileSystemFileHandle }[],
): UploadItemWithHandle[] {
  return items.map((item) => ({
    relPath: item.relPath,
    file: item.file,
    ...(item.handle ? { handle: item.handle } : {}),
  }))
}

function handleTabUpload(request: { destination: string; items: UploadItemWithHandle[] }): void {
  if (!request.items.length) return
  const queued = t('host_upload_queued', { count: request.items.length })
  notice.value = queued
  error.value = ''
  void startUpload(
    request.destination,
    request.items.map((item) => ({ ...item, createOnly: true })),
  ).then((result) => {
    if (notice.value === queued) notice.value = ''
    if (result.failed > 0) {
      error.value = t('host_upload_failed_count', { uploaded: result.uploaded, failed: result.failed })
    }
  })
}

function openPreview(context: { entry: ManifestEntry; legacy: boolean }): void {
  preview.value = { entry: context.entry, legacy: context.legacy }
}

function openCreateDialog(mode: 'new-folder' | 'new-file'): void {
  if (busy.value) return
  if (mode === 'new-file' && activeInfo.value.legacy) return
  const tab = activeTab.value
  if (!tab) return
  const names = tabRefs.get(tab.id)?.getExistingNames() ?? []
  nameDialog.value = {
    mode,
    parent: activeInfo.value.folder,
    initial: '',
    takenNames: names,
    isDir: mode === 'new-folder',
  }
  nameError.value = ''
}

function openRenameDialog(): void {
  if (busy.value) return
  const selection = activeSelection.value
  if (selection.length !== 1) return
  const item = selection[0]
  if (!item) return
  const tab = activeTab.value
  if (!tab) return
  const names = (tabRefs.get(tab.id)?.getExistingNames() ?? []).filter((name) => name !== item.name)
  nameDialog.value = {
    mode: 'rename',
    parent: parentHostPath(item.path),
    initial: item.name,
    targetPath: item.path,
    takenNames: names,
    isDir: item.isDir,
  }
  nameError.value = ''
}

function closeNameDialog(): void {
  if (busy.value) return
  nameDialog.value = null
  nameError.value = ''
}

function onNameChange(): void {
  nameError.value = ''
  error.value = ''
}

async function confirmName(name: string): Promise<void> {
  const state = nameDialog.value
  if (!state || busy.value) return
  beginAction()
  nameError.value = ''
  try {
    if (state.mode === 'rename') {
      if (!state.targetPath) return
      const result = await renameHostEntry(state.targetPath, name)
      if (result.completed.length) {
        updateAllTabsMoved(result.moved, result.completed)
        nameDialog.value = null
        notice.value = t('host_renamed', { name })
        if (result.failed.length) error.value = result.failed.map(formatFailure).join('; ')
      } else {
        const failed = result.failed[0]
        nameError.value = failed ? failureReason(failed.failure) : t('host_op_failed')
        if (failed) error.value = formatFailure(failed)
      }
      return
    }
    const result =
      state.mode === 'new-folder' ? await createFolderAt(state.parent, name) : await createFileAt(state.parent, name)
    if (result.ok) {
      nameDialog.value = null
      notice.value = t(state.mode === 'new-folder' ? 'host_created_folder' : 'host_created_file', { name })
      return
    }
    const failure = result.failure ?? 'failed'
    nameError.value = failureReason(failure)
    error.value = `${name} (${failureReason(failure)})`
  } finally {
    busy.value = false
  }
}

function pickerDisabled(path: string): boolean {
  const state = pickerState.value
  if (!state) return false
  return invalidHostDrop(state.paths, path)
}

function openPicker(mode: 'move' | 'copy'): void {
  if (busy.value) return
  const paths = activeSelection.value.map((item) => item.path)
  if (!paths.length) return
  pickerState.value = { paths, sourceFolder: activeInfo.value.folder, mode }
}

function onPickerSelect(path: string): void {
  const state = pickerState.value
  pickerState.value = null
  if (!state) return
  void performTransfer(state.paths, path, state.mode)
}

function requestDelete(): void {
  if (busy.value) return
  const targets = activeSelection.value.map((item) => ({ ...item }))
  if (!targets.length) return
  deleteDialog.value = { targets }
}

function clearSelection() {
  const tab = activeTab.value
  if (tab) tabRefs.get(tab.id)?.removeSelection(activeSelection.value.map((item) => item.path))
}

function onWorkspaceKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
  if (nameDialog.value || deleteDialog.value || pickerState.value || preview.value) return
  const target = event.target
  if (target instanceof Element && target.closest('input, textarea, select, button, a, [contenteditable="true"]')) {
    return
  }
  if (event.key === 'Escape') {
    clearSelection()
  } else if (event.key === 'F2') {
    event.preventDefault()
    openRenameDialog()
  } else if (event.key === 'Delete') {
    event.preventDefault()
    requestDelete()
  }
}

function closeDeleteDialog(): void {
  if (busy.value) return
  deleteDialog.value = null
}

async function confirmDelete(): Promise<void> {
  const state = deleteDialog.value
  if (!state || busy.value) return
  beginAction()
  try {
    const result = await deleteHostEntries(state.targets.map((item) => ({ path: item.path, isDirectory: item.isDir })))
    if (result.completed.length) updateAllTabsDeleted(result.completed)
    deleteDialog.value = null
    if (result.completed.length) {
      notice.value = t('host_deleted_count', { count: result.completed.length })
    }
    if (result.failed.length) error.value = result.failed.map(formatFailure).join('; ')
  } finally {
    busy.value = false
  }
}

const archiveName = ref('')
const archiveSelected = computed(() => activeSelection.value.length > 1 || activeSelection.value[0]?.isDir)
let downloading: AbortController | undefined
onBeforeUnmount(() => downloading?.abort())

async function downloadSelected() {
  const selection = [...activeSelection.value]
  const item = selection[0]
  if (!item || downloading) return
  if (!archiveSelected.value) return downloadFromPlayer(item.path)
  downloading = new AbortController()
  archiveName.value = item.name
  error.value = notice.value = ''
  try {
    await downloadHostArchive(selection, downloading.signal, (name) => {
      archiveName.value = name
    })
  } catch {
    if (!downloading.signal.aborted) error.value = t('host_archive_failed')
  } finally {
    archiveName.value = ''
    downloading = undefined
  }
}

function onPickedFiles(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = input.files
  if (!files?.length) return
  const items = pickedFiles(files).map(({ file, path }) => ({ relPath: path, file }))
  if (fileInput.value) fileInput.value.value = ''
  if (dirInput.value) dirInput.value.value = ''
  handleTabUpload({ destination: activeInfo.value.folder, items })
}

function onTabDragOver(tabId: string, event: DragEvent): void {
  const types = dragTypes(event.dataTransfer)
  if (!hasHostDrag(types) && !hasExternalFiles(types)) return
  event.preventDefault()
  tabDragOverId.value = tabId
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = hasExternalFiles(types) ? 'copy' : wantsCopy(event) ? 'copy' : 'move'
  }
}

function onTabDragLeave(tabId: string, event: DragEvent): void {
  if (tabDragOverId.value !== tabId) return
  const current = event.currentTarget
  if (current instanceof Node && event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return
  tabDragOverId.value = null
}

function onTabDrop(tabId: string, event: DragEvent): void {
  const transfer = event.dataTransfer
  if (!transfer) return
  const types = dragTypes(transfer)
  const destination = tabFolder(tabId)
  if (hasHostDrag(types)) {
    event.preventDefault()
    event.stopPropagation()
    tabDragOverId.value = null
    const paths = decodeHostDrag(transfer.getData(HOST_DRAG_MIME))
    const copy = wantsCopy(event)
    if (invalidHostDrop(paths, destination)) {
      error.value = t('host_drop_invalid')
      notice.value = ''
      return
    }
    void performTransfer(paths, destination, copy ? 'copy' : 'move')
    return
  }
  if (hasExternalFiles(types)) {
    event.preventDefault()
    event.stopPropagation()
    tabDragOverId.value = null
    const resolve = captureDropTransfer(transfer)
    void resolve()
      .then((items) => {
        if (items.length) handleTabUpload({ destination, items: uploadItems(items) })
      })
      .catch(() => {
        error.value = t('host_drop_failed')
      })
  }
}
</script>

<template>
  <section class="flex min-w-0 flex-col gap-10" data-testid="host-file-manager" @keydown="onWorkspaceKey">
    <div class="ui-toolbar min-w-0 gap-4" data-testid="host-toolbar">
      <div class="flex min-w-0 flex-wrap items-center gap-4">
        <button
          type="button"
          class="ui-chip px-8 text-caption phone:px-7"
          :aria-pressed="!showSecond"
          data-testid="host-one-pane"
          @click="setShowSecond(false)"
        >
          {{ t('host_single_pane') }}
        </button>
        <button
          type="button"
          class="ui-chip px-8 text-caption phone:px-7"
          :aria-pressed="showSecond"
          data-testid="host-two-panes"
          @click="setShowSecond(true)"
        >
          {{ t('host_two_panes') }}
        </button>
        <template v-if="showSecond">
          <button
            type="button"
            class="ui-chip px-8 text-caption phone:px-7"
            :aria-pressed="splitDirection === 'side'"
            data-testid="host-split-side"
            @click="splitDirection = 'side'"
          >
            {{ t('host_side_by_side') }}
          </button>
          <button
            type="button"
            class="ui-chip px-8 text-caption phone:px-7"
            :aria-pressed="splitDirection === 'stacked'"
            data-testid="host-split-stacked"
            @click="splitDirection = 'stacked'"
          >
            {{ t('host_stacked') }}
          </button>
        </template>
      </div>

      <input ref="fileInput" type="file" multiple class="hidden" @change="onPickedFiles" />
      <input ref="dirInput" type="file" webkitdirectory multiple class="hidden" @change="onPickedFiles" />

      <div class="host-commands">
        <div v-if="!activeSelection.length" class="host-actions">
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :aria-label="t('host_upload_files')"
            :title="t('host_upload_files')"
            data-testid="host-upload-files"
            @click="fileInput?.click()"
          >
            <UiIcon name="upload" class="size-14" />
            <span class="phone:hidden">{{ t('host_upload_files') }}</span>
          </button>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :aria-label="t('host_upload_folder')"
            :title="t('host_upload_folder')"
            data-testid="host-upload-folder"
            @click="dirInput?.click()"
          >
            <UiIcon name="folder" class="size-14" />
            <span class="phone:hidden">{{ t('host_upload_folder') }}</span>
          </button>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :disabled="busy"
            :aria-label="t('host_new_folder')"
            :title="t('host_new_folder')"
            data-testid="host-new-folder"
            @click="openCreateDialog('new-folder')"
          >
            <span class="relative hidden phone:block"
              ><UiIcon name="folder" class="size-14" /><b class="absolute -right-5 -bottom-6">+</b></span
            >
            <span class="phone:hidden">{{ t('host_new_folder') }}</span>
          </button>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :disabled="busy || activeInfo.legacy"
            :aria-label="t('host_new_file')"
            :title="t('host_new_file')"
            data-testid="host-new-file"
            @click="openCreateDialog('new-file')"
          >
            <span class="relative hidden phone:block"
              ><UiIcon name="lyrics" class="size-14" /><b class="absolute -right-5 -bottom-6">+</b></span
            >
            <span class="phone:hidden">{{ t('host_new_file') }}</span>
          </button>
        </div>

        <div v-else class="host-actions" data-testid="host-selection-actions">
          <span class="text-caption text-muted tabular-nums phone:hidden" data-testid="host-selection-count">
            {{ t('host_selected_count', { count: activeSelection.length }) }}
          </span>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :disabled="busy"
            :aria-label="t('host_move')"
            :title="t('host_move')"
            data-testid="host-move"
            @click="openPicker('move')"
          >
            <UiIcon name="arrow" class="hidden size-14 phone:block" />
            <span class="phone:hidden">{{ t('host_move') }}</span>
          </button>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :disabled="busy"
            :aria-label="t('host_copy')"
            :title="t('host_copy')"
            data-testid="host-copy"
            @click="openPicker('copy')"
          >
            <UiIcon name="playlist" class="hidden size-14 phone:block" />
            <span class="phone:hidden">{{ t('host_copy') }}</span>
          </button>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :disabled="busy || activeSelection.length !== 1"
            :aria-label="t('host_rename')"
            :title="t('host_rename')"
            data-testid="host-rename"
            @click="openRenameDialog"
          >
            <UiIcon name="pencil" class="hidden size-14 phone:block" />
            <span class="phone:hidden">{{ t('host_rename') }}</span>
          </button>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :disabled="busy"
            :aria-label="
              activeSelection.length ? t('host_delete_count', { count: activeSelection.length }) : t('host_delete')
            "
            :title="t('host_delete')"
            data-testid="host-delete"
            @click="requestDelete"
          >
            <UiIcon name="trash" class="size-13" />
            <span class="phone:hidden">{{
              activeSelection.length ? t('host_delete_count', { count: activeSelection.length }) : t('host_delete')
            }}</span>
          </button>
          <button
            type="button"
            class="ui-action phone:size-(--ui-control) phone:px-0"
            :disabled="busy || !!archiveName || (archiveSelected && activeInfo.legacy)"
            :aria-label="t(archiveSelected ? 'host_archive' : 'host_download')"
            :title="t(archiveSelected ? 'host_archive' : 'host_download')"
            data-testid="host-download"
            @click="downloadSelected"
          >
            <UiIcon name="download" class="hidden size-14 phone:block" />
            <span class="phone:hidden">{{ t(archiveSelected ? 'host_archive' : 'host_download') }}</span>
          </button>
          <button
            type="button"
            class="ui-action size-(--ui-control) px-0"
            :aria-label="t('cancel')"
            :title="t('cancel')"
            @click="clearSelection"
          >
            <UiIcon name="close" class="size-14" />
          </button>
        </div>
      </div>
    </div>

    <div v-if="archiveName" class="flex items-center gap-8 text-footnote">
      <span class="min-w-0 truncate">{{ t('host_archiving', { name: archiveName }) }}</span>
      <button type="button" class="ui-action" @click="downloading?.abort()">{{ t('cancel') }}</button>
    </div>
    <p v-if="error" role="alert" class="m-0 text-footnote text-notice" data-testid="host-error">{{ error }}</p>
    <p v-if="notice" role="status" class="m-0 text-footnote text-muted" data-testid="host-notice">{{ notice }}</p>

    <div
      class="grid min-w-0 gap-12"
      :class="showSecond ? (splitDirection === 'side' ? 'grid-cols-2' : 'grid-cols-1') : 'grid-cols-1'"
      data-testid="host-panes"
      :data-split="showSecond ? splitDirection : 'single'"
    >
      <section
        v-for="(pane, paneIndex) in panes"
        v-show="paneIndex === 0 || showSecond"
        :key="pane.id"
        class="flex min-w-0 flex-col gap-8 rounded-14 border p-10 transition-colors phone:p-8"
        :class="
          showSecond && activePaneId === pane.id
            ? 'border-accent bg-surface ring-2 ring-accent/25'
            : 'border-line bg-raised/40'
        "
        :data-testid="`host-pane-${paneIndex + 1}`"
        :data-active="activePaneId === pane.id ? 'true' : 'false'"
        :aria-label="t('host_pane', { number: paneIndex + 1 })"
        @pointerdown="setActivePane(pane.id)"
        @focusin="setActivePane(pane.id)"
      >
        <header class="flex min-w-0 flex-wrap items-center gap-6">
          <span v-if="showSecond" class="inline-flex shrink-0 items-center gap-6 text-caption font-semibold text-muted">
            <span class="phone:hidden">{{ t('host_pane', { number: paneIndex + 1 }) }}</span>
            <span
              class="rounded-full px-8 py-2 text-caption2 font-semibold"
              :class="activePaneId === pane.id ? 'bg-accent/15 text-accent' : 'invisible'"
              data-testid="host-pane-active"
              >{{ t('host_active') }}</span
            >
          </span>
          <div role="tablist" :aria-label="t('host_tabs')" class="flex min-w-0 flex-1 flex-wrap items-center gap-4">
            <template v-for="tab in pane.tabs" :key="tab.id">
              <div
                class="flex min-w-0 items-center rounded-full border transition-colors"
                :class="[
                  pane.activeTabId === tab.id ? 'border-accent/50 bg-accent/10' : 'border-line bg-surface',
                  tabDragOverId === tab.id ? 'ring-2 ring-accent' : '',
                ]"
                @dragover="onTabDragOver(tab.id, $event)"
                @dragleave="onTabDragLeave(tab.id, $event)"
                @drop="onTabDrop(tab.id, $event)"
              >
                <button
                  type="button"
                  role="tab"
                  :aria-selected="pane.activeTabId === tab.id"
                  class="max-w-140 truncate rounded-full px-10 py-5 text-caption font-medium text-ink hover:bg-hover"
                  :title="tabInfo[tab.id]?.folder ?? tab.initialFolder"
                  @click="selectTab(pane.id, tab.id)"
                >
                  {{ tabLabel(tab) }}
                </button>
                <button
                  v-if="pane.tabs.length > 1"
                  type="button"
                  class="grid size-28 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
                  :aria-label="t('host_close_tab')"
                  :title="t('host_close_tab')"
                  @click.stop="closeTab(pane.id, tab.id)"
                >
                  <UiIcon name="close" class="size-13" />
                </button>
              </div>
            </template>
            <button
              type="button"
              class="grid size-28 shrink-0 place-items-center rounded-full border border-dashed border-line text-secondary hover:bg-hover hover:text-ink"
              :aria-label="t('host_new_tab')"
              :title="t('host_new_tab')"
              data-testid="host-new-tab"
              @click="addTab(pane.id)"
            >
              <span aria-hidden="true" class="text-body leading-none">+</span>
            </button>
          </div>
        </header>
        <HostFileTab
          v-for="tab in pane.tabs"
          v-show="pane.activeTabId === tab.id"
          :key="tab.id"
          :ref="(element) => setTabRef(tab.id, element)"
          :tab-id="tab.id"
          :initial-folder="tab.initialFolder"
          :active="pane.activeTabId === tab.id && (paneIndex === 0 || showSecond)"
          @update="updateTabInfo(tab.id, $event)"
          @preview="openPreview"
          @transfer="handleTabTransfer"
          @upload="handleTabUpload"
          @notify="handleTabNotify"
        />
      </section>
    </div>

    <FolderPickerDialog
      :open="pickerState !== null"
      :initial-path="pickerState?.sourceFolder ?? '/'"
      :title="pickerTitle"
      :confirm-label="pickerConfirm"
      :is-disabled="pickerDisabled"
      :host="true"
      @close="pickerState = null"
      @select="onPickerSelect"
    />

    <HostFileNameDialog
      :open="nameDialog !== null"
      :title="nameDialogTitle"
      :label="nameDialogLabel"
      :initial="nameDialog?.initial ?? ''"
      :confirm-label="nameDialogConfirm"
      :parent="nameDialog?.parent ?? activeInfo.folder"
      :taken-names="nameDialog?.takenNames ?? []"
      :busy="busy"
      :server-error="nameError"
      @confirm="confirmName"
      @cancel="closeNameDialog"
      @change="onNameChange"
    />

    <HostConfirmDialog
      :open="deleteDialog !== null"
      :title="t('host_delete_title')"
      :message="deleteMessage"
      :detail="deleteDetail"
      :confirm-label="t('host_delete_permanent')"
      :busy="busy"
      @confirm="confirmDelete"
      @close="closeDeleteDialog"
    />

    <HostFilePreviewDialog
      v-if="preview"
      :key="preview.entry.path"
      :entry="preview.entry"
      :legacy="preview.legacy"
      @close="preview = null"
    />
  </section>
</template>

<style scoped>
/* Keep the list under the pointer between the two clicks of a double click. */
.host-commands {
  flex: 1 1 560px;
  min-width: 0;
  container-type: inline-size;
}
.host-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  white-space: nowrap;
  scrollbar-width: none;
}
.host-actions > * {
  flex-shrink: 0;
}
@container (max-width: 710px) {
  .host-actions > .ui-action {
    padding-inline: 8px;
  }
  .host-actions > span {
    display: none;
  }
}
@container (max-width: 560px) {
  .host-actions > .ui-action {
    width: var(--ui-control);
    padding-inline: 0;
  }
  .host-actions > .ui-action > .hidden {
    display: block;
  }
  .host-actions > .ui-action > span:not(.relative) {
    display: none;
  }
}
</style>
