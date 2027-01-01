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
      totalHeight: count * HOST_ROW_HEIGHT,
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
  dragOverPath.value = null
  dragOverState.value = null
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
}

function onDragEnd(): void {
  clearDragOver()
  clearHostDragPaths()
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
  dragOverPath.value = entry.path
  dragOverState.value = feedback.state
  if (event.dataTransfer) event.dataTransfer.dropEffect = feedback.effect
}

function onRowDragLeave(entry: ManifestEntry, event: DragEvent): void {
  if (dragOverPath.value !== entry.path) return
  const current = event.currentTarget
  if (current instanceof Node && event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return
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
onMounted(() => {
  measure()
  if (container.value && typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(measure)
    resizeObserver.observe(container.value)
  }
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  cancelLongPress()
  clearDragOver()
  clearHostDragPaths()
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
    class="min-h-160 flex-1 basis-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-10 border border-line bg-surface"
    @scroll="onScroll"
    @dragover.capture="scrollOnDrag"
  >
    <div v-if="entries.length" class="relative w-full" role="presentation" :style="{ height: `${totalHeight}px` }">
      <div
        v-for="row in visibleRows"
        :key="row.key"
        role="presentation"
        class="absolute"
        :class="isGrid ? 'grid gap-8' : 'inset-x-0 flex'"
        :style="
          isGrid
            ? {
                top: `${row.top}px`,
                left: `${GRID_PADDING}px`,
                right: `${GRID_PADDING}px`,
                height: `${GRID_TILE_HEIGHT}px`,
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              }
            : { top: `${row.top}px`, left: '0', right: '0', height: `${HOST_ROW_HEIGHT}px` }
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
              icon="arrow"
              small
              class="host-grid-open absolute top-4 right-4 z-1 shrink-0 bg-surface transition-opacity duration-150 motion-reduce:transition-none"
              :label="
                cell.entry.is_dir
                  ? t('host_open_folder', { name: cell.entry.name })
                  : t('host_open_file', { name: cell.entry.name })
              "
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
              icon="arrow"
              small
              class="shrink-0"
              :label="
                cell.entry.is_dir
                  ? t('host_open_folder', { name: cell.entry.name })
                  : t('host_open_file', { name: cell.entry.name })
              "
              @click.stop="emit('row-open', cell.entry)"
              @dblclick.stop
            />
          </template>
        </div>
      </div>
    </div>
    <p v-else-if="loading" class="m-0 p-16 text-center text-footnote text-muted">{{ t('host_loading') }}</p>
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
