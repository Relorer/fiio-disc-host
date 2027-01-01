<script setup lang="ts">
/**
 * Stable mount for one Host file tab. The manager keys this wrapper by tab id
 * and only changes the Teleport target when the tab moves to another pane, so
 * the HostFileTab instance, its DOM and scroll position survive splits,
 * moves, pane resizes and layout tree rebuilds.
 */
import { nextTick, onUpdated, ref, watch } from 'vue'
import type { ManifestEntry } from '../cardmode/scan'
import type { HostFileTabApi, HostTabInfo } from '../domain/hostFiles'
import type { UploadItemWithHandle } from '../stores/uploads'
import HostFileTab from './HostFileTab.vue'

const props = defineProps<{
  tabId: string
  initialFolder: string
  target: string
  active: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{
  update: [info: HostTabInfo]
  preview: [context: { entry: ManifestEntry; legacy: boolean }]
  transfer: [request: { paths: string[]; destination: string; copy: boolean }]
  upload: [request: { destination: string; items: UploadItemWithHandle[] }]
  notify: [notice: { text: string; error?: boolean }]
}>()

const tabApi = ref<HostFileTabApi | null>(null)
let pendingScroll: { element: HTMLElement; top: number }[] = []

function setTabApi(element: unknown): void {
  if (element && typeof element === 'object' && 'getFolder' in element && 'getSelection' in element) {
    tabApi.value = element as HostFileTabApi
  } else {
    tabApi.value = null
  }
}

function restoreScroll(saved: readonly { element: HTMLElement; top: number }[]): void {
  for (const entry of saved) {
    if (entry.element.isConnected) entry.element.scrollTop = entry.top
  }
}

// Capture from the old pane body before Teleport moves this tab to the new one.
watch(
  () => props.target,
  (_next, previous) => {
    if (typeof document === 'undefined') return
    const root = document.querySelector<HTMLElement>(previous)
    if (!root) return
    pendingScroll = Array.from(root.querySelectorAll<HTMLElement>('[role="listbox"]')).map((element) => ({
      element,
      top: element.scrollTop,
    }))
  },
  { flush: 'pre' },
)

onUpdated(() => {
  if (!pendingScroll.length) return
  const saved = pendingScroll
  restoreScroll(saved)
  void nextTick(() => {
    restoreScroll(saved)
    if (pendingScroll === saved) pendingScroll = []
  })
})

defineExpose({ getTabApi: () => tabApi.value })
</script>

<template>
  <Teleport :to="props.target" :disabled="props.disabled === true">
    <HostFileTab
      v-show="props.active"
      :ref="setTabApi"
      :tab-id="props.tabId"
      :initial-folder="props.initialFolder"
      :active="props.active"
      @update="emit('update', $event)"
      @preview="emit('preview', $event)"
      @transfer="emit('transfer', $event)"
      @upload="emit('upload', $event)"
      @notify="emit('notify', $event)"
    />
  </Teleport>
</template>
