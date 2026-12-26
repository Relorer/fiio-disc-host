<script setup lang="ts">
/**
 * Shared video library view for Movies and Series. Reads video files from
 * the configured TF-card folders and plays them in a built-in HTML5 player
 * using the Host's Range-capable /files/ route.
 */
import { computed, onMounted, ref, watch } from 'vue'
import MediaImportButton from './MediaImportButton.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { encodeCardPath } from '../cardmode/scan'
import { loadVideosFromFolders, type VideoItem } from '../stores/hostState'
import UiIcon from '../ui/UiIcon.vue'

const props = defineProps<{
  title: string
  eyebrow: string
  folders: readonly string[]
  importFolder: string
  groupByFolder?: boolean
}>()

const videos = ref<VideoItem[]>([])
const loading = ref(false)
const active = ref<VideoItem | null>(null)
const selectedGroup = ref<string | null>(null)

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

async function refresh(): Promise<void> {
  loading.value = true
  try {
    videos.value = await loadVideosFromFolders(props.folders)
  } finally {
    loading.value = false
  }
}

const groups = computed(() => {
  const map = new Map<string, VideoItem[]>()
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

const videoSrc = (item: VideoItem) => `/files${encodeCardPath(item.path)}`

onMounted(() => void refresh())
watch(() => props.folders.join('|'), () => void refresh())
</script>

<template>
  <ViewHeading :eyebrow="eyebrow" :title="title" :meta="`${videos.length} videos`">
    <div class="flex flex-wrap items-center gap-12 self-end">
      <MediaImportButton
        :target-folder="importFolder"
        accept="video/*,.mkv,.avi,.mov,.webm,.mp4,.m4v"
        :label="`Import ${title.toLowerCase()}`"
        @done="refresh"
      />
    </div>
  </ViewHeading>

  <div v-if="active" class="mb-24 overflow-hidden rounded-14 border border-line bg-black">
    <div class="flex items-center justify-between gap-12 bg-raised px-14 py-10">
      <strong class="truncate text-body">{{ active.title }}</strong>
      <button
        type="button"
        class="grid size-30 place-items-center rounded-full text-secondary hover:bg-hover hover:text-ink"
        aria-label="Close video"
        @click="active = null"
      >
        <UiIcon name="close" class="size-16" />
      </button>
    </div>
    <video :src="videoSrc(active)" controls autoplay playsinline class="max-h-[70vh] w-full bg-black" />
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
          <button
            v-for="item in group.items"
            :key="item.path"
            type="button"
            class="group flex flex-col overflow-hidden rounded-12 border border-line bg-raised text-left hover:bg-soft"
            @click="active = item"
          >
            <div class="relative aspect-video w-full overflow-hidden bg-black/80">
              <video
                :src="`${videoSrc(item)}#t=2`"
                preload="metadata"
                muted
                playsinline
                class="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
              />
              <span
                class="pointer-events-none absolute inset-0 grid place-items-center bg-black/20 transition-colors group-hover:bg-black/35"
              >
                <span
                  class="grid size-44 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm transition-transform group-hover:scale-105"
                >
                  <UiIcon name="play" filled class="size-18 translate-x-1" />
                </span>
              </span>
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
          </button>
        </div>
      </section>
    </div>
  </template>
</template>
