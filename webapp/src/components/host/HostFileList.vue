<script setup lang="ts">
/**
 * Virtualized Host file explorer: a responsive tile grid by default and an
 * optional compact list. Only the rows near the viewport exist in the DOM.
 * Dumb presentation plus drag-source / drop-target intents; the view wires
 * selection, actions, previews and uploads.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ManifestEntry } from '../../cardmode/scan'
import {
  clearHostDragPaths,
  decodeHostDrag,
  dragStillInside,
  dragTypes,
  encodeHostDrag,
  formatHostDate,
  formatHostSize,
  hasExternalFiles,
  hasHostDrag,
  HOST_DRAG_MIME,
  HOST_ROW_HEIGHT,
  hostDropFeedback,
  hostEntryKind,
  invalidHostDrop,
  rememberHostDragPaths,
  wantsCopy,
  type HostDropState,
} from '../../domain/hostFiles'
import { locale, t } from '../../i18n'
import { ICON_PATHS } from '../../ui/icons'
import UiIcon from '../../ui/UiIcon.vue'
import UiIconButton from '../../ui/UiIconButton.vue'

type HostFileView = 'grid' | 'list'

const props = withDefaults(
  defineProps<{
    entries: readonly ManifestEntry[]
    selected: ReadonlySet<string>
    fileUrl: (path: string) => string
    loading?: boolean
    view?: HostFileView
  }>(),
  { loading: false, view: 'grid' },
)

const emit = defineEmits<{
  'row-click': [entry: ManifestEntry, event: MouseEvent]
  'row-open': [entry: ManifestEntry]
  toggle: [entry: ManifestEntry]
  'folder-drop': [destination: string, event: DragEvent]
  'drag-target': [target: { path: string; state: HostDropState } | null]
  'marquee-select': [paths: string[]]
  scroll: [top: number]
}>()

// Avoid downloading a camera roll just to draw small previews. Larger images
// remain available from the preview dialog on demand.
const INLINE_IMAGE_BYTES = 64 * 1024
const DEFAULT_WIDTH = 640
const DEFAULT_HEIGHT = 420
const GRID_GAP = 8
const GRID_PADDING = 8
const GRID_MIN_TILE = 104
const GRID_TILE_HEIGHT = 140
const GRID_ROW_STEP = GRID_TILE_HEIGHT + GRID_GAP
const LIST_BOTTOM_PADDING = 24
const LIST_SIDE_GUTTER = 12

interface HostScrollAnchor {
  /** First visible item index (first cell of the first visible grid row). */
  index: number
  /** Vertical scroll offset within that row, scaled approximately across layouts. */
  offset: number
  /** Row height when the anchor was captured. */
  rowHeight: number
}

interface LayoutMetrics {
  columns: number
  rowHeight: number
  rowStep: number
  padding: number
  rows: number
  totalHeight: number
}

function gridColumns(width: number): number {
  const usable = Math.max(1, width - GRID_PADDING * 2)
  return Math.max(1, Math.floor((usable + GRID_GAP) / (GRID_MIN_TILE + GRID_GAP)))
}

function layoutFor(view: HostFileView, width: number, count: number): LayoutMetrics {
  if (view === 'list') {
    return {
      columns: 1,
      rowHeight: HOST_ROW_HEIGHT,
      rowStep: HOST_ROW_HEIGHT,
      padding: 0,
      rows: count,
      totalHeight: count > 0 ? count * HOST_ROW_HEIGHT + LIST_BOTTOM_PADDING : 0,
    }
  }
  const columns = gridColumns(width)
  const rows = Math.ceil(count / columns)
  return {
    columns,
    rowHeight: GRID_TILE_HEIGHT,
    rowStep: GRID_ROW_STEP,
    padding: GRID_PADDING,
    rows,
    totalHeight: rows > 0 ? GRID_PADDING * 2 + rows * GRID_TILE_HEIGHT + (rows - 1) * GRID_GAP : 0,
  }
}

/** First visible row starts at this item index, with its vertical scroll offset. */
function anchorAt(top: number, metrics: LayoutMetrics, count: number): HostScrollAnchor {
  if (count <= 0) return { index: 0, offset: 0, rowHeight: metrics.rowHeight }
  const firstRow = Math.min(
    Math.max(0, Math.floor((top - metrics.padding - metrics.rowHeight) / metrics.rowStep) + 1),
    Math.max(0, metrics.rows - 1),
  )
  const index = Math.min(firstRow * metrics.columns, count - 1)
  const rowTop = metrics.padding + firstRow * metrics.rowStep
  return { index, offset: top - rowTop, rowHeight: metrics.rowHeight }
}

/** Scroll offset that keeps the anchored item row in view in the target layout. */
function topForAnchor(anchor: HostScrollAnchor, metrics: LayoutMetrics, count: number, viewHeight: number): number {
  if (count <= 0) return 0
  const index = Math.min(Math.max(0, Math.floor(anchor.index)), count - 1)
  const row = Math.floor(index / metrics.columns)
  const rowTop = metrics.padding + row * metrics.rowStep
  const scale = metrics.rowHeight / Math.max(1, anchor.rowHeight)
  const minOffset = -(metrics.rowStep - metrics.rowHeight)
  const maxOffset = Math.max(minOffset, metrics.rowHeight - 0.001)
  const offset = Math.min(maxOffset, Math.max(minOffset, anchor.offset * scale))
  const maxTop = Math.max(0, metrics.totalHeight - viewHeight)
  return Math.min(maxTop, Math.max(0, rowTop + offset))
}

const container = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportWidth = ref(DEFAULT_WIDTH)
const viewportHeight = ref(DEFAULT_HEIGHT)
const dragOverPath = ref<string | null>(null)
const dragOverState = ref<HostDropState | null>(null)
const focusIndex = ref(0)

const isGrid = computed(() => props.view !== 'list')
const layout = computed(() => layoutFor(props.view, viewportWidth.value, props.entries.length))
const columns = computed(() => layout.value.columns)
const rowStep = computed(() => layout.value.rowStep)
const rowCount = computed(() => layout.value.rows)
const totalHeight = computed(() => layout.value.totalHeight)
const overscanRows = computed(() => (isGrid.value ? 2 : 8))
const startRow = computed(() => Math.max(0, Math.floor(scrollTop.value / rowStep.value) - overscanRows.value))
const endRow = computed(() =>
  Math.min(rowCount.value, Math.ceil((scrollTop.value + viewportHeight.value) / rowStep.value) + overscanRows.value),
)
const visibleRows = computed(() => {
  const result: { key: number; top: number; cells: { entry: ManifestEntry; index: number }[] }[] = []
  if (!isGrid.value) {
    for (let row = startRow.value; row < endRow.value; ++row) {
      const entry = props.entries[row]
      if (entry) result.push({ key: row, top: row * HOST_ROW_HEIGHT, cells: [{ entry, index: row }] })
    }
    return result
  }
  for (let row = startRow.value; row < endRow.value; ++row) {
    const first = row * columns.value
    if (first >= props.entries.length) break
    const cells: { entry: ManifestEntry; index: number }[] = []
    for (let column = 0; column < columns.value; ++column) {
      const index = first + column
      const entry = props.entries[index]
      if (!entry) break
      cells.push({ entry, index })
    }
    result.push({ key: row, top: GRID_PADDING + row * GRID_ROW_STEP, cells })
  }
  return result
})

let anchor = anchorAt(0, layout.value, props.entries.length)
let restoreToken = 0
let restoring = false

function syncScrollTop(top: number): void {
  scrollTop.value = top
  anchor = anchorAt(top, layout.value, props.entries.length)
}

function applyAnchorRestore(source: HostScrollAnchor): void {
  const element = container.value
  const metrics = layout.value
  const max = Math.max(0, metrics.totalHeight - viewportHeight.value)
  const next = Math.min(max, Math.max(0, topForAnchor(source, metrics, props.entries.length, viewportHeight.value)))
  scrollTop.value = next
  anchor = anchorAt(next, metrics, props.entries.length)
  if (element) element.scrollTop = next
  emit('scroll', next)
}

function scheduleAnchorRestore(source: HostScrollAnchor): void {
  const token = ++restoreToken
  restoring = true
  void nextTick(() => {
    if (token !== restoreToken) return
    restoring = false
    applyAnchorRestore(source)
  })
}

function measure(): void {
  const element = container.value
  if (!element) return
  const width = element.clientWidth
  const height = element.clientHeight
  const widthChanged = width > 0 && width !== viewportWidth.value
  const heightChanged = height > 0 && height !== viewportHeight.value
  if (!widthChanged && !heightChanged) return
  const source = restoring ? anchor : anchorAt(element.scrollTop, layout.value, props.entries.length)
  if (width > 0) viewportWidth.value = width
  if (height > 0) viewportHeight.value = height
  scheduleAnchorRestore(source)
}

function restoreScroll(): void {
  const element = container.value
  if (!element) return
  const width = element.clientWidth
  const height = element.clientHeight
  if (width > 0) viewportWidth.value = width
  if (height > 0) viewportHeight.value = height
  scheduleAnchorRestore(anchor)
}

function onScroll(): void {
  const element = container.value
  if (!element || restoring) return
  const top = element.scrollTop
  scrollTop.value = top
  anchor = anchorAt(top, layout.value, props.entries.length)
  emit('scroll', top)
  if (marquee?.moved) updateMarquee()
}

function scrollTo(top: number): void {
  const metrics = layout.value
  const max = Math.max(0, metrics.totalHeight - viewportHeight.value)
  const next = Math.min(Math.max(0, top), max)
  scrollTop.value = next
  anchor = anchorAt(next, metrics, props.entries.length)
  const element = container.value
  if (element) element.scrollTop = next
}

function getScrollTop(): number {
  return container.value?.scrollTop ?? scrollTop.value
}

interface MarqueeBox {
  left: number
  top: number
  width: number
  height: number
}

interface MarqueeState {
  pointerId: number
  startClientX: number
  startClientY: number
  startContentX: number
  startContentY: number
  lastClientX: number
  lastClientY: number
  base: Set<string>
  additive: boolean
  moved: boolean
  lastKey: string | null
}

const marqueeRect = ref<MarqueeBox | null>(null)
let marquee: MarqueeState | null = null
const dragging = ref(false)

function contentPoint(clientX: number, clientY: number): { x: number; y: number } | null {
  const element = container.value
  if (!element) return null
  const rect = element.getBoundingClientRect()
  return {
    x: clientX - rect.left - element.clientLeft + element.scrollLeft,
    y: clientY - rect.top - element.clientTop + element.scrollTop,
  }
}

function itemBox(index: number, width: number): MarqueeBox {
  const metrics = layout.value
  if (!isGrid.value) {
    return {
      left: 0,
      top: index * HOST_ROW_HEIGHT,
      width: Math.max(1, width - LIST_SIDE_GUTTER),
      height: HOST_ROW_HEIGHT,
    }
  }
  const column = index % metrics.columns
  const row = Math.floor(index / metrics.columns)
  const usable = Math.max(1, width - GRID_PADDING * 2)
  const cellWidth = Math.max(1, (usable - GRID_GAP * (metrics.columns - 1)) / metrics.columns)
  return {
    left: GRID_PADDING + column * (cellWidth + GRID_GAP),
    top: GRID_PADDING + row * metrics.rowStep,
    width: cellWidth,
    height: metrics.rowHeight,
  }
}

function intersects(a: MarqueeBox, b: MarqueeBox): boolean {
  return a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top
}

function emitMarqueeSelection(paths: string[], state: MarqueeState, force = false): void {
  const key = paths.join('\0')
  if (!force && state.lastKey !== null && key === state.lastKey) return
  state.lastKey = key
  emit('marquee-select', paths)
}

function updateMarquee(force = false): void {
  if (!marquee) return
  const element = container.value
  const point = contentPoint(marquee.lastClientX, marquee.lastClientY)
  if (!element || !point) return
  const width = element.clientWidth || viewportWidth.value
  const maxX = Math.max(0, width)
  const maxY = Math.max(0, totalHeight.value, element.clientHeight || viewportHeight.value)
  const clampX = (value: number) => Math.min(maxX, Math.max(0, value))
  const clampY = (value: number) => Math.min(maxY, Math.max(0, value))
  const left = clampX(Math.min(marquee.startContentX, point.x))
  const right = clampX(Math.max(marquee.startContentX, point.x))
  const top = clampY(Math.min(marquee.startContentY, point.y))
  const bottom = clampY(Math.max(marquee.startContentY, point.y))
  const box: MarqueeBox = {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
  marqueeRect.value = box
  const selected: string[] = []
  for (let index = 0; index < props.entries.length; ++index) {
    const entry = props.entries[index]
    if (!entry) continue
    const hit = marquee.moved && intersects(box, itemBox(index, width))
    if (hit || (marquee.additive && marquee.base.has(entry.path))) selected.push(entry.path)
  }
  emitMarqueeSelection(selected, marquee, force)
}

function restoreMarqueeBase(): void {
  if (!marquee) return
  const paths: string[] = []
  for (const entry of props.entries) {
    if (marquee.base.has(entry.path)) paths.push(entry.path)
  }
  emit('marquee-select', paths)
}

function removeMarqueeListeners(): void {
  window.removeEventListener('pointermove', onMarqueePointerMove)
  window.removeEventListener('pointerup', onMarqueePointerUp)
  window.removeEventListener('pointercancel', onMarqueePointerCancel)
  window.removeEventListener('keydown', onMarqueeKeydown, true)
  window.removeEventListener('blur', onMarqueeCancel)
}

function cleanupMarquee(): void {
  const state = marquee
  removeMarqueeListeners()
  if (state) {
    try {
      container.value?.releasePointerCapture(state.pointerId)
    } catch {
      // Pointer capture may already be released.
    }
  }
  marquee = null
  marqueeRect.value = null
  dragging.value = false
}

function scrollMarqueeAt(clientY: number): void {
  const element = container.value
  if (!element) return
  const rect = element.getBoundingClientRect()
  if (rect.height <= 0) return
  const step = isGrid.value ? GRID_ROW_STEP : HOST_ROW_HEIGHT
  const before = element.scrollTop
  const max = Math.max(0, (element.scrollHeight || 0) - (element.clientHeight || rect.height))
  let next = before
  if (clientY < rect.top + 32) next = Math.max(0, before - step)
  else if (clientY > rect.bottom - 32) next = Math.min(max, before + step)
  if (next !== before) {
    element.scrollTop = next
    syncScrollTop(next)
    emit('scroll', next)
  }
}

function onMarqueePointerMove(event: PointerEvent): void {
  const state = marquee
  if (!state || event.pointerId !== state.pointerId) return
  state.lastClientX = event.clientX
  state.lastClientY = event.clientY
  if (!state.moved) {
    if (Math.hypot(event.clientX - state.startClientX, event.clientY - state.startClientY) < 4) return
    state.moved = true
    dragging.value = true
  }
  event.preventDefault()
  scrollMarqueeAt(event.clientY)
  updateMarquee()
}

function onMarqueePointerUp(event: PointerEvent): void {
  const state = marquee
  if (!state || event.pointerId !== state.pointerId) return
  state.lastClientX = event.clientX
  state.lastClientY = event.clientY
  if (state.moved) {
    updateMarquee(true)
  } else if (!state.additive) {
    emit('marquee-select', [])
  }
  cleanupMarquee()
}

function onMarqueePointerCancel(event: PointerEvent): void {
  const state = marquee
  if (!state || event.pointerId !== state.pointerId) return
  restoreMarqueeBase()
  cleanupMarquee()
}

function onMarqueeCancel(): void {
  if (!marquee) return
  if (marquee.moved) restoreMarqueeBase()
  cleanupMarquee()
}

function onMarqueeKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !marquee) return
  event.preventDefault()
  event.stopPropagation()
  if (marquee.moved) restoreMarqueeBase()
  cleanupMarquee()
}

function onContainerPointerDown(event: PointerEvent): void {
  if (event.pointerType && event.pointerType !== 'mouse') return
  if (event.button !== 0 || !event.isPrimary) return
  if (marquee) cleanupMarquee()
  const target = event.target
  if (!(target instanceof Element)) return
  if (target.closest('[role="option"], button, input, select, textarea, a, label')) return
  const element = container.value
  if (!element) return
  const rect = element.getBoundingClientRect()
  const clientWidth = element.clientWidth || rect.width
  const clientHeight = element.clientHeight || rect.height
  if (clientWidth > 0 && event.clientX >= rect.left + clientWidth) return
  if (clientHeight > 0 && event.clientY >= rect.top + clientHeight) return
  const point = contentPoint(event.clientX, event.clientY)
  if (!point) return
  marquee = {
    pointerId: event.pointerId,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startContentX: point.x,
    startContentY: point.y,
    lastClientX: event.clientX,
    lastClientY: event.clientY,
    base: new Set(props.selected),
    additive: event.ctrlKey || event.metaKey,
    moved: false,
    lastKey: null,
  }
  element.focus({ preventScroll: true })
  try {
    element.setPointerCapture(event.pointerId)
  } catch {
    // Pointer capture is optional; window listeners still follow the drag.
  }
  window.addEventListener('pointermove', onMarqueePointerMove, { passive: false })
  window.addEventListener('pointerup', onMarqueePointerUp)
  window.addEventListener('pointercancel', onMarqueePointerCancel)
  window.addEventListener('keydown', onMarqueeKeydown, true)
  window.addEventListener('blur', onMarqueeCancel)
  event.preventDefault()
}

function iconFor(entry: ManifestEntry): 'folder' | 'image' | 'music' | 'film' | 'lyrics' | 'card' {
  const kind = hostEntryKind(entry.name, Boolean(entry.is_dir))
  if (kind === 'folder') return 'folder'
  if (kind === 'image') return 'image'
  if (kind === 'audio') return 'music'
  if (kind === 'video') return 'film'
  if (kind === 'text') return 'lyrics'
  return 'card'
}

function iconTone(entry: ManifestEntry): string {
  const kind = hostEntryKind(entry.name, Boolean(entry.is_dir))
  if (kind === 'folder' || kind === 'audio') return 'text-accent'
  if (kind === 'other') return 'text-muted'
  return 'text-secondary'
}

function hasPreview(entry: ManifestEntry): boolean {
  return entry.size <= INLINE_IMAGE_BYTES && hostEntryKind(entry.name, Boolean(entry.is_dir)) === 'image'
}

function metaText(entry: ManifestEntry): string {
  if (entry.is_dir) return t('host_folder')
  const parts = [formatHostSize(entry.size, locale.value)]
  const date = formatHostDate(entry.mtime, locale.value)
  if (date) parts.push(date)
  return parts.join(' · ')
}

const LONG_PRESS_MS = 500
const LONG_PRESS_SLOP = 10
const DOUBLE_TAP_MS = 350
const DUPLICATE_OPEN_MS = 600
let pressTimer: ReturnType<typeof setTimeout> | null = null
let pressPath: string | null = null
let pressStart: { x: number; y: number } | null = null
let suppressClickPath: string | null = null
let suppressClickTimer: ReturnType<typeof setTimeout> | null = null
let lastPointerType: string | null = null
let lastTapPath: string | null = null
let lastTapAt = 0
let touchOpenPath: string | null = null
let touchOpenAt = 0

// A touch double tap and the browser's native dblclick can both fire for the
// same gesture; keep only the touch tap's open in that case.
function onRowDblclick(entry: ManifestEntry): void {
  const now = Date.now()
  if (touchOpenPath === entry.path && now - touchOpenAt < DUPLICATE_OPEN_MS) {
    touchOpenPath = null
    touchOpenAt = 0
    return
  }
  emit('row-open', entry)
}

function cancelLongPress(): void {
  if (pressTimer !== null) clearTimeout(pressTimer)
  pressTimer = null
  pressPath = null
  pressStart = null
}

// Touch screens have no Ctrl/Cmd or Shift; holding a tile toggles it in the
// selection without opening it. Movement cancels the hold so scrolling stays
// responsive, and the click that follows a completed hold is ignored.
function onRowPointerDown(entry: ManifestEntry, event: PointerEvent): void {
  cancelLongPress()
  if (suppressClickTimer !== null) clearTimeout(suppressClickTimer)
  suppressClickTimer = null
  suppressClickPath = null
  lastPointerType = event.pointerType || 'mouse'
  if (lastPointerType === 'mouse') {
    touchOpenPath = null
    touchOpenAt = 0
  }
  if (event.target instanceof Element && event.target.closest('button')) return
  if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return
  if (!event.isPrimary) return
  pressPath = entry.path
  pressStart = { x: event.clientX, y: event.clientY }
  pressTimer = setTimeout(() => {
    pressTimer = null
    if (pressPath !== entry.path) return
    pressPath = null
    pressStart = null
    lastTapPath = null
    suppressClickPath = entry.path
    suppressClickTimer = setTimeout(() => {
      suppressClickPath = null
      suppressClickTimer = null
    }, 800)
    focusIndex.value = props.entries.findIndex((item) => item.path === entry.path)
    emit('toggle', entry)
  }, LONG_PRESS_MS)
}

function onRowPointerMove(event: PointerEvent): void {
  if (!pressStart) return
  if (Math.hypot(event.clientX - pressStart.x, event.clientY - pressStart.y) > LONG_PRESS_SLOP) cancelLongPress()
}

function onRowClick(entry: ManifestEntry, event: MouseEvent): void {
  if (suppressClickPath === entry.path) {
    suppressClickPath = null
    if (suppressClickTimer !== null) clearTimeout(suppressClickTimer)
    suppressClickTimer = null
    return
  }
  const now = Date.now()
  const touch = lastPointerType === 'touch' || lastPointerType === 'pen'
  const index = props.entries.findIndex((item) => item.path === entry.path)
  focusIndex.value = index
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true })
  if (touch && lastTapPath === entry.path && now - lastTapAt <= DOUBLE_TAP_MS) {
    lastTapPath = null
    lastTapAt = 0
    touchOpenPath = entry.path
    touchOpenAt = now
    emit('row-open', entry)
    return
  }
  if (touch) {
    lastTapPath = entry.path
    lastTapAt = now
  } else {
    lastTapPath = null
    lastTapAt = 0
  }
  emit('row-click', entry, event)
}

function onRowFocus(index: number): void {
  focusIndex.value = index
}

function focusRow(index: number): void {
  const last = props.entries.length - 1
  if (last < 0) return
  const target = Math.min(Math.max(index, 0), last)
  const element = container.value
  if (element) {
    const row = isGrid.value ? Math.floor(target / columns.value) : target
    const top = isGrid.value ? GRID_PADDING + row * GRID_ROW_STEP : row * HOST_ROW_HEIGHT
    const height = isGrid.value ? GRID_TILE_HEIGHT : HOST_ROW_HEIGHT
    const visible = element.clientHeight || viewportHeight.value
    let nextScroll = element.scrollTop
    if (top < nextScroll) nextScroll = top
    else if (top + height > nextScroll + visible) nextScroll = top + height - visible
    if (nextScroll !== element.scrollTop) {
      element.scrollTop = nextScroll
      syncScrollTop(element.scrollTop)
      emit('scroll', element.scrollTop)
    }
  }
  focusIndex.value = target
  void nextTick(() => {
    container.value?.querySelector<HTMLElement>(`[data-index="${target}"]`)?.focus({ preventScroll: true })
  })
}

function onRowKey(entry: ManifestEntry, index: number, event: KeyboardEvent): void {
  const step = isGrid.value ? columns.value : 1
  if (isGrid.value && event.key === 'ArrowRight') {
    event.preventDefault()
    focusRow(index + 1)
  } else if (isGrid.value && event.key === 'ArrowLeft') {
    event.preventDefault()
    focusRow(index - 1)
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    focusRow(index + step)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    focusRow(index - step)
  } else if (event.key === 'Home') {
    event.preventDefault()
    focusRow(0)
  } else if (event.key === 'End') {
    event.preventDefault()
    focusRow(props.entries.length - 1)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    emit('row-open', entry)
  } else if (event.key === ' ') {
    event.preventDefault()
    emit('toggle', entry)
  }
}

function clearDragOver(): void {
  const hadTarget = dragOverPath.value !== null
  dragOverPath.value = null
  dragOverState.value = null
  if (hadTarget) emit('drag-target', null)
}

function setRowDragOver(path: string, state: HostDropState): void {
  const changed = dragOverPath.value !== path || dragOverState.value !== state
  dragOverPath.value = path
  dragOverState.value = state
  if (changed) emit('drag-target', { path, state })
}

let dragImageElement: HTMLElement | null = null
let dragImageTimer: ReturnType<typeof setTimeout> | null = null

function clearDragImage(): void {
  if (dragImageTimer !== null) clearTimeout(dragImageTimer)
  dragImageTimer = null
  dragImageElement?.remove()
  dragImageElement = null
}

function createHostDragImage(entry: ManifestEntry, count: number): HTMLElement {
  const image = document.createElement('div')
  image.className = 'host-drag-image'
  image.dataset.hostDragImage = 'true'
  image.setAttribute('aria-hidden', 'true')
  image.style.position = 'fixed'
  image.style.top = '-1000px'
  image.style.left = '-1000px'
  image.style.zIndex = '-1'
  image.style.display = 'inline-flex'
  image.style.alignItems = 'center'
  image.style.gap = '6px'
  image.style.maxWidth = '220px'
  image.style.padding = '5px 12px'
  image.style.borderRadius = '999px'
  image.style.overflow = 'hidden'
  image.style.whiteSpace = 'nowrap'
  image.style.pointerEvents = 'none'
  image.style.background = 'var(--surface)'
  image.style.color = 'var(--ink)'
  image.style.border = '1px solid color-mix(in srgb, var(--accent) 55%, var(--line))'
  image.style.boxShadow = '0 8px 22px color-mix(in srgb, var(--ink) 18%, transparent)'
  image.style.fontSize = 'var(--text-caption)'
  image.style.fontWeight = '600'

  const svgNS = 'http://www.w3.org/2000/svg'
  const icon = document.createElementNS(svgNS, 'svg')
  icon.setAttribute('viewBox', '0 0 24 24')
  icon.setAttribute('width', '14')
  icon.setAttribute('height', '14')
  icon.setAttribute('fill', 'none')
  icon.setAttribute('stroke', 'currentColor')
  icon.setAttribute('stroke-width', '1.7')
  icon.setAttribute('stroke-linecap', 'round')
  icon.setAttribute('stroke-linejoin', 'round')
  icon.setAttribute('aria-hidden', 'true')
  icon.style.flex = 'none'
  icon.style.color = 'var(--accent)'
  const path = document.createElementNS(svgNS, 'path')
  path.setAttribute('d', ICON_PATHS[entry.is_dir ? 'folder' : iconFor(entry)])
  icon.appendChild(path)

  const label = document.createElement('span')
  label.textContent = count > 1 ? `${entry.name} +${count - 1}` : entry.name
  label.style.overflow = 'hidden'
  label.style.textOverflow = 'ellipsis'

  image.append(icon, label)
  return image
}

function setHostDragImage(transfer: DataTransfer, entry: ManifestEntry, count: number): void {
  if (typeof transfer.setDragImage !== 'function') return
  clearDragImage()
  const image = createHostDragImage(entry, count)
  document.body.appendChild(image)
  dragImageElement = image
  try {
    transfer.setDragImage(image, 16, 16)
  } catch {
    clearDragImage()
    return
  }
  // The browser snapshots the element synchronously; keep it briefly for
  // engines that defer the capture, and always clear on dragend/unmount.
  dragImageTimer = setTimeout(clearDragImage, 200)
}

function onDragStart(entry: ManifestEntry, event: DragEvent): void {
  cancelLongPress()
  const target = event.target
  if (target instanceof Element && target.closest('button, input')) {
    event.preventDefault()
    return
  }
  const transfer = event.dataTransfer
  if (!transfer) return
  const dragged = props.selected.has(entry.path)
    ? props.entries.filter((item) => props.selected.has(item.path))
    : [entry]
  const paths = dragged.map((item) => item.path)
  rememberHostDragPaths(paths)
  clearDragOver()
  transfer.effectAllowed = 'copyMove'
  transfer.setData(HOST_DRAG_MIME, encodeHostDrag(paths))
  transfer.setData('text/plain', dragged.map((item) => item.name).join('\n'))
  setHostDragImage(transfer, entry, dragged.length)
}

function onDragEnd(): void {
  clearDragOver()
  clearHostDragPaths()
  clearDragImage()
}

function canAcceptDrop(transfer: DataTransfer | null): boolean {
  const types = dragTypes(transfer)
  return hasHostDrag(types) || hasExternalFiles(types)
}

// The virtual list owns its scroll area. Let a drag reach folders beyond
// the current window without moving the outer page.
function scrollOnDrag(event: DragEvent) {
  const element = container.value
  if (!element || !canAcceptDrop(event.dataTransfer)) return
  const { top, bottom } = element.getBoundingClientRect()
  const step = isGrid.value ? GRID_ROW_STEP : HOST_ROW_HEIGHT
  if (event.clientY < top + 32) element.scrollTop -= step
  else if (event.clientY > bottom - 32) element.scrollTop += step
  else return
  syncScrollTop(element.scrollTop)
  emit('scroll', element.scrollTop)
}

function onRowDragOver(entry: ManifestEntry, event: DragEvent): void {
  if (!entry.is_dir) {
    if (dragOverPath.value) clearDragOver()
    return
  }
  const feedback = hostDropFeedback(dragTypes(event.dataTransfer), entry.path, wantsCopy(event))
  if (!feedback) return
  event.preventDefault()
  event.stopPropagation()
  setRowDragOver(entry.path, feedback.state)
  if (event.dataTransfer) event.dataTransfer.dropEffect = feedback.effect
}

function onRowDragLeave(entry: ManifestEntry, event: DragEvent): void {
  if (dragOverPath.value !== entry.path) return
  if (dragStillInside(event)) return
  clearDragOver()
}

function onRowDrop(entry: ManifestEntry, event: DragEvent): void {
  if (!entry.is_dir || !canAcceptDrop(event.dataTransfer)) return
  event.preventDefault()
  event.stopPropagation()
  clearDragOver()
  const transfer = event.dataTransfer
  if (!transfer) return
  const types = dragTypes(transfer)
  if (hasHostDrag(types)) {
    const paths = decodeHostDrag(transfer.getData(HOST_DRAG_MIME))
    clearHostDragPaths()
    if (invalidHostDrop(paths, entry.path)) return
  } else {
    clearHostDragPaths()
  }
  emit('folder-drop', entry.path, event)
}

let resizeObserver: ResizeObserver | null = null
function onWindowDragEnd(): void {
  clearDragOver()
  clearHostDragPaths()
  clearDragImage()
}
onMounted(() => {
  measure()
  if (container.value && typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(measure)
    resizeObserver.observe(container.value)
  }
  window.addEventListener('dragend', onWindowDragEnd)
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  cancelLongPress()
  clearDragOver()
  clearHostDragPaths()
  cleanupMarquee()
  clearDragImage()
  window.removeEventListener('dragend', onWindowDragEnd)
  if (suppressClickTimer !== null) clearTimeout(suppressClickTimer)
  suppressClickTimer = null
})

watch(
  () => props.entries,
  (entries) => {
    if (!entries.length) focusIndex.value = 0
    else if (focusIndex.value >= entries.length) focusIndex.value = entries.length - 1
  },
)

watch(
  () => props.view,
  (next, previous) => {
    const oldView = previous
    const oldLayout = layoutFor(oldView, viewportWidth.value, props.entries.length)
    const top = container.value?.scrollTop ?? scrollTop.value
    const source = restoring ? anchor : anchorAt(top, oldLayout, props.entries.length)
    scheduleAnchorRestore(source)
  },
)

defineExpose({ scrollTo, getScrollTop, measure, restoreScroll })
</script>

<template>
  <div
    ref="container"
    role="listbox"
    aria-multiselectable="true"
    :aria-label="t('host_entries')"
    :data-view="isGrid ? 'grid' : 'list'"
    :data-columns="columns"
    :data-list-gutter="isGrid ? undefined : LIST_SIDE_GUTTER"
    tabindex="-1"
    class="relative min-h-160 flex-1 basis-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-10 border border-line bg-surface outline-none"
    :class="dragging ? 'cursor-default select-none' : ''"
    @scroll="onScroll"
    @dragover.capture="scrollOnDrag"
    @pointerdown="onContainerPointerDown"
  >
    <div v-if="entries.length" class="relative w-full" role="presentation" :style="{ height: `${totalHeight}px` }">
      <div
        v-for="row in visibleRows"
        :key="row.key"
        role="presentation"
        class="absolute"
        :class="isGrid ? 'grid gap-8' : 'flex'"
        :style="
          isGrid
            ? {
                top: `${row.top}px`,
                left: `${GRID_PADDING}px`,
                right: `${GRID_PADDING}px`,
                height: `${GRID_TILE_HEIGHT}px`,
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              }
            : { top: `${row.top}px`, left: '0', right: `${LIST_SIDE_GUTTER}px`, height: `${HOST_ROW_HEIGHT}px` }
        "
      >
        <div
          v-for="cell in row.cells"
          :key="cell.entry.path"
          role="option"
          :aria-selected="selected.has(cell.entry.path) ? 'true' : 'false'"
          :aria-label="cell.entry.name"
          :data-path="cell.entry.path"
          :data-index="cell.index"
          :tabindex="cell.index === focusIndex ? 0 : -1"
          :data-drop-state="dragOverPath === cell.entry.path && dragOverState ? dragOverState : undefined"
          draggable="true"
          class="relative flex min-w-0 cursor-default overflow-hidden rounded-8 transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          :class="[
            isGrid ? 'flex-col items-stretch gap-4 p-6' : 'flex-1 items-center gap-8 px-8',
            dragOverPath === cell.entry.path
              ? dragOverState === 'invalid'
                ? 'cursor-not-allowed bg-notice/10 ring-2 ring-notice ring-inset'
                : 'bg-accent/15 ring-2 ring-accent ring-inset'
              : selected.has(cell.entry.path)
                ? 'bg-selected ring-1 ring-accent/35 ring-inset'
                : 'hover:bg-soft',
          ]"
          @pointerdown="onRowPointerDown(cell.entry, $event)"
          @pointermove="onRowPointerMove"
          @pointerup="cancelLongPress"
          @pointercancel="cancelLongPress"
          @contextmenu.prevent
          @click="onRowClick(cell.entry, $event)"
          @dblclick="onRowDblclick(cell.entry)"
          @focus="onRowFocus(cell.index)"
          @keydown="onRowKey(cell.entry, cell.index, $event)"
          @dragstart="onDragStart(cell.entry, $event)"
          @dragend="onDragEnd"
          @dragover="onRowDragOver(cell.entry, $event)"
          @dragleave="onRowDragLeave(cell.entry, $event)"
          @drop="onRowDrop(cell.entry, $event)"
        >
          <span
            v-if="dragOverPath === cell.entry.path && dragOverState"
            class="pointer-events-none absolute z-10 grid size-20 place-items-center rounded-full border bg-surface shadow-sm"
            :class="[
              isGrid ? 'top-4 left-4' : 'top-1/2 right-36 -translate-y-1/2',
              dragOverState === 'invalid' ? 'border-notice text-notice' : 'border-accent text-accent',
            ]"
            :data-drop-icon="dragOverState === 'invalid' ? 'ban' : 'check'"
            aria-hidden="true"
          >
            <UiIcon :name="dragOverState === 'invalid' ? 'ban' : 'check'" class="size-13" />
          </span>
          <template v-if="isGrid">
            <span class="grid min-h-0 w-full flex-1 place-items-center overflow-hidden rounded-8 bg-soft">
              <img
                v-if="hasPreview(cell.entry)"
                :src="fileUrl(cell.entry.path)"
                alt=""
                loading="lazy"
                decoding="async"
                fetchpriority="low"
                draggable="false"
                class="size-full object-cover"
              />
              <UiIcon v-else :name="iconFor(cell.entry)" class="size-40" :class="iconTone(cell.entry)" />
            </span>
            <span class="flex min-w-0 flex-col gap-1">
              <span
                class="line-clamp-2 text-footnote leading-[1.3] font-medium wrap-anywhere text-ink"
                dir="auto"
                :title="cell.entry.name"
              >
                {{ cell.entry.name }}
              </span>
              <span class="truncate text-caption2 text-muted tabular-nums">{{ metaText(cell.entry) }}</span>
            </span>
            <UiIconButton
              v-if="!cell.entry.is_dir"
              icon="arrow"
              small
              class="host-grid-open absolute top-4 right-4 z-1 shrink-0 bg-surface transition-opacity duration-150 motion-reduce:transition-none"
              :label="t('host_open_file', { name: cell.entry.name })"
              @click.stop="emit('row-open', cell.entry)"
              @dblclick.stop
            />
          </template>
          <template v-else>
            <span class="grid size-32 shrink-0 place-items-center overflow-hidden rounded-8 bg-soft">
              <img
                v-if="hasPreview(cell.entry)"
                :src="fileUrl(cell.entry.path)"
                alt=""
                loading="lazy"
                decoding="async"
                fetchpriority="low"
                draggable="false"
                class="size-full object-cover"
              />
              <UiIcon v-else :name="iconFor(cell.entry)" class="size-17" :class="iconTone(cell.entry)" />
            </span>
            <span class="min-w-0 flex-1">
              <span class="block truncate text-body font-medium text-ink" dir="auto">{{ cell.entry.name }}</span>
              <span class="block truncate text-caption text-muted tabular-nums">{{ metaText(cell.entry) }}</span>
            </span>
            <UiIconButton
              v-if="!cell.entry.is_dir"
              icon="arrow"
              small
              class="shrink-0"
              :label="t('host_open_file', { name: cell.entry.name })"
              @click.stop="emit('row-open', cell.entry)"
              @dblclick.stop
            />
          </template>
        </div>
      </div>
    </div>
    <slot v-else name="empty">
      <p v-if="loading" class="m-0 h-full p-16 text-center text-footnote text-muted">{{ t('host_loading') }}</p>
    </slot>
    <div
      v-if="marqueeRect"
      class="pointer-events-none absolute z-20 rounded-4 border border-accent bg-accent/15"
      :style="{
        left: `${marqueeRect.left}px`,
        top: `${marqueeRect.top}px`,
        width: `${marqueeRect.width}px`,
        height: `${marqueeRect.height}px`,
      }"
      data-testid="host-marquee"
      aria-hidden="true"
    ></div>
  </div>
</template>

<style scoped>
.host-grid-open {
  opacity: 1;
}
@media (hover: hover) and (pointer: fine) {
  .host-grid-open {
    opacity: 0;
  }
  [role='option']:hover .host-grid-open,
  [role='option']:focus-within .host-grid-open {
    opacity: 1;
  }
}
</style>
