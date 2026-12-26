<script lang="ts">
import type { VideoItem } from '../stores/hostState'

/** Module-level caches so switching between Movies & Series never reloads lists or frames. */
const listCache = new Map<string, VideoItem[]>()
const thumbCache = new Map<string, string>()
const thumbPending = new Set<string>()
let lastSeenManifestRev = -1
</script>

<script setup lang="ts">
/**
 * Shared video library view for Movies and Series. Reads video files from
 * the configured TF-card folders, caches thumbnails across route switches,
 * and plays videos in a built-in HTML5 player using /files/.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import MediaImportButton from './MediaImportButton.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { encodeCardPath } from '../cardmode/scan'
import { MkvAudioController, type AudioTrackOption } from '../media/mkvAudioPlayer'
import { loadVideosFromFolders, manifestRevision, type VideoItem as VideoEntry } from '../stores/hostState'
import UiIcon from '../ui/UiIcon.vue'

const props = defineProps<{
  title: string
  eyebrow: string
  folders: readonly string[]
  importFolder: string
  groupByFolder?: boolean
}>()

const videos = ref<VideoEntry[]>([])
const loading = ref(false)
const active = ref<VideoEntry | null>(null)
const selectedGroup = ref<string | null>(null)
const selectedPaths = ref<Set<string>>(new Set())
const lastClickedPath = ref<string | null>(null)
const thumbs = reactive<Record<string, string>>({})
const playerVideo = ref<HTMLVideoElement | null>(null)
let mkvAudio: MkvAudioController | null = null
const audioTracks = ref<AudioTrackOption[]>([])
const activeAudioTrack = ref<number | null>(null)
const wasmAudioActive = ref(false)
const wasmAudioMuted = ref(false)
const wasmAudioError = ref<string | null>(null)
const copiedUrl = ref(false)

function absoluteVideoUrl(item: VideoEntry): string {
  return new URL(videoSrc(item), window.location.origin).href
}

function openExternalM3u(item: VideoEntry): void {
  playerVideo.value?.pause()
  const url = absoluteVideoUrl(item)
  const content = `#EXTM3U\n#EXTINF:-1,${item.title}\n${url}\n`
  const blob = new Blob([content], { type: 'audio/x-mpegurl;charset=utf-8' })
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href
  const safeName = item.title.replace(/[\\/:*?"<>|]+/g, '_')
  a.download = `${safeName}.m3u`
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(href), 2000)
}

async function copyStreamUrl(item: VideoEntry): Promise<void> {
  const url = absoluteVideoUrl(item)
  try {
    await navigator.clipboard.writeText(url)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = url
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
  }
  copiedUrl.value = true
  window.setTimeout(() => {
    copiedUrl.value = false
  }, 1800)
}

function disposeMkvAudio(): void {
  mkvAudio?.dispose()
  mkvAudio = null
  audioTracks.value = []
  activeAudioTrack.value = null
  wasmAudioActive.value = false
  wasmAudioMuted.value = false
  wasmAudioError.value = null
}

async function attachMkvAudio(item: VideoEntry | null): Promise<void> {
  disposeMkvAudio()
  if (!item) return
  await nextTick()
  const el = playerVideo.value
  if (!el || active.value?.path !== item.path) return
  const ctrl = new MkvAudioController(el, videoSrc(item), (st) => {
    if (active.value?.path !== item.path) return
    audioTracks.value = st.tracks
    activeAudioTrack.value = st.activeTrack?.number ?? null
    wasmAudioActive.value = st.wasmActive
    wasmAudioError.value = st.error
  })
  mkvAudio = ctrl
  await ctrl.init()
}

function onSelectAudioTrack(ev: Event): void {
  const num = Number((ev.target as HTMLSelectElement).value)
  if (!Number.isFinite(num) || !mkvAudio) return
  void mkvAudio.selectTrack(num)
}

function toggleWasmMute(): void {
  wasmAudioMuted.value = !wasmAudioMuted.value
  mkvAudio?.setMuted(wasmAudioMuted.value)
}

const cacheKey = computed(() => props.folders.join('|'))

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

const videoSrc = (item: VideoEntry) => `/files${encodeCardPath(item.path)}`

function ensureThumb(item: VideoEntry): void {
  const existing = thumbCache.get(item.path)
  if (existing) {
    thumbs[item.path] = existing
    return
  }
  if (thumbPending.has(item.path) || typeof document === 'undefined') return
  thumbPending.add(item.path)
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'metadata'
  video.crossOrigin = 'anonymous'

  let done = false
  const cleanup = () => {
    done = true
    thumbPending.delete(item.path)
    video.removeAttribute('src')
    video.load()
  }

  const timer = window.setTimeout(cleanup, 12000)

  video.addEventListener(
    'loadedmetadata',
    () => {
      if (done) return
      const target = Number.isFinite(video.duration) && video.duration > 3 ? Math.min(2, video.duration * 0.1) : 0.2
      try {
        video.currentTime = target
      } catch {
        window.clearTimeout(timer)
        cleanup()
      }
    },
    { once: true },
  )

  video.addEventListener(
    'seeked',
    () => {
      if (done) return
      window.clearTimeout(timer)
      try {
        const w = video.videoWidth
        const h = video.videoHeight
        if (w > 0 && h > 0) {
          const maxW = 360
          const scale = Math.min(1, maxW / w)
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(w * scale))
          canvas.height = Math.max(1, Math.round(h * scale))
          const ctx = canvas.getContext('2d')
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
            const dataUrl = canvas.toDataURL('image/jpeg', 0.72)
            thumbCache.set(item.path, dataUrl)
            thumbs[item.path] = dataUrl
          }
        }
      } catch {
        // Ignore frame capture errors on unsupported codecs.
      } finally {
        cleanup()
      }
    },
    { once: true },
  )

  video.addEventListener(
    'error',
    () => {
      window.clearTimeout(timer)
      cleanup()
    },
    { once: true },
  )

  video.src = videoSrc(item)
}

function hydrateThumbs(items: readonly VideoEntry[]): void {
  for (const item of items) {
    const cached = thumbCache.get(item.path)
    if (cached) thumbs[item.path] = cached
    else ensureThumb(item)
  }
}

async function refresh(force = false): Promise<void> {
  const key = cacheKey.value
  const stale = lastSeenManifestRev !== manifestRevision.value
  if (stale) {
    listCache.clear()
    lastSeenManifestRev = manifestRevision.value
  }
  const mustFetch = force || stale
  const cached = !mustFetch ? listCache.get(key) : undefined
  if (cached) {
    videos.value = cached
    hydrateThumbs(cached)
    return
  }
  loading.value = true
  try {
    const items = await loadVideosFromFolders(props.folders, mustFetch)
    listCache.set(key, items)
    videos.value = items
    hydrateThumbs(items)
  } finally {
    loading.value = false
  }
}

const groups = computed(() => {
  const map = new Map<string, VideoEntry[]>()
  for (const item of videos.value) {
    const key = props.groupByFolder ? item.group : props.title
    const list = map.get(key)
    if (list) list.push(item)
    else map.set(key, [item])
  }
  return [...map.entries()].map(([name, items]) => ({ name, items }))
})

const shownGroups = computed(() =>
  selectedGroup.value ? groups.value.filter((g) => g.name === selectedGroup.value) : groups.value,
)

const flatShown = computed(() => shownGroups.value.flatMap((g) => g.items))

function handleCardClick(item: VideoEntry, event: MouseEvent): void {
  const path = item.path
  const list = flatShown.value
  if (event.shiftKey && lastClickedPath.value) {
    const a = list.findIndex((e) => e.path === lastClickedPath.value)
    const b = list.findIndex((e) => e.path === path)
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a <= b ? [a, b] : [b, a]
      const next = event.ctrlKey || event.metaKey ? new Set(selectedPaths.value) : new Set<string>()
      for (let i = lo; i <= hi; ++i) {
        const entry = list[i]
        if (entry) next.add(entry.path)
      }
      selectedPaths.value = next
      return
    }
  }
  if (event.ctrlKey || event.metaKey) {
    const next = new Set(selectedPaths.value)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    selectedPaths.value = next
    lastClickedPath.value = path
    return
  }
  selectedPaths.value = new Set([path])
  lastClickedPath.value = path
}

async function deleteSelected(): Promise<void> {
  const targets = [...selectedPaths.value]
  if (!targets.length) return
  const msg = targets.length === 1 ? `Delete "${targets[0]}"?` : `Delete ${targets.length} selected videos?`
  if (!window.confirm(msg)) return
  for (const path of targets) {
    try {
      await fetch(videoSrc({ path } as VideoEntry), { method: 'DELETE' })
      if (active.value?.path === path) active.value = null
      thumbCache.delete(path)
    } catch {
      // Continue deleting remaining selections.
    }
  }
  selectedPaths.value = new Set()
  await refresh(true)
}

async function deleteOne(item: VideoEntry): Promise<void> {
  if (!window.confirm(`Delete "${item.title}"?`)) return
  try {
    const res = await fetch(videoSrc(item), { method: 'DELETE' })
    if (res.ok) {
      if (active.value?.path === item.path) active.value = null
      thumbCache.delete(item.path)
      const next = new Set(selectedPaths.value)
      next.delete(item.path)
      selectedPaths.value = next
      await refresh(true)
    }
  } catch {
    // Ignore delete failure.
  }
}

onMounted(() => void refresh(false))
onBeforeUnmount(() => disposeMkvAudio())
watch(active, (item) => void attachMkvAudio(item))
watch(cacheKey, () => void refresh(false))
watch(manifestRevision, () => {
  listCache.clear()
  void refresh(true)
})
</script>

<template>
  <ViewHeading :eyebrow="eyebrow" :title="title" :meta="`${videos.length} videos`">
    <div class="flex flex-wrap items-center gap-10 self-end">
      <button
        type="button"
        :disabled="!selectedPaths.size"
        class="inline-flex shrink-0 items-center gap-6 rounded-full border px-14 py-7 text-footnote font-medium transition-opacity"
        :class="
          selectedPaths.size
            ? 'border-accent/40 bg-accent/10 text-accent hover:bg-accent/20'
            : 'border-line bg-raised text-muted opacity-45'
        "
        @click="deleteSelected"
      >
        <UiIcon name="trash" class="size-14" />
        <span>Delete{{ selectedPaths.size ? ` (${selectedPaths.size})` : '' }}</span>
      </button>
      <MediaImportButton
        :target-folder="importFolder"
        accept="video/*,.mkv,.avi,.mov,.webm,.mp4,.m4v"
        :label="`Import ${title.toLowerCase()}`"
        @done="refresh(true)"
      />
    </div>
  </ViewHeading>

  <div v-if="active" class="mb-24 overflow-hidden rounded-14 border border-line bg-black">
    <div class="flex items-center justify-between gap-12 bg-raised px-14 py-10">
      <strong class="min-w-0 truncate text-body">{{ active.title }}</strong>
      <div class="flex shrink-0 items-center gap-6">
        <button
          type="button"
          class="inline-flex items-center gap-6 rounded-full border border-line bg-soft px-10 py-4 text-caption font-medium text-ink transition-colors hover:bg-hover"
          title="Download .m3u playlist to open in VLC / MPC / PotPlayer / IINA"
          @click="openExternalM3u(active)"
        >
          <span>Open in player</span>
        </button>
        <button
          type="button"
          class="inline-flex items-center gap-6 rounded-full border border-line bg-soft px-10 py-4 text-caption font-medium text-ink transition-colors hover:bg-hover"
          title="Copy direct HTTP stream URL"
          @click="copyStreamUrl(active)"
        >
          <span>{{ copiedUrl ? 'Copied' : 'Copy URL' }}</span>
        </button>
        <button
          type="button"
          class="grid size-30 place-items-center rounded-full text-secondary hover:bg-hover hover:text-ink"
          aria-label="Close video"
          @click="active = null"
        >
          <UiIcon name="close" class="size-16" />
        </button>
      </div>
    </div>
    <video ref="playerVideo" :src="videoSrc(active)" controls autoplay playsinline class="max-h-[70vh] w-full bg-black" />
    <div
      v-if="audioTracks.length || wasmAudioError"
      class="flex flex-wrap items-center justify-between gap-10 border-t border-line bg-raised px-14 py-8 text-caption"
    >
      <div class="flex flex-wrap items-center gap-8">
        <span class="text-muted">Audio</span>
        <select
          v-if="audioTracks.length"
          :value="activeAudioTrack ?? undefined"
          class="rounded-8 border border-line bg-soft px-8 py-4 text-caption text-ink"
          @change="onSelectAudioTrack"
        >
          <option v-for="track in audioTracks" :key="track.number" :value="track.number">
            {{ track.label }}{{ track.needsWasm ? ' (WASM)' : '' }}
          </option>
        </select>
        <span
          v-if="wasmAudioActive"
          class="rounded-6 bg-accent/15 px-7 py-2 text-[11px] font-medium text-accent"
        >
          Software decoded in browser
        </span>
        <span v-if="wasmAudioError" class="text-danger">{{ wasmAudioError }}</span>
      </div>
      <button
        v-if="wasmAudioActive"
        type="button"
        class="rounded-8 border border-line bg-soft px-10 py-4 text-caption text-ink hover:bg-hover"
        @click="toggleWasmMute"
      >
        {{ wasmAudioMuted ? 'Unmute audio' : 'Mute audio' }}
      </button>
    </div>
  </div>

  <p v-if="loading" class="text-body text-muted">Loading…</p>
  <div v-else-if="!videos.length" class="max-w-640 rounded-14 border border-line bg-raised p-24 text-body text-muted">
    No video files found in
    <code class="text-ink">{{ folders.join(', ') }}</code>. Upload files here or change the folders in Settings →
    Media &amp; folders.
  </div>

  <template v-else>
    <div v-if="groupByFolder && groups.length > 1" class="mb-18 flex flex-wrap gap-8">
      <button
        type="button"
        class="rounded-full border px-14 py-6 text-footnote"
        :class="selectedGroup === null ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink'"
        @click="selectedGroup = null"
      >
        All ({{ groups.length }})
      </button>
      <button
        v-for="group in groups"
        :key="group.name"
        type="button"
        class="rounded-full border px-14 py-6 text-footnote"
        :class="selectedGroup === group.name ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink'"
        @click="selectedGroup = group.name"
      >
        {{ group.name }} ({{ group.items.length }})
      </button>
    </div>

    <div class="grid gap-24">
      <section v-for="group in shownGroups" :key="group.name">
        <h2 v-if="groupByFolder" class="mt-0 mb-10 text-title3 font-bold tracking-heading">{{ group.name }}</h2>
        <div class="grid grid-cols-3 gap-14 compact:grid-cols-2 phone:grid-cols-1">
          <div
            v-for="item in group.items"
            :key="item.path"
            role="button"
            tabindex="0"
            class="group relative flex cursor-pointer select-none flex-col overflow-hidden rounded-12 border bg-raised text-left transition-colors"
            :class="
              selectedPaths.has(item.path)
                ? 'border-accent bg-accent/10 ring-1 ring-accent/40'
                : 'border-line hover:bg-soft'
            "
            @click="handleCardClick(item, $event)"
            @dblclick="active = item"
          >
            <button
              type="button"
              class="absolute top-8 right-8 z-10 grid size-28 place-items-center rounded-full bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent"
              aria-label="Delete video"
              @click.stop="deleteOne(item)"
            >
              <UiIcon name="trash" class="size-14" />
            </button>
            <div class="relative aspect-video w-full overflow-hidden bg-black/80">
              <img
                v-if="thumbs[item.path]"
                :src="thumbs[item.path]"
                alt=""
                class="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
              />
              <button
                type="button"
                class="absolute inset-0 grid cursor-pointer place-items-center bg-black/20 transition-colors group-hover:bg-black/35"
                aria-label="Play video"
                @click.stop="active = item"
              >
                <span
                  class="grid size-44 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm transition-transform hover:scale-110"
                >
                  <UiIcon name="play" filled class="size-18" />
                </span>
              </button>
              <span
                class="pointer-events-none absolute right-8 bottom-8 rounded-6 bg-black/65 px-7 py-2 text-[11px] font-medium text-white tabular-nums backdrop-blur-sm"
              >
                {{ formatBytes(item.size) }}
              </span>
            </div>
            <div class="flex flex-col gap-4 p-12">
              <strong class="line-clamp-2 text-body font-semibold">{{ item.title }}</strong>
              <span class="truncate text-caption text-muted">{{ item.folder }}</span>
            </div>
          </div>
        </div>
      </section>
    </div>
  </template>
</template>
