<script setup lang="ts">
/**
 * Absolute Host split layout. Flat keyed pane wrappers and dividers keep each
 * pane's DOM (and teleported tabs) stable while the split tree changes; the
 * tree supplies pixel geometry, minimum bounds and keyboard/pointer dividers.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  clampHostSplitRatioForTree,
  hostLayoutGeometry,
  hostSplitRatioBounds,
  type HostDividerBox,
  type HostLayoutNode,
  type HostPaneNode,
  type HostSplitAxis,
} from '../../domain/hostLayout'
import { t } from '../../i18n'

const props = defineProps<{
  node: HostLayoutNode
  narrow: boolean
}>()

const emit = defineEmits<{
  resize: [splitId: string, ratio: number]
}>()

defineSlots<{
  pane(props: { pane: HostPaneNode }): unknown
}>()

const stage = ref<HTMLElement | null>(null)
const width = ref(0)
const height = ref(0)
let observer: ResizeObserver | null = null

function measure(): void {
  const element = stage.value
  if (!element) return
  const rect = element.getBoundingClientRect()
  if (rect.width > 0) width.value = rect.width
  if (rect.height > 0) height.value = rect.height
}

function onWindowResize(): void {
  measure()
}

const geometry = computed(() => hostLayoutGeometry(props.node, width.value, height.value, props.narrow))
const paneBoxes = computed(() => geometry.value.panes)
const dividerBoxes = computed(() => geometry.value.dividers)
const dividerLabel = computed(() => t('host_resize_panes'))

interface DividerDrag {
  pointerId: number
  splitId: string
  startRatio: number
  startPos: number
  total: number
  min: number
  max: number
  axis: HostSplitAxis
  element: HTMLElement
}

let drag: DividerDrag | null = null

function removeDividerListeners(): void {
  window.removeEventListener('pointermove', onDividerPointerMove)
  window.removeEventListener('pointerup', onDividerPointerEnd)
  window.removeEventListener('pointercancel', onDividerPointerEnd)
}

function endDividerDrag(): void {
  if (drag) {
    try {
      drag.element.releasePointerCapture(drag.pointerId)
    } catch {
      // The pointer may already be released.
    }
  }
  drag = null
  removeDividerListeners()
}

function onDividerPointerDown(divider: HostDividerBox, event: PointerEvent): void {
  if (event.pointerType === 'mouse' && event.button !== 0) return
  const element = event.currentTarget
  if (!(element instanceof HTMLElement)) return
  const node = divider.split
  const axis = divider.axis
  const total = divider.available
  const bounds = hostSplitRatioBounds(node, total, props.narrow)
  drag = {
    pointerId: event.pointerId,
    splitId: node.id,
    startRatio: clampHostSplitRatioForTree(node, node.ratio, total, props.narrow),
    startPos: axis === 'row' ? event.clientX : event.clientY,
    total: Math.max(1, total),
    min: bounds.min,
    max: bounds.max,
    axis,
    element,
  }
  try {
    element.setPointerCapture(event.pointerId)
  } catch {
    // Pointer capture is optional; the window listeners still follow the drag.
  }
  event.preventDefault()
  window.addEventListener('pointermove', onDividerPointerMove, { passive: false })
  window.addEventListener('pointerup', onDividerPointerEnd)
  window.addEventListener('pointercancel', onDividerPointerEnd)
}

function onDividerPointerMove(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointerId) return
  const position = drag.axis === 'row' ? event.clientX : event.clientY
  const delta = position - drag.startPos
  const ratio = Math.min(drag.max, Math.max(drag.min, drag.startRatio + delta / drag.total))
  event.preventDefault()
  emit('resize', drag.splitId, ratio)
}

function onDividerPointerEnd(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointerId) return
  endDividerDrag()
}

function onDividerKey(divider: HostDividerBox, event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const node = divider.split
  const axis = divider.axis
  const total = divider.available
  const bounds = hostSplitRatioBounds(node, total, props.narrow)
  const current = clampHostSplitRatioForTree(node, node.ratio, total, props.narrow)
  const step = event.shiftKey ? 0.1 : 0.05
  let next: number | null = null
  if (axis === 'row') {
    if (event.key === 'ArrowLeft') next = current - step
    else if (event.key === 'ArrowRight') next = current + step
  } else {
    if (event.key === 'ArrowUp') next = current - step
    else if (event.key === 'ArrowDown') next = current + step
  }
  if (event.key === 'Home') next = bounds.min
  else if (event.key === 'End') next = bounds.max
  if (next === null) return
  event.preventDefault()
  emit('resize', node.id, clampHostSplitRatioForTree(node, next, total, props.narrow))
}

function onDividerReset(divider: HostDividerBox): void {
  const node = divider.split
  emit('resize', node.id, clampHostSplitRatioForTree(node, 0.5, divider.available, props.narrow))
}

onMounted(() => {
  measure()
  window.addEventListener('resize', onWindowResize)
  if (stage.value && typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(measure)
    observer.observe(stage.value)
  }
})

onBeforeUnmount(() => {
  endDividerDrag()
  window.removeEventListener('resize', onWindowResize)
  observer?.disconnect()
  observer = null
})
</script>

<template>
  <div ref="stage" class="host-split-stage" data-testid="host-split-stage">
    <div
      v-for="box in paneBoxes"
      :key="box.pane.id"
      class="host-pane-position"
      :data-pane-position="box.pane.id"
      :style="{
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      }"
    >
      <slot name="pane" :pane="box.pane" />
    </div>
    <div
      v-for="divider in dividerBoxes"
      :key="divider.split.id"
      role="separator"
      tabindex="0"
      class="host-split-divider"
      :class="divider.axis === 'row' ? 'host-split-divider-row' : 'host-split-divider-column'"
      :style="{
        left: `${divider.x}px`,
        top: `${divider.y}px`,
        width: `${divider.width}px`,
        height: `${divider.height}px`,
      }"
      :aria-orientation="divider.axis === 'row' ? 'vertical' : 'horizontal'"
      :aria-label="dividerLabel"
      :aria-valuemin="Math.round(divider.bounds.min * 100)"
      :aria-valuemax="Math.round(divider.bounds.max * 100)"
      :aria-valuenow="Math.round(divider.ratio * 100)"
      :data-split-id="divider.split.id"
      :data-axis="divider.split.axis"
      :data-effective-axis="divider.axis"
      :data-testid="`host-split-divider-${divider.split.id}`"
      @pointerdown="onDividerPointerDown(divider, $event)"
      @keydown="onDividerKey(divider, $event)"
      @dblclick="onDividerReset(divider)"
    >
      <span class="host-split-grip" aria-hidden="true"></span>
    </div>
  </div>
</template>

<style scoped>
.host-split-stage {
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.host-pane-position {
  position: absolute;
  display: flex;
  min-width: 0;
  min-height: 0;
}
.host-split-divider {
  position: absolute;
  z-index: 2;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 999px;
  background: transparent;
  touch-action: none;
  outline: none;
  transition: background-color 140ms ease;
}
.host-split-divider-row {
  cursor: col-resize;
}
.host-split-divider-column {
  cursor: row-resize;
}
.host-split-divider:hover,
.host-split-divider:focus-visible,
.host-split-divider:active {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
.host-split-divider:focus-visible {
  box-shadow: inset 0 0 0 2px var(--accent);
}
.host-split-grip {
  display: block;
  border-radius: 999px;
  background: var(--line);
}
.host-split-divider-row .host-split-grip {
  width: 3px;
  height: 34px;
}
.host-split-divider-column .host-split-grip {
  width: 34px;
  height: 3px;
}
.host-split-divider:hover .host-split-grip,
.host-split-divider:focus-visible .host-split-grip,
.host-split-divider:active .host-split-grip {
  background: var(--accent);
}
@media (prefers-reduced-motion: reduce) {
  .host-split-divider {
    transition: none;
  }
}
</style>
