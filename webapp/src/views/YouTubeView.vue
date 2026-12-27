<script setup lang="ts">
/**
 * YouTube music search, preview, playlist browser, and download queue powered
 * by configured Invidious mirrors. Hidden from the sidebar until at least one
 * mirror is configured in Settings -> Media & folders.
 */
import { computed, ref } from 'vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import {
  fetchInvidiousPlaylist,
  fetchInvidiousVideo,
  formatDuration,
  parseYouTubeTarget,
  searchInvidious,
  type InvidiousPlaylistDetails,
  type InvidiousSearchItem,
} from '../lib/invidious'
import { browserPlayback, browserTrack, playInBrowser, toggleBrowser } from '../stores/browser'
import { hostState } from '../stores/hostState'
import { toast } from '../stores/ui'
import {
  activeYouTubeCount,
  cancelYouTubeJob,
  clearFinishedYouTubeJobs,
  enqueueYouTubeDownload,
  enqueueYouTubePlaylist,
  failedYouTubeCount,
  retryFailedYouTubeJobs,
  youtubeConfigured,
  youtubeJobs,
  type YouTubeDownloadJob,
} from '../stores/youtube'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'

const query = ref('')
const searching = ref(false)
const searchError = ref('')
const activeMirror = ref('')
const results = ref<InvidiousSearchItem[]>([])
const openPlaylist = ref<InvidiousPlaylistDetails | null>(null)
const playlistLoading = ref(false)
const previewLoadingId = ref('')
const lastPreviewVideoId = ref('')

const quality = computed(() => hostState.settings.invidiousQuality)

function isItemPlaying(id: string): boolean {
  return Boolean(lastPreviewVideoId.value === id && browserPlayback.playing && browserTrack.value?.path?.includes(id))
}

async function togglePreview(item: InvidiousSearchItem): Promise<void> {
  if (item.type !== 'video' || item.liveNow) return
  if (lastPreviewVideoId.value === item.id && browserTrack.value?.path?.includes(item.id)) {
    toggleBrowser()
    return
  }

  previewLoadingId.value = item.id
  searchError.value = ''
  try {
    const details = await fetchInvidiousVideo(hostState.settings.invidiousMirrors, item.id)
    const fmt = details.bestM4a ?? details.bestAudio
    if (!fmt) throw new Error('No playable audio stream found')
    lastPreviewVideoId.value = item.id
    playInBrowser(
      [
        {
          path: fmt.streamUrl,
          title: details.title || item.title,
          artist: details.author || item.author || null,
          album: 'YouTube',
          durationMs: details.lengthSeconds ? details.lengthSeconds * 1000 : null,
        },
      ],
      0,
    )
  } catch (err) {
    searchError.value = err instanceof Error ? err.message : 'Preview unavailable'
  } finally {
    previewLoadingId.value = ''
  }
}

/* --- Search & playlist loading --- */
async function runSearch(): Promise<void> {
  const q = query.value.trim()
  if (!q || !youtubeConfigured.value) return
  searchError.value = ''
  openPlaylist.value = null

  const direct = parseYouTubeTarget(q)
  if (direct?.kind === 'playlist') {
    await loadPlaylist(direct.id)
    return
  }
  if (direct?.kind === 'video') {
    searching.value = true
    try {
      const details = await fetchInvidiousVideo(hostState.settings.invidiousMirrors, direct.id)
      activeMirror.value = details.mirror
      results.value = [
        {
          type: 'video',
          id: details.videoId,
          title: details.title,
          author: details.author,
          lengthSeconds: details.lengthSeconds,
          videoCount: 0,
          thumbnailUrl: details.thumbnailUrl,
          youtubeUrl: details.youtubeUrl,
          liveNow: false,
        },
      ]
    } catch (err) {
      searchError.value = err instanceof Error ? err.message : 'Failed to fetch video'
      results.value = []
    } finally {
      searching.value = false
    }
    return
  }

  searching.value = true
  try {
    const res = await searchInvidious(hostState.settings.invidiousMirrors, q, 'all')
    activeMirror.value = res.mirror
    results.value = res.items
  } catch (err) {
    searchError.value = err instanceof Error ? err.message : 'Search failed'
    results.value = []
  } finally {
    searching.value = false
  }
}

async function loadPlaylist(playlistId: string): Promise<void> {
  playlistLoading.value = true
  searchError.value = ''
  try {
    const pl = await fetchInvidiousPlaylist(hostState.settings.invidiousMirrors, playlistId)
    activeMirror.value = pl.mirror
    openPlaylist.value = pl
  } catch (err) {
    searchError.value = err instanceof Error ? err.message : 'Failed to load playlist'
  } finally {
    playlistLoading.value = false
  }
}

function downloadTrack(item: InvidiousSearchItem, subfolder?: string): void {
  enqueueYouTubeDownload(item, { subfolder, quality: quality.value })
  toast('youtube_queued', false, { title: item.title })
}

function downloadAllPlaylist(pl: InvidiousPlaylistDetails): void {
  const count = enqueueYouTubePlaylist(pl.title, pl.videos, quality.value)
  if (count > 0) toast('youtube_playlist_queued', false, { count })
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function jobStatusText(job: YouTubeDownloadJob): string {
  switch (job.status) {
    case 'queued':
      return 'Queued'
    case 'resolving':
      return 'Resolving stream…'
    case 'downloading':
      return job.totalBytes > 0
        ? `Downloading ${formatBytes(job.downloadedBytes)} / ${formatBytes(job.totalBytes)}`
        : `Downloading ${formatBytes(job.downloadedBytes)}`
    case 'converting':
      return 'Converting to WAV in browser…'
    case 'uploading':
      return `Saving to player ${job.uploadPercent}%`
    case 'waiting':
      if (job.error) {
        return `Retrying in ${job.retryInSec}s (attempt ${job.attempt + 1}/${job.maxAttempts}) · ${job.error}`
      }
      return job.retryInSec > 0 ? `Next track in ${job.retryInSec}s…` : 'Waiting…'
    case 'cancelled':
      return 'Cancelled'
    case 'done':
      return `Saved: ${job.savedPath}`
    case 'error':
      return job.error || 'Failed'
  }
}
</script>

<template>
  <ViewHeading eyebrow="INVIDIOUS" title="YouTube" />

  <div
    v-if="!youtubeConfigured"
    class="max-w-720 rounded-12 border border-line bg-raised p-20 text-footnote text-secondary"
  >
    <p class="m-0">No Invidious mirrors configured yet.</p>
    <RouterLink
      to="/settings?part=media"
      class="mt-10 inline-flex items-center gap-6 text-ink underline underline-offset-2"
    >
      Open Settings → Media &amp; folders
    </RouterLink>
  </div>

  <div v-else class="grid gap-18">
    <!-- Search bar -->
    <form class="flex flex-wrap items-center gap-10" @submit.prevent="runSearch">
      <div class="relative min-w-220 flex-1">
        <UiIcon
          name="search"
          class="pointer-events-none absolute top-1/2 left-12 size-16 -translate-y-1/2 text-muted"
        />
        <input
          v-model="query"
          type="text"
          placeholder="Search music or paste YouTube link / playlist…"
          class="w-full rounded-10 border border-line bg-raised py-10 pr-14 pl-38 text-body text-ink focus:border-line focus:outline-none focus:ring-1 focus:ring-line"
        />
      </div>
      <UiPillButton type="submit" class="w-116 justify-center" :disabled="searching || !query.trim()">
        {{ searching ? 'Searching…' : 'Search' }}
      </UiPillButton>
    </form>

    <div v-if="activeMirror || searchError" class="flex flex-wrap items-center gap-12 text-caption">
      <span v-if="activeMirror" class="text-muted">Mirror: <code>{{ activeMirror }}</code></span>
      <span v-if="searchError" class="text-accent">{{ searchError }}</span>
    </div>

    <!-- Playlist detail view -->
    <section v-if="openPlaylist" class="grid gap-12 rounded-12 border border-line bg-raised p-16">
      <div class="flex flex-wrap items-center gap-12">
        <button
          type="button"
          class="inline-flex items-center gap-6 rounded-full border border-line bg-surface px-12 py-6 text-caption text-ink hover:bg-hover"
          @click="openPlaylist = null"
        >
          <UiIcon name="back" class="size-14" />
          Back
        </button>
        <div class="min-w-0 flex-1">
          <h3 class="m-0 truncate text-callout font-semibold">{{ openPlaylist.title }}</h3>
          <p class="m-0 text-caption text-muted">
            {{ openPlaylist.author }} · {{ openPlaylist.videoCount }} tracks
          </p>
        </div>
        <a
          :href="openPlaylist.youtubeUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="rounded-full border border-line bg-surface px-12 py-6 text-caption text-ink hover:bg-hover"
        >
          Open on YouTube ↗
        </a>
        <UiPillButton @click="downloadAllPlaylist(openPlaylist)">Download playlist</UiPillButton>
      </div>

      <div class="grid gap-6">
        <div
          v-for="item in openPlaylist.videos"
          :key="item.id"
          class="flex items-center gap-12 rounded-10 border border-line bg-surface px-12 py-8"
        >
          <img
            v-if="item.thumbnailUrl"
            :src="item.thumbnailUrl"
            alt=""
            loading="lazy"
            class="h-40 w-56 shrink-0 rounded-6 object-cover"
          />
          <div class="min-w-0 flex-1">
            <div class="truncate text-footnote font-medium text-ink">{{ item.title }}</div>
            <div class="truncate text-caption text-muted">
              {{ item.author }}
              <template v-if="item.lengthSeconds"> · {{ formatDuration(item.lengthSeconds) }}</template>
            </div>
          </div>
          <button
            type="button"
            class="grid size-32 shrink-0 place-items-center rounded-full border border-line bg-raised text-ink hover:bg-hover"
            :aria-label="isItemPlaying(item.id) ? 'Pause' : 'Preview'"
            :disabled="previewLoadingId === item.id"
            @click="togglePreview(item)"
          >
            <UiIcon :name="isItemPlaying(item.id) ? 'pause' : 'play'" class="size-14" />
          </button>
          <a
            :href="item.youtubeUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="hidden rounded-full border border-line bg-raised px-10 py-5 text-caption text-muted hover:text-ink sm:inline-flex"
          >
            YT ↗
          </a>
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-full bg-accent px-12 py-6 text-caption font-medium text-white hover:opacity-90"
            @click="downloadTrack(item, openPlaylist?.title)"
          >
            <UiIcon name="download" class="size-13" />
            <span>Save</span>
          </button>
        </div>
      </div>
    </section>

    <!-- Search results -->
    <section v-else-if="results.length" class="grid gap-8">
      <div
        v-for="item in results"
        :key="`${item.type}-${item.id}`"
        class="flex items-center gap-12 rounded-12 border border-line bg-raised px-12 py-10"
      >
        <img
          v-if="item.thumbnailUrl"
          :src="item.thumbnailUrl"
          alt=""
          loading="lazy"
          class="h-48 w-68 shrink-0 rounded-8 object-cover"
        />
        <div class="min-w-0 flex-1">
          <div class="truncate text-body font-medium text-ink">{{ item.title }}</div>
          <div class="truncate text-caption text-muted">
            {{ item.author }}
            <template v-if="item.type === 'playlist'"> · Playlist ({{ item.videoCount }})</template>
            <template v-else-if="item.liveNow"> · LIVE</template>
            <template v-else-if="item.lengthSeconds"> · {{ formatDuration(item.lengthSeconds) }}</template>
          </div>
        </div>
        <a
          :href="item.youtubeUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="hidden rounded-full border border-line bg-surface px-10 py-5 text-caption text-muted hover:text-ink sm:inline-flex"
        >
          YouTube ↗
        </a>
        <template v-if="item.type === 'playlist'">
          <UiPillButton variant="secondary" :disabled="playlistLoading" @click="loadPlaylist(item.id)">
            Open
          </UiPillButton>
        </template>
        <template v-else-if="!item.liveNow">
          <button
            type="button"
            class="grid size-34 shrink-0 place-items-center rounded-full border border-line bg-surface text-ink hover:bg-hover"
            :aria-label="isItemPlaying(item.id) ? 'Pause' : 'Preview'"
            :disabled="previewLoadingId === item.id"
            @click="togglePreview(item)"
          >
            <UiIcon :name="isItemPlaying(item.id) ? 'pause' : 'play'" class="size-14" />
          </button>
          <button
            type="button"
            class="grid size-34 shrink-0 place-items-center rounded-full bg-accent text-white hover:opacity-90"
            aria-label="Download"
            title="Download"
            @click="downloadTrack(item)"
          >
            <UiIcon name="download" class="size-15" />
          </button>
        </template>
      </div>
    </section>

    <!-- Download queue -->
    <section v-if="youtubeJobs.jobs.length" class="grid gap-10 rounded-12 border border-line bg-raised p-16">
      <div class="flex items-center justify-between gap-12">
        <h3 class="m-0 text-callout font-semibold">
          Downloads
          <span v-if="activeYouTubeCount" class="ml-6 text-caption font-normal text-muted">
            ({{ activeYouTubeCount }} active)
          </span>
        </h3>
        <div class="flex items-center gap-8">
          <button
            v-if="failedYouTubeCount > 0"
            type="button"
            class="rounded-full border border-line bg-surface px-12 py-5 text-caption text-ink hover:bg-hover"
            @click="retryFailedYouTubeJobs"
          >
            Retry failed ({{ failedYouTubeCount }})
          </button>
          <button
            type="button"
            class="rounded-full border border-line bg-surface px-12 py-5 text-caption text-muted hover:text-ink"
            @click="clearFinishedYouTubeJobs"
          >
            Clear finished
          </button>
        </div>
      </div>
      <div class="grid gap-6">
        <div
          v-for="job in youtubeJobs.jobs"
          :key="job.id"
          class="flex flex-wrap items-center justify-between gap-8 rounded-8 border border-line bg-surface px-12 py-8"
        >
          <div class="min-w-0 flex-1">
            <div class="truncate text-footnote font-medium text-ink">{{ job.title }}</div>
            <div class="truncate text-caption text-muted">
              <span v-if="job.formatLabel">{{ job.formatLabel }} · </span>
              <span :class="job.status === 'error' ? 'text-accent' : job.status === 'done' ? 'text-green-500' : ''">
                {{ jobStatusText(job) }}
              </span>
            </div>
          </div>
          <div class="flex items-center gap-10">
            <button
              v-if="job.status !== 'done' && job.status !== 'error' && job.status !== 'cancelled'"
              type="button"
              class="rounded-full border border-line bg-raised px-10 py-4 text-caption text-muted hover:text-accent"
              @click="cancelYouTubeJob(job.id)"
            >
              Cancel
            </button>
            <a
              :href="job.youtubeUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-caption text-muted underline-offset-2 hover:text-ink hover:underline"
            >
              Original ↗
            </a>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
