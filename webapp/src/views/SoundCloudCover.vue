<script setup lang="ts">
/**
 * Lazy cover preview for a SoundCloud search row. The cover comes from the
 * local Host route via `fetchCover` (never from SoundCloud directly), only
 * once the row approaches the viewport; the object URL is revoked when the row
 * goes away or the track changes. Errors keep the placeholder icon.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchCover } from '../lib/soundcloud'
import UiIcon from '../ui/UiIcon.vue'
import { acquireSoundCloudCoverSlot } from './soundcloudCoverQueue'

const props = defineProps<{ id: string; hasCover: boolean }>()

const root = ref<HTMLElement | null>(null)
const url = ref<string | null>(null)
let controller: AbortController | null = null
let observer: IntersectionObserver | null = null
let started = false

function revoke(): void {
  const current = url.value
  if (!current) return
  url.value = null
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(current)
}

function stop(): void {
  controller?.abort()
  controller = null
  observer?.disconnect()
  observer = null
  revoke()
  started = false
}

async function load(): Promise<void> {
  if (started || !props.hasCover) return
  started = true
  observer?.disconnect()
  observer = null
  const current = new AbortController()
  controller = current
  let release: (() => void) | null = null
  try {
    release = await acquireSoundCloudCoverSlot(current.signal)
    current.signal.throwIfAborted()
    const cover = await fetchCover(props.id, { signal: current.signal })
    current.signal.throwIfAborted()
    if (typeof URL.createObjectURL !== 'function') return
    const objectUrl = URL.createObjectURL(new Blob([cover.bytes], { type: cover.mimeType }))
    revoke()
    url.value = objectUrl
  } catch {
    // Aborted or failed cover: keep the placeholder; the rest of the list is unaffected.
  } finally {
    release?.()
  }
}

function start(): void {
  if (!props.hasCover) return
  if (typeof IntersectionObserver === 'undefined') {
    void load()
    return
  }
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void load()
    },
    { rootMargin: '200px' },
  )
  observer.observe(root.value ?? document.body)
}

onMounted(() => {
  if (props.hasCover) start()
})

watch(
  () => [props.id, props.hasCover] as const,
  () => {
    stop()
    if (props.hasCover) start()
  },
)

onBeforeUnmount(stop)
</script>

<template>
  <div
    ref="root"
    data-testid="sc-cover"
    class="relative grid h-46 w-46 shrink-0 place-items-center overflow-hidden rounded-8 bg-soft text-muted phone:h-40 phone:w-40"
  >
    <img v-if="url" :src="url" alt="" loading="lazy" class="size-full object-cover" />
    <UiIcon v-else name="music" class="size-20" />
  </div>
</template>
