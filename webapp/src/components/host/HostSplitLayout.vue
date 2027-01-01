<script setup lang="ts">
/**
 * Recursive Host split layout geometry. Leaves render the pane slot; splits
 * size their two children with a flex-grow ratio and expose a keyboard and
 * pointer draggable divider in the split's effective axis.
 */
import { computed, onBeforeUnmount } from 'vue'
import {
  clampHostSplitRatio,
  HOST_SPLIT_MAX_RATIO,
  HOST_SPLIT_MIN_RATIO,
  HOST_SPLIT_MIN_PANE_PX,
  type HostLayoutNode,
  type HostPaneNode,
  type HostSplitAxis,
  type HostSplitNode,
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

const axis = computed<HostSplitAxis>(() => {
  const node = props.node
  if (node.kind !== 'split') return 'row'
  return props.narrow && node.axis === 'row' ? 'column' : node.axis
})

const dividerLabel = computed(() => t(axis.value === 'row' ? 'host_side_by_side' : 'host_stacked'))

interface DividerDrag {
  pointerId: number
  splitId: string
  startRatio: number
  startPos: number
  total: number
  axis: HostSplitAxis
  element: HTMLElement | null
}

let drag: DividerDrag | null = null

function dividerSpace(element: HTMLElement, currentAxis: HostSplitAxis): number {
  const parent = element.parentElement
  if (!parent) return 0
  const rect = parent.getBoundingClientRect()
  const own = element.getBoundingClientRect()
  const total = currentAxis === 'row' ? rect.width : rect.height
  const gap = currentAxis === 'row' ? own.width : own.height
  return Math.max(1, total - gap)
}

function removeDividerListeners(): void {
  window.removeEventListener('pointermove', onDividerPointerMove)
  window.removeEventListener('pointerup', onDividerPointerEnd)
  window.removeEventListener('pointercancel', onDividerPointerEnd)
}

function endDividerDrag(): void {
  if (drag?.element) {
    try {
      drag.element.releasePointerCapture(drag.pointerId)
    } catch {
      // The pointer may already be released.
    }
  }
  drag = null
  removeDividerListeners()
}

function onDividerPointerDown(node: HostSplitNode, event: PointerEvent): void {
  if (event.pointerType === 'mouse' && event.button !== 0) return
  const element = event.currentTarget
  if (!(element instanceof HTMLElement)) return
  const currentAxis = axis.value
  const total = dividerSpace(element, currentAxis)
  drag = {
    pointerId: event.pointerId,
    splitId: node.id,
    startRatio: node.ratio,
    startPos: currentAxis === 'row' ? event.clientX : event.clientY,
    total,
    axis: currentAxis,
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
  const ratio = clampHostSplitRatio(drag.startRatio + delta / drag.total, drag.total, HOST_SPLIT_MIN_PANE_PX)
  event.preventDefault()
  emit('resize', drag.splitId, ratio)
}

function onDividerPointerEnd(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointerId) return
  endDividerDrag()
}

function onDividerKey(node: HostSplitNode, event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const currentAxis = axis.value
  const step = event.shiftKey ? 0.1 : 0.05
  let next: number | null = null
  if (currentAxis === 'row') {
    if (event.key === 'ArrowLeft') next = node.ratio - step
    else if (event.key === 'ArrowRight') next = node.ratio + step
  } else {
    if (event.key === 'ArrowUp') next = node.ratio - step
    else if (event.key === 'ArrowDown') next = node.ratio + step
  }
  if (event.key === 'Home') next = HOST_SPLIT_MIN_RATIO
  else if (event.key === 'End') next = HOST_SPLIT_MAX_RATIO
  if (next === null) return
  event.preventDefault()
  emit('resize', node.id, clampHostSplitRatio(next))
}

function onDividerReset(node: HostSplitNode): void {
  emit('resize', node.id, 0.5)
}

onBeforeUnmount(endDividerDrag)
</script>

<template>
  <div
    v-if="node.kind === 'split'"
    class="host-split"
    :class="axis === 'row' ? 'host-split-row' : 'host-split-column'"
    :data-split-id="node.id"
    :data-axis="node.axis"
    :data-effective-axis="axis"
  >
    <div class="host-split-child" :style="{ flexGrow: node.ratio }">
      <HostSplitLayout :node="node.first" :narrow="narrow" @resize="(id, ratio) => emit('resize', id, ratio)">
        <template #pane="scope">
          <slot name="pane" v-bind="scope" />
        </template>
      </HostSplitLayout>
    </div>
    <div
      role="separator"
      tabindex="0"
      class="host-split-divider"
      :class="axis === 'row' ? 'host-split-divider-row' : 'host-split-divider-column'"
      :aria-orientation="axis === 'row' ? 'vertical' : 'horizontal'"
      :aria-label="dividerLabel"
      :aria-valuemin="Math.round(HOST_SPLIT_MIN_RATIO * 100)"
      :aria-valuemax="Math.round(HOST_SPLIT_MAX_RATIO * 100)"
      :aria-valuenow="Math.round(node.ratio * 100)"
      :data-testid="`host-split-divider-${node.id}`"
      @pointerdown="onDividerPointerDown(node, $event)"
      @keydown="onDividerKey(node, $event)"
      @dblclick="onDividerReset(node)"
    >
      <span class="host-split-grip" aria-hidden="true"></span>
    </div>
    <div class="host-split-child" :style="{ flexGrow: 1 - node.ratio }">
      <HostSplitLayout :node="node.second" :narrow="narrow" @resize="(id, ratio) => emit('resize', id, ratio)">
        <template #pane="scope">
          <slot name="pane" v-bind="scope" />
        </template>
      </HostSplitLayout>
    </div>
  </div>
  <slot v-else name="pane" :pane="node" />
</template>

<style scoped>
.host-split {
  display: flex;
  flex: 1 1 0;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.host-split-row {
  flex-direction: row;
}
.host-split-column {
  flex-direction: column;
}
.host-split-child {
  display: flex;
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.host-split-divider {
  position: relative;
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  border: 0;
  border-radius: 999px;
  background: transparent;
  touch-action: none;
  outline: none;
  transition: background-color 140ms ease;
}
.host-split-divider-row {
  width: 12px;
  cursor: col-resize;
}
.host-split-divider-column {
  height: 12px;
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
