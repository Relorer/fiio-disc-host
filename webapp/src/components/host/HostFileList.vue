<script setup lang="ts">
/**
 * Virtualized Host file list: only rows near the viewport exist in the DOM.
 * Dumb presentation plus drag-source / drop-target intents; the view wires
 * selection, actions, previews and uploads.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ManifestEntry } from '../../cardmode/scan'
import {
  dragTypes,
  encodeHostDrag,
  formatHostDate,
  formatHostSize,
  hasExternalFiles,
  hasHostDrag,
  HOST_DRAG_MIME,
  HOST_ROW_HEIGHT,
  hostEntryKind,
  wantsCopy,
} from '../../domain/hostFiles'
import { locale, t } from '../../i18n'
import UiIcon from '../../ui/UiIcon.vue'
import UiIconButton from '../../ui/UiIconButton.vue'

const props = withDefaults(
  defineProps<{
    entries: readonly ManifestEntry[]
    selected: ReadonlySet<string>
    fileUrl: (path: string) => string
    loading?: boolean
  }>(),
  { loading: false },
)

const emit = defineEmits<{
  'row-click': [entry: ManifestEntry, event: MouseEvent]
  'row-open': [entry: ManifestEntry]
  toggle: [entry: ManifestEntry]
  'folder-drop': [destination: string, event: DragEvent]
  scroll: [top: number]
}>()

const OVERSCAN = 8
// Avoid downloading a camera roll just to draw 32 px icons. Larger images
// remain available from the preview dialog on demand.
const INLINE_IMAGE_BYTES = 64 * 1024
const container = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewport = ref(420)
const dragOverPath = ref<string | null>(null)
const focusIndex = ref(0)

const start = computed(() => Math.max(0, Math.floor(scrollTop.value / HOST_ROW_HEIGHT) - OVERSCAN))
const end = computed(() =>
  Math.min(props.entries.length, Math.ceil((scrollTop.value + viewport.value) / HOST_ROW_HEIGHT) + OVERSCAN),
)
const rows = computed(() =>
  props.entries.slice(start.value, end.value).map((entry, i) => ({ entry, index: start.value + i })),
)
const totalHeight = computed(() => props.entries.length * HOST_ROW_HEIGHT)

function measure(): void {
  const element = container.value
  if (!element) return
  viewport.value = element.clientHeight || 420
}

function onScroll(): void {
  const element = container.value
  if (!element) return
  scrollTop.value = element.scrollTop
  emit('scroll', element.scrollTop)
}

function scrollTo(top: number): void {
  const element = container.value
  scrollTop.value = top
  if (element) element.scrollTop = top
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

function metaText(entry: ManifestEntry): string {
  if (entry.is_dir) return t('host_folder')
  const parts = [formatHostSize(entry.size, locale.value)]
  const date = formatHostDate(entry.mtime, locale.value)
  if (date) parts.push(date)
  return parts.join(' · ')
}

const LONG_PRESS_MS = 500
const LONG_PRESS_SLOP = 10
let pressTimer: ReturnType<typeof setTimeout> | null = null
let pressPath: string | null = null
let pressStart: { x: number; y: number } | null = null
let suppressClickPath: string | null = null
let suppressClickTimer: ReturnType<typeof setTimeout> | null = null

function cancelLongPress(): void {
  if (pressTimer !== null) clearTimeout(pressTimer)
  pressTimer = null
  pressPath = null
  pressStart = null
}

// Touch screens have no Ctrl/Cmd or Shift; holding a row toggles it in the
// selection without opening it. Movement cancels the hold so scrolling stays
// responsive, and the click that follows a completed hold is ignored.
function onRowPointerDown(entry: ManifestEntry, event: PointerEvent): void {
  cancelLongPress()
  if (suppressClickTimer !== null) clearTimeout(suppressClickTimer)
  suppressClickTimer = null
  suppressClickPath = null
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
  focusIndex.value = props.entries.findIndex((item) => item.path === entry.path)
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true })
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
    const top = target * HOST_ROW_HEIGHT
    const height = element.clientHeight || viewport.value
    if (top < element.scrollTop) element.scrollTop = top
    else if (top + HOST_ROW_HEIGHT > element.scrollTop + height) {
      element.scrollTop = top + HOST_ROW_HEIGHT - height
    }
    scrollTop.value = element.scrollTop
    emit('scroll', element.scrollTop)
  }
  focusIndex.value = target
  void nextTick(() => {
    container.value?.querySelector<HTMLElement>(`[data-index="${target}"]`)?.focus()
  })
}

function onRowKey(entry: ManifestEntry, index: number, event: KeyboardEvent): void {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    focusRow(index + 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    focusRow(index - 1)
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
  transfer.effectAllowed = 'copyMove'
  transfer.setData(HOST_DRAG_MIME, encodeHostDrag(dragged.map((item) => item.path)))
  transfer.setData('text/plain', dragged.map((item) => item.name).join('\n'))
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
  if (event.clientY < top + 32) element.scrollTop -= HOST_ROW_HEIGHT
  else if (event.clientY > bottom - 32) element.scrollTop += HOST_ROW_HEIGHT
}

function onRowDragOver(entry: ManifestEntry, event: DragEvent): void {
  if (!entry.is_dir || !canAcceptDrop(event.dataTransfer)) return
  event.preventDefault()
  event.stopPropagation()
  dragOverPath.value = entry.path
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = hasExternalFiles(dragTypes(event.dataTransfer))
      ? 'copy'
      : wantsCopy(event)
        ? 'copy'
        : 'move'
  }
}

function onRowDragLeave(entry: ManifestEntry, event: DragEvent): void {
  if (dragOverPath.value !== entry.path) return
  const current = event.currentTarget
  if (current instanceof Node && event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return
  dragOverPath.value = null
}

function onRowDrop(entry: ManifestEntry, event: DragEvent): void {
  if (!entry.is_dir || !canAcceptDrop(event.dataTransfer)) return
  event.preventDefault()
  event.stopPropagation()
  dragOverPath.value = null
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

defineExpose({ scrollTo, getScrollTop, measure })
</script>

<template>
  <div
    ref="container"
    role="listbox"
    aria-multiselectable="true"
    :aria-label="t('host_entries')"
    class="h-[min(42vh,460px)] min-h-200 overflow-auto overscroll-contain rounded-10 border border-line bg-surface"
    @scroll="onScroll"
    @dragover.capture="scrollOnDrag"
  >
    <div v-if="entries.length" class="relative w-full" :style="{ height: `${totalHeight}px` }">
      <div
        v-for="row in rows"
        :key="row.entry.path"
        role="option"
        :aria-selected="selected.has(row.entry.path) ? 'true' : 'false'"
        :aria-label="row.entry.name"
        :data-path="row.entry.path"
        :data-index="row.index"
        :tabindex="row.index === focusIndex ? 0 : -1"
        draggable="true"
        class="absolute inset-x-0 flex cursor-default items-center gap-8 rounded-8 px-8 transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
        :class="[
          selected.has(row.entry.path) ? 'bg-selected' : 'hover:bg-soft',
          dragOverPath === row.entry.path ? 'bg-accent/15 ring-1 ring-accent ring-inset' : '',
        ]"
        :style="{ height: `${HOST_ROW_HEIGHT}px`, transform: `translateY(${row.index * HOST_ROW_HEIGHT}px)` }"
        @pointerdown="onRowPointerDown(row.entry, $event)"
        @pointermove="onRowPointerMove"
        @pointerup="cancelLongPress"
        @pointercancel="cancelLongPress"
        @contextmenu.prevent
        @click="onRowClick(row.entry, $event)"
        @dblclick="emit('row-open', row.entry)"
        @focus="onRowFocus(row.index)"
        @keydown="onRowKey(row.entry, row.index, $event)"
        @dragstart="onDragStart(row.entry, $event)"
        @dragover="onRowDragOver(row.entry, $event)"
        @dragleave="onRowDragLeave(row.entry, $event)"
        @drop="onRowDrop(row.entry, $event)"
      >
        <span class="grid size-32 shrink-0 place-items-center overflow-hidden rounded-8 bg-soft">
          <img
            v-if="
              row.entry.size <= INLINE_IMAGE_BYTES &&
              hostEntryKind(row.entry.name, Boolean(row.entry.is_dir)) === 'image'
            "
            :src="fileUrl(row.entry.path)"
            alt=""
            loading="lazy"
            decoding="async"
            fetchpriority="low"
            class="size-full object-cover"
          />
          <UiIcon
            v-else
            :name="iconFor(row.entry)"
            class="size-17"
            :class="row.entry.is_dir ? 'text-accent' : 'text-secondary'"
          />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-body font-medium text-ink" dir="auto">{{ row.entry.name }}</span>
          <span class="block truncate text-caption text-muted tabular-nums">{{ metaText(row.entry) }}</span>
        </span>
        <UiIconButton
          icon="arrow"
          small
          class="shrink-0"
          :label="
            row.entry.is_dir
              ? t('host_open_folder', { name: row.entry.name })
              : t('host_open_file', { name: row.entry.name })
          "
          @click.stop="emit('row-open', row.entry)"
        />
      </div>
    </div>
    <p v-else-if="loading" class="m-0 p-16 text-center text-footnote text-muted">{{ t('host_loading') }}</p>
  </div>
</template>
