<script setup lang="ts">
/**
 * Host Card → Files workspace: arbitrary nested split panes, retained keyed
 * tabs teleported into stable pane targets, virtualized lists, drag/move/copy,
 * create/rename/delete, background uploads and downloads, previews with
 * conditional text editing. Every listing uses useHostFolder; mutations go
 * through stores/hostFileActions and refresh once per batch through hostState.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { ManifestEntry } from '../cardmode/scan'
import HostConfirmDialog from '../components/host/HostConfirmDialog.vue'
import HostFileNameDialog from '../components/host/HostFileNameDialog.vue'
import HostSplitLayout from '../components/host/HostSplitLayout.vue'
import { pickedFiles } from '../lib/dropFiles'
import {
  captureDropTransfer,
  clearHostDragPaths,
  decodeHostDrag,
  dragStillInside,
  dragTypes,
  hasExternalFiles,
  hasHostDrag,
  HOST_DRAG_MIME,
  hostBaseName,
  hostDropFeedback,
  invalidHostDrop,
  normalizeHostPath,
  parentHostPath,
  wantsCopy,
  type HostDropState,
  type HostFileTabApi,
  type HostSelectionItem,
  type HostTabInfo,
} from '../domain/hostFiles'
import {
  canMoveHostTab,
  createHostPane,
  findHostPane,
  findHostPaneForTab,
  hostLayoutExtent,
  hostLayoutPanes,
  hostTabDropZone,
  moveHostTab,
  removeHostTab,
  resizeHostSplit,
  responsiveHostDropZone,
  updateHostPane,
  type HostLayoutNode,
  type HostPaneNode,
  type HostTabDropZone,
} from '../domain/hostLayout'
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
import HostTabMount from './HostTabMount.vue'

interface TabState {
  id: string
  initialFolder: string
}

interface TabDropTarget {
  paneId: string
  zone: HostTabDropZone
}

interface TabDragState {
  tabId: string
  fromPaneId: string
  label: string
  pointerId: number
  startX: number
  startY: number
  x: number
  y: number
  active: boolean
  target: TabDropTarget | null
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
let paneSequence = 1
let splitSequence = 0
const tabInfo = reactive<Record<string, HostTabInfo>>({})
const tabs = reactive<Record<string, TabState>>({})
const tabRefs = new Map<string, HostFileTabApi>()

function newTab(initialFolder: string): TabState {
  const id = `host-tab-${++tabSequence}`
  const folder = normalizeHostPath(initialFolder)
  tabInfo[id] = { ...EMPTY_INFO, folder, selection: [] }
  const tab: TabState = { id, initialFolder: folder }
  tabs[id] = tab
  return tab
}

const props = defineProps<{ initialFolder?: string }>()
const firstTab = newTab(props.initialFolder || '/')
const root = ref<HostLayoutNode>(createHostPane('pane-1', 1, [firstTab.id], firstTab.id))
const activePaneId = ref('pane-1')
const teleportReady = ref(false)
const narrow = ref(false)
let narrowQuery: MediaQueryList | null = null
const managerElement = ref<HTMLElement | null>(null)
const panesElement = ref<HTMLElement | null>(null)
const workspaceHeight = ref(0)
let workspaceObserver: ResizeObserver | null = null
let playerObserver: MutationObserver | null = null
let workspaceFrame = 0
const busy = ref(false)
const notice = ref('')
const error = ref('')
const tabDropState = ref<{ tabId: string; state: HostDropState } | null>(null)
const tabDrag = ref<TabDragState | null>(null)
let suppressTabClick = false
const fileInput = ref<HTMLInputElement | null>(null)
const dirInput = ref<HTMLInputElement | null>(null)
const nameDialog = ref<NameDialogState | null>(null)
const nameError = ref('')
const deleteDialog = ref<DeleteDialogState | null>(null)
const pickerState = ref<PickerState | null>(null)
const preview = ref<{ entry: ManifestEntry; legacy: boolean } | null>(null)

const panes = computed(() => hostLayoutPanes(root.value))
const paneCount = computed(() => panes.value.length)
const layoutExtent = computed(() => hostLayoutExtent(root.value, narrow.value))
const panesStyle = computed(() => ({
  '--host-layout-min-width': `${layoutExtent.value.width}px`,
  '--host-layout-min-height': `${layoutExtent.value.height}px`,
  ...(workspaceHeight.value ? { '--host-workspace-height': `${workspaceHeight.value}px` } : {}),
}))
const activePane = computed<HostPaneNode | undefined>(
  () => findHostPane(root.value, activePaneId.value) ?? panes.value[0],
)
const activeTab = computed<TabState | undefined>(() => {
  const pane = activePane.value
  if (!pane) return undefined
  const activeId = pane.tabs.includes(pane.activeTabId) ? pane.activeTabId : pane.tabs[0]
  return activeId ? tabs[activeId] : undefined
})
const allTabs = computed(() => {
  const result: { tab: TabState; pane: HostPaneNode }[] = []
  for (const pane of panes.value) {
    for (const id of pane.tabs) {
      const tab = tabs[id]
      if (tab) result.push({ tab, pane })
    }
  }
  return result
})
const dropTarget = computed<TabDropTarget | null>(() => (tabDrag.value?.active ? tabDrag.value.target : null))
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
  let candidate = element
  if (element && typeof element === 'object' && 'getTabApi' in element) {
    candidate = (element as { getTabApi: () => HostFileTabApi | null }).getTabApi()
  }
  if (candidate && typeof candidate === 'object' && 'getFolder' in candidate && 'getSelection' in candidate) {
    tabRefs.set(id, candidate as HostFileTabApi)
  } else {
    tabRefs.delete(id)
  }
}

function ensureActivePane(preferred?: string): void {
  if (preferred && findHostPane(root.value, preferred)) {
    activePaneId.value = preferred
    return
  }
  if (!findHostPane(root.value, activePaneId.value)) {
    activePaneId.value = panes.value[0]?.id ?? ''
  }
}

function setActivePane(id: string): void {
  if (!findHostPane(root.value, id)) return
  activePaneId.value = id
}

function updateTabInfo(id: string, info: HostTabInfo): void {
  if (tabInfo[id]) tabInfo[id] = info
}

function paneBodyId(paneId: string): string {
  return `host-pane-body-${paneId}`
}

function paneTabStates(pane: HostPaneNode): TabState[] {
  const result: TabState[] = []
  for (const id of pane.tabs) {
    const tab = tabs[id]
    if (tab) result.push(tab)
  }
  return result
}

function addTab(paneId: string, initialFolder = '/', activatePane = true): void {
  if (!findHostPane(root.value, paneId)) return
  const tab = newTab(initialFolder)
  root.value = updateHostPane(root.value, paneId, (pane) => ({
    ...pane,
    tabs: [...pane.tabs, tab.id],
    activeTabId: tab.id,
  }))
  if (activatePane) setActivePane(paneId)
}

function resultUsesLayoutMove(pane: HostPaneNode | null): boolean {
  return Boolean(pane && pane.tabs.length <= 1 && paneCount.value > 1)
}

function selectTab(paneId: string, tabId: string): void {
  const pane = findHostPane(root.value, paneId)
  if (!pane || !pane.tabs.includes(tabId)) return
  root.value = updateHostPane(root.value, paneId, (current) => ({
    ...current,
    activeTabId: tabId,
  }))
  setActivePane(paneId)
}

function closeTab(paneId: string, tabId: string): void {
  const pane = findHostPane(root.value, paneId)
  if (!pane || !pane.tabs.includes(tabId)) return
  if (paneCount.value === 1 && pane.tabs.length <= 1) return
  const savedScroll = resultUsesLayoutMove(pane) ? snapshotListScroll() : []
  const result = removeHostTab(root.value, paneId, tabId)
  if (!result.root) return
  root.value = result.root
  Reflect.deleteProperty(tabs, tabId)
  Reflect.deleteProperty(tabInfo, tabId)
  tabRefs.delete(tabId)
  if (tabDrag.value?.tabId === tabId) endTabDrag(false)
  ensureActivePane()
  if (savedScroll.length) {
    void nextTick(() => {
      restoreListScroll(savedScroll)
      void nextTick(() => restoreListScroll(savedScroll))
    })
  }
}

function tabFolder(tabId: string): string {
  const pane = findHostPaneForTab(root.value, tabId)
  const tab = tabs[tabId]
  if (pane && tab) return tabInfo[tabId]?.folder ?? tab.initialFolder
  return '/'
}

function tabLabel(tab: TabState): string {
  const folder = tabInfo[tab.id]?.folder ?? tab.initialFolder
  return folder === '/' ? t('host_root') : hostBaseName(folder)
}

function focusTabButton(tabId: string): void {
  managerElement.value
    ?.querySelector<HTMLElement>(`[role="tab"][data-tab-id="${tabId}"]`)
    ?.focus({ preventScroll: true })
}

interface SavedListScroll {
  element: HTMLElement
  top: number
}

function snapshotListScroll(): SavedListScroll[] {
  return Array.from(managerElement.value?.querySelectorAll<HTMLElement>('[role="listbox"]') ?? []).map((element) => ({
    element,
    top: element.scrollTop,
  }))
}

function restoreListScroll(saved: readonly SavedListScroll[]): void {
  for (const entry of saved) {
    if (entry.element.isConnected) entry.element.scrollTop = entry.top
  }
}

function applyTabDrop(tabId: string, target: TabDropTarget): void {
  if (!canMoveHostTab(root.value, tabId, target.paneId, target.zone)) return
  const savedScroll = snapshotListScroll()
  const isEdge = target.zone !== 'center'
  const nextPaneNumber = paneSequence + 1
  const nextSplitNumber = splitSequence + 1
  const moved = moveHostTab(root.value, tabId, target.paneId, target.zone, {
    newPaneId: `pane-${nextPaneNumber}`,
    newPaneNumber: nextPaneNumber,
    splitId: `split-${nextSplitNumber}`,
  })
  if (!moved) return
  if (isEdge) {
    paneSequence = nextPaneNumber
    splitSequence = nextSplitNumber
  }
  root.value = moved
  ensureActivePane(findHostPaneForTab(moved, tabId)?.id)
  void nextTick(() => {
    restoreListScroll(savedScroll)
    focusTabButton(tabId)
    void nextTick(() => restoreListScroll(savedScroll))
  })
}

function removeTabDragListeners(): void {
  window.removeEventListener('pointermove', onTabPointerMove)
  window.removeEventListener('pointerup', onTabPointerUp)
  window.removeEventListener('pointercancel', onTabPointerCancel)
  window.removeEventListener('keydown', onTabDragKey, true)
}

function endTabDrag(apply: boolean): void {
  const state = tabDrag.value
  if (!state) return
  removeTabDragListeners()
  tabDrag.value = null
  if (state.active) suppressTabClick = true
  if (apply && state.active && state.target) applyTabDrop(state.tabId, state.target)
}

function paneElementAt(x: number, y: number, currentPaneId?: string): HTMLElement | null {
  const candidates = Array.from(managerElement.value?.querySelectorAll<HTMLElement>('[data-host-pane-id]') ?? [])
  const measured: { element: HTMLElement; rect: DOMRect }[] = []
  for (const element of candidates) {
    const rect = element.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) measured.push({ element, rect })
  }
  for (const candidate of measured) {
    const { rect } = candidate
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return candidate.element
  }
  if (currentPaneId) {
    const current = measured.find((candidate) => candidate.element.dataset.hostPaneId === currentPaneId)
    if (current) {
      const { rect } = current
      const margin = 10
      if (x >= rect.left - margin && x <= rect.right + margin && y >= rect.top - margin && y <= rect.bottom + margin) {
        return current.element
      }
    }
  }
  let nearest: { element: HTMLElement; distance: number } | null = null
  for (const { element, rect } of measured) {
    const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0
    const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
    const distance = Math.hypot(dx, dy)
    if (!nearest || distance < nearest.distance) nearest = { element, distance }
  }
  return nearest && nearest.distance <= 10 ? nearest.element : null
}

function updateTabDropTarget(state: TabDragState, x: number, y: number): void {
  const paneElement = paneElementAt(x, y, state.target?.paneId)
  const paneId = paneElement?.dataset.hostPaneId
  if (!paneElement || !paneId) {
    state.target = null
    return
  }
  const rect = paneElement.getBoundingClientRect()
  const zone = responsiveHostDropZone(
    hostTabDropZone({ x, y }, { left: rect.left, top: rect.top, width: rect.width, height: rect.height }),
    narrow.value,
  )
  if (!canMoveHostTab(root.value, state.tabId, paneId, zone)) {
    state.target = null
    return
  }
  if (state.target?.paneId === paneId && state.target.zone === zone) return
  state.target = { paneId, zone }
}

function onTabPointerDown(paneId: string, tabId: string, event: PointerEvent): void {
  if (event.pointerType === 'mouse' && event.button !== 0) return
  if (event.pointerType === 'touch' && !event.isPrimary) return
  if (tabDrag.value) endTabDrag(false)
  suppressTabClick = false
  const tab = tabs[tabId]
  if (!tab || !findHostPane(root.value, paneId)) return
  const pointerId = typeof event.pointerId === 'number' ? event.pointerId : 1
  tabDrag.value = {
    tabId,
    fromPaneId: paneId,
    label: tabLabel(tab),
    pointerId,
    startX: event.clientX,
    startY: event.clientY,
    x: event.clientX,
    y: event.clientY,
    active: false,
    target: null,
  }
  setActivePane(paneId)
  window.addEventListener('pointermove', onTabPointerMove, { passive: false })
  window.addEventListener('pointerup', onTabPointerUp)
  window.addEventListener('pointercancel', onTabPointerCancel)
  window.addEventListener('keydown', onTabDragKey, true)
}

function onTabPointerMove(event: PointerEvent): void {
  const state = tabDrag.value
  if (!state || event.pointerId !== state.pointerId) return
  const dx = event.clientX - state.startX
  const dy = event.clientY - state.startY
  if (!state.active) {
    if (Math.hypot(dx, dy) < 6) return
    state.active = true
  }
  state.x = event.clientX
  state.y = event.clientY
  updateTabDropTarget(state, event.clientX, event.clientY)
  event.preventDefault()
}

function onTabPointerUp(event: PointerEvent): void {
  const state = tabDrag.value
  if (!state || event.pointerId !== state.pointerId) return
  endTabDrag(true)
}

function onTabPointerCancel(event: PointerEvent): void {
  const state = tabDrag.value
  if (!state || event.pointerId !== state.pointerId) return
  endTabDrag(false)
}

function onTabDragKey(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !tabDrag.value) return
  event.preventDefault()
  event.stopPropagation()
  endTabDrag(false)
}

function onTabClick(paneId: string, tabId: string): void {
  if (suppressTabClick) {
    suppressTabClick = false
    return
  }
  selectTab(paneId, tabId)
}

function resizeSplit(splitId: string, ratio: number): void {
  root.value = resizeHostSplit(root.value, splitId, ratio)
}

function updateWorkspaceHeight(): void {
  if (typeof window === 'undefined') return
  const element = panesElement.value
  if (!element) return
  const rect = element.getBoundingClientRect()
  const playerHeight = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--player')) || 0
  const top = Math.max(0, rect.top)
  const available = Math.max(220, Math.floor(window.innerHeight - playerHeight - top - 8))
  if (available !== workspaceHeight.value) workspaceHeight.value = available
}

function scheduleWorkspaceHeight(): void {
  if (typeof window === 'undefined') return
  if (typeof requestAnimationFrame !== 'function') {
    updateWorkspaceHeight()
    return
  }
  if (workspaceFrame) cancelAnimationFrame(workspaceFrame)
  workspaceFrame = requestAnimationFrame(() => {
    workspaceFrame = 0
    updateWorkspaceHeight()
  })
}

function onNarrowChange(event: MediaQueryListEvent): void {
  narrow.value = event.matches
  scheduleWorkspaceHeight()
}

function onWindowResize(): void {
  scheduleWorkspaceHeight()
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
}

function hasOpenModal(): boolean {
  return Boolean(
    document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'),
  )
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = navigator.platform || ''
  if (platform) return /Mac|iPhone|iPad|iPod/i.test(platform)
  return /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent || '')
}

function isSelectAllShortcut(event: KeyboardEvent): boolean {
  if (event.altKey || event.shiftKey) return false
  const mac = isMacPlatform()
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!modifier) return false
  return event.code === 'KeyA' || event.key.toLowerCase() === 'a'
}

function workspaceInteractive(): boolean {
  const element = managerElement.value
  if (!element || !element.isConnected) return false
  if (typeof element.checkVisibility === 'function' && !element.checkVisibility()) return false
  const style = getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (!isSelectAllShortcut(event)) return
  if (!workspaceInteractive() || hasOpenModal() || isEditableTarget(event.target)) return
  const tab = activeTab.value
  if (!tab) return
  const api = tabRefs.get(tab.id)
  if (!api) return
  event.preventDefault()
  event.stopPropagation()
  api.selectAll()
}

onMounted(() => {
  teleportReady.value = Boolean(managerElement.value?.isConnected)
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onWindowResize)
    window.addEventListener('dragend', onWorkspaceDragEnd)
    window.addEventListener('keydown', onGlobalKeydown, true)
    window.visualViewport?.addEventListener('resize', onWindowResize)
    scheduleWorkspaceHeight()
    if (typeof ResizeObserver === 'function') {
      workspaceObserver = new ResizeObserver(scheduleWorkspaceHeight)
      if (managerElement.value) workspaceObserver.observe(managerElement.value)
      const toolbar = managerElement.value?.querySelector<HTMLElement>('[data-testid="host-toolbar"]')
      if (toolbar) workspaceObserver.observe(toolbar)
    }
    if (typeof MutationObserver === 'function') {
      playerObserver = new MutationObserver(scheduleWorkspaceHeight)
      playerObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-player'] })
    }
  }
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
  narrowQuery = window.matchMedia('(max-width: 700px)')
  narrow.value = narrowQuery.matches
  narrowQuery.addEventListener('change', onNarrowChange)
  scheduleWorkspaceHeight()
})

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
watch([error, notice, archiveName], () => {
  void nextTick(scheduleWorkspaceHeight)
})
let downloading: AbortController | undefined
onBeforeUnmount(() => {
  downloading?.abort()
  endTabDrag(false)
  tabDropState.value = null
  clearHostDragPaths()
  if (workspaceFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(workspaceFrame)
  workspaceFrame = 0
  workspaceObserver?.disconnect()
  workspaceObserver = null
  playerObserver?.disconnect()
  playerObserver = null
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', onWindowResize)
    window.removeEventListener('dragend', onWorkspaceDragEnd)
    window.removeEventListener('keydown', onGlobalKeydown, true)
    window.visualViewport?.removeEventListener('resize', onWindowResize)
  }
  if (narrowQuery) {
    narrowQuery.removeEventListener('change', onNarrowChange)
    narrowQuery = null
  }
})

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
  const feedback = hostDropFeedback(dragTypes(event.dataTransfer), tabFolder(tabId), wantsCopy(event))
  if (!feedback) return
  event.preventDefault()
  tabDropState.value = { tabId, state: feedback.state }
  if (event.dataTransfer) event.dataTransfer.dropEffect = feedback.effect
}

function onTabDragLeave(tabId: string, event: DragEvent): void {
  if (tabDropState.value?.tabId !== tabId) return
  if (dragStillInside(event)) return
  tabDropState.value = null
}

function onWorkspaceDragEnd(): void {
  tabDropState.value = null
  clearHostDragPaths()
}

function onTabDrop(tabId: string, event: DragEvent): void {
  tabDropState.value = null
  const transfer = event.dataTransfer
  if (!transfer) return
  const types = dragTypes(transfer)
  const destination = tabFolder(tabId)
  if (hasHostDrag(types)) {
    event.preventDefault()
    event.stopPropagation()
    const paths = decodeHostDrag(transfer.getData(HOST_DRAG_MIME))
    const copy = wantsCopy(event)
    clearHostDragPaths()
    if (invalidHostDrop(paths, destination)) return
    void performTransfer(paths, destination, copy ? 'copy' : 'move')
    return
  }
  if (hasExternalFiles(types)) {
    event.preventDefault()
    event.stopPropagation()
    clearHostDragPaths()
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
  <section
    ref="managerElement"
    class="flex min-w-0 flex-col gap-10"
    :class="tabDrag?.active ? 'host-tab-dragging' : ''"
    data-testid="host-file-manager"
    @keydown="onWorkspaceKey"
    @dragend="onWorkspaceDragEnd"
  >
    <div class="ui-toolbar min-w-0 gap-4" data-testid="host-toolbar">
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
      ref="panesElement"
      class="host-panes min-w-0"
      data-testid="host-panes"
      :data-pane-count="paneCount"
      :data-split="root.kind === 'pane' ? 'single' : root.axis === 'row' ? 'side' : 'stacked'"
      :data-layout-min-width="layoutExtent.width"
      :data-layout-min-height="layoutExtent.height"
      :data-workspace-height="workspaceHeight || undefined"
      :style="panesStyle"
    >
      <div class="host-layout" data-testid="host-layout">
        <HostSplitLayout :node="root" :narrow="narrow" @resize="resizeSplit">
          <template #pane="{ pane }">
            <section
              class="host-pane flex min-w-0 flex-col gap-8 rounded-14 border border-line bg-raised/40 p-10 transition-colors phone:p-8"
              :data-testid="`host-pane-${pane.number}`"
              :data-pane-id="pane.id"
              :data-host-pane-id="pane.id"
              :data-active="activePaneId === pane.id ? 'true' : 'false'"
              :aria-label="t('host_pane', { number: pane.number })"
              @pointerdown="setActivePane(pane.id)"
              @focusin="setActivePane(pane.id)"
            >
              <header class="flex min-w-0 shrink-0 items-center gap-4" data-testid="host-pane-header">
                <div
                  role="tablist"
                  :aria-label="t('host_tabs')"
                  class="host-pane-tabs flex min-w-0 flex-1 items-center gap-2 overflow-x-auto"
                >
                  <template v-for="tab in paneTabStates(pane)" :key="tab.id">
                    <div
                      class="relative flex shrink-0 items-center rounded-full border transition-colors"
                      :class="
                        tabDropState?.tabId === tab.id
                          ? tabDropState.state === 'invalid'
                            ? 'cursor-not-allowed border-notice bg-notice/10 ring-2 ring-notice'
                            : 'border-accent bg-accent/10 ring-2 ring-accent'
                          : pane.activeTabId === tab.id
                            ? 'border-accent/50 bg-accent/10'
                            : 'border-line bg-surface'
                      "
                      :data-drop-state="tabDropState?.tabId === tab.id ? tabDropState.state : undefined"
                      @dragover="onTabDragOver(tab.id, $event)"
                      @dragleave="onTabDragLeave(tab.id, $event)"
                      @drop="onTabDrop(tab.id, $event)"
                    >
                      <span
                        v-if="tabDropState?.tabId === tab.id"
                        class="pointer-events-none absolute -top-6 -right-4 z-10 grid size-20 place-items-center rounded-full border bg-surface shadow-sm"
                        :class="
                          tabDropState.state === 'invalid' ? 'border-notice text-notice' : 'border-accent text-accent'
                        "
                        :data-drop-icon="tabDropState.state === 'invalid' ? 'ban' : 'check'"
                        aria-hidden="true"
                      >
                        <UiIcon :name="tabDropState.state === 'invalid' ? 'ban' : 'check'" class="size-13" />
                      </span>
                      <button
                        type="button"
                        role="tab"
                        draggable="false"
                        :data-tab-id="tab.id"
                        :aria-selected="pane.activeTabId === tab.id"
                        class="host-tab-button max-w-140 truncate rounded-full text-caption2 font-medium text-ink select-none hover:bg-hover"
                        :class="[
                          paneCount > 1 ? 'px-7 py-1' : 'px-8 py-2',
                          tabDrag?.active && tabDrag.tabId === tab.id ? 'opacity-60' : '',
                        ]"
                        :title="tabInfo[tab.id]?.folder ?? tab.initialFolder"
                        @pointerdown="onTabPointerDown(pane.id, tab.id, $event)"
                        @click="onTabClick(pane.id, tab.id)"
                      >
                        {{ tabLabel(tab) }}
                      </button>
                      <button
                        v-if="pane.tabs.length > 1 || paneCount > 1"
                        type="button"
                        class="host-tab-close grid shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
                        :class="paneCount > 1 ? 'size-18' : 'size-20'"
                        :aria-label="t('host_close_tab')"
                        :title="t('host_close_tab')"
                        @pointerdown.stop
                        @click.stop="closeTab(pane.id, tab.id)"
                      >
                        <UiIcon name="close" class="size-11" />
                      </button>
                    </div>
                  </template>
                  <button
                    type="button"
                    class="host-new-tab grid shrink-0 place-items-center rounded-full border border-dashed border-line text-secondary hover:bg-hover hover:text-ink"
                    :class="paneCount > 1 ? 'size-20' : 'size-22'"
                    :aria-label="t('host_new_tab')"
                    :title="t('host_new_tab')"
                    data-testid="host-new-tab"
                    @click="addTab(pane.id)"
                  >
                    <span aria-hidden="true" class="text-caption leading-none">+</span>
                  </button>
                </div>
              </header>
              <div
                :id="paneBodyId(pane.id)"
                class="host-pane-body min-w-0"
                :data-pane-body="pane.id"
                :data-host-pane-body="pane.id"
              ></div>
              <div
                v-if="dropTarget && dropTarget.paneId === pane.id"
                class="host-drop-preview"
                :class="`host-drop-preview-${dropTarget.zone}`"
                data-testid="host-drop-preview"
                :data-zone="dropTarget.zone"
                aria-hidden="true"
              >
                <span class="host-drop-preview-mark">
                  <UiIcon
                    :name="dropTarget.zone === 'center' ? 'folder' : 'arrow'"
                    class="host-drop-preview-icon size-20"
                  />
                </span>
              </div>
            </section>
          </template>
        </HostSplitLayout>
      </div>
    </div>

    <HostTabMount
      v-for="{ tab, pane } in allTabs"
      :key="tab.id"
      :ref="(element) => setTabRef(tab.id, element)"
      :tab-id="tab.id"
      :initial-folder="tab.initialFolder"
      :target="teleportReady ? `#${paneBodyId(pane.id)}` : '#host-teleport-pending'"
      :active="pane.activeTabId === tab.id"
      :disabled="!teleportReady"
      @update="updateTabInfo(tab.id, $event)"
      @preview="openPreview"
      @transfer="handleTabTransfer"
      @upload="handleTabUpload"
      @notify="handleTabNotify"
    />

    <div
      v-if="tabDrag?.active"
      class="host-tab-ghost"
      data-testid="host-tab-ghost"
      aria-hidden="true"
      :style="{ transform: `translate3d(${tabDrag.x + 14}px, ${tabDrag.y + 14}px, 0)` }"
    >
      <UiIcon name="folder" class="size-14" />
      <span class="truncate">{{ tabDrag.label }}</span>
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
.host-panes {
  min-width: 0;
  height: var(--host-workspace-height, 70vh);
  overflow: auto;
  overscroll-behavior: contain;
}
.host-layout {
  display: flex;
  width: 100%;
  min-width: var(--host-layout-min-width, 0px);
  height: max(var(--host-workspace-height, 70vh), var(--host-layout-min-height, 0px));
  min-height: var(--host-layout-min-height, 0px);
}
.host-pane-tabs {
  scrollbar-width: none;
}
.host-pane-tabs::-webkit-scrollbar {
  display: none;
}
.host-pane {
  position: relative;
  flex: 1 1 0;
  width: 100%;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  gap: 4px;
  padding: 8px;
}
.host-pane-body {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: auto;
}
.host-pane-body :deep([data-testid='host-file-tab']) {
  gap: 2px;
  min-width: 0;
  min-height: 0;
}
.host-pane-body :deep([data-testid='host-file-tab'] > *) {
  flex-shrink: 0;
}
.host-pane-body :deep([data-testid='host-file-tab'] > div:has(> label)) {
  flex-wrap: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.host-pane-body :deep([data-testid='host-file-tab'] > div:has(> label)::-webkit-scrollbar) {
  display: none;
}
.host-pane-body :deep([data-testid='host-file-tab'] > div:has(> label) > label) {
  flex: 1 1 0;
  min-width: 0;
  flex-shrink: 1;
}
.host-pane-body :deep([data-testid='host-file-tab'] > div:has(> label) > :not(label)) {
  flex-shrink: 0;
}
.host-pane-body :deep([role='listbox']) {
  flex: 1 1 0;
  height: auto;
  min-height: 152px;
}
.host-tab-button {
  cursor: grab;
  touch-action: none;
}
.host-tab-dragging,
.host-tab-dragging * {
  cursor: grabbing !important;
  user-select: none;
}
.host-tab-ghost {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 90;
  display: inline-flex;
  max-width: 220px;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--line));
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 8px 22px color-mix(in srgb, var(--ink) 18%, transparent);
  font-size: var(--text-caption);
  font-weight: 600;
  pointer-events: none;
}
.host-drop-preview {
  position: absolute;
  z-index: 20;
  box-sizing: border-box;
  display: grid;
  place-items: center;
  border: 2px solid var(--accent);
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  pointer-events: none;
  transition:
    inset 100ms ease,
    opacity 100ms ease;
}
.host-drop-preview-left {
  inset: 4px 50% 4px 4px;
}
.host-drop-preview-right {
  inset: 4px 4px 4px 50%;
}
.host-drop-preview-top {
  inset: 4px 4px 50% 4px;
}
.host-drop-preview-bottom {
  inset: 50% 4px 4px 4px;
}
.host-drop-preview-center {
  inset: 8px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 35%, transparent);
}
.host-drop-preview-mark {
  display: grid;
  width: 36px;
  height: 36px;
  place-items: center;
  border-radius: 999px;
  background: var(--surface);
  color: var(--accent);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--ink) 16%, transparent);
}
.host-drop-preview-left .host-drop-preview-icon {
  transform: rotate(180deg);
}
.host-drop-preview-top .host-drop-preview-icon {
  transform: rotate(-90deg);
}
.host-drop-preview-bottom .host-drop-preview-icon {
  transform: rotate(90deg);
}
@media (prefers-reduced-motion: reduce) {
  .host-drop-preview {
    transition: none;
  }
}
@media (max-width: 700px) {
  .host-pane {
    padding: 4px;
  }
}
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
