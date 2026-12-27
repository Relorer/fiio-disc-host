<script setup lang="ts">
/**
 * YouTube music search, preview, playlist browser, and download queue powered
 * by configured Invidious mirrors. Hidden from the sidebar until at least one
 * mirror is configured in Settings -> Media & folders.
 */
import { computed, onBeforeUnmount, ref } from 'vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import {
  fetchInvidiousPlaylist,
  fetchInvidiousVideo,
  formatBitrate,
  formatDuration,
  parseYouTubeTarget,
  searchInvidious,
  type InvidiousPlaylistDetails,
  type InvidiousQualityMode,
  type InvidiousSearchItem,
  type InvidiousSearchType,
} from '../lib/invidious'
import { hostState, updateHostSettings } from '../stores/hostState'
import { toast } from '../stores/ui'
import {
  activeYouTubeCount,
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
const searchType = ref<InvidiousSearchType>('video')
const searching = ref(false)
const searchError = ref('')
const activeMirror = ref('')
const results = ref<InvidiousSearchItem[]>([])
const openPlaylist = ref<InvidiousPlaylistDetails | null>(null)
const playlistLoading = ref(false)

const quality = computed<InvidiousQualityMode>({
  get: () => hostState.settings.invidiousQuality,
  set: (val) => {
    void updateHostSettings({ invidiousQuality: val })
  },
})

/* --- Inline audio preview player --- */
const previewAudioRef = ref<HTMLAudioElement | null>(null)
const previewId = ref('')
const previewTitle = ref('')
const previewAuthor = ref('')
const previewUrl = ref('')
const previewFormatLabel = ref('')
const previewYouTubeUrl = ref('')
const previewLoading = ref(false)
const previewPlaying = ref(false)
const previewTime = ref(0)
const previewDuration = ref(0)

function stopPreview(): void {
  const el = previewAudioRef.value
  if (el) {
    el.pause()
    el.removeAttribute('src')
    el.load()
  }
  previewId.value = ''
  previewTitle.value = ''
  previewAuthor.value = ''
  previewUrl.value = ''
  previewFormatLabel.value = ''
  previewYouTubeUrl.value = ''
  previewLoading.value = false
  previewPlaying.value = false
  previewTime.value = 0
  previewDuration.value = 0
}

async function togglePreview(item: InvidiousSearchItem): Promise<void> {
  if (item.type !== 'video' || item.liveNow) return
  const el = previewAudioRef.value
  if (previewId.value === item.id && el) {
    if (previewPlaying.value) {
      el.pause()
    } else {
      await el.play().catch(() => undefined)
    }
    return
  }

  stopPreview()
  previewId.value = item.id
  previewTitle.value = item.title
  previewAuthor.value = item.author
  previewYouTubeUrl.value = item.youtubeUrl
  previewLoading.value = true

  try {
    const details = await fetchInvidiousVideo(hostState.settings.invidiousMirrors, item.id)
    const fmt = details.bestM4a ?? details.bestAudio
    if (!fmt) throw new Error('No playable audio stream found')
    previewUrl.value = fmt.streamUrl
    previewFormatLabel.value = `${fmt.container.toUpperCase()} · ${formatBitrate(fmt.bitrate)}`
    if (el) {
      el.src = fmt.streamUrl
      await el.play()
    }
  } catch (err) {
    previewLoading.value = false
    stopPreview()
    searchError.value = err instanceof Error ? err.message : 'Preview unavailable'
  }
}

function onPreviewSeek(event: Event): void {
  const el = previewAudioRef.value
  const input = event.target as HTMLInputElement
  if (el) el.currentTime = Number(input.value) || 0
}

onBeforeUnmount(() => {
  stopPreview()
})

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
    const res = await searchInvidious(hostState.settings.invidiousMirrors, q, searchType.value)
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
          class="w-full rounded-10 border border-line bg-raised py-10 pr-14 pl-38 text-body text-ink outline-offset-2 focus:border-secondary"
        />
      </div>
      <select
        v-model="searchType"
        class="rounded-10 border border-line bg-raised px-12 py-10 text-footnote text-ink"
        aria-label="Search type"
      >
        <option value="video">Tracks / Videos</option>
        <option value="playlist">Playlists</option>
        <option value="all">All</option>
      </select>
      <select
        v-model="quality"
        class="rounded-10 border border-line bg-raised px-12 py-10 text-footnote text-ink"
        aria-label="Download quality"
      >
        <option value="m4a">Best compatible (M4A / AAC)</option>
        <option value="highest-wav">Highest bitrate (convert to WAV)</option>
      </select>
      <UiPillButton type="submit" :disabled="searching || !query.trim()">
        {{ searching ? 'Searching…' : 'Search' }}
      </UiPillButton>
    </form>

    <div v-if="activeMirror || searchError" class="flex flex-wrap items-center gap-12 text-caption">
      <span v-if="activeMirror" class="text-muted">Mirror: <code>{{ activeMirror }}</code></span>
      <span v-if="searchError" class="text-accent">{{ searchError }}</span>
    </div>

    <!-- Inline Preview Player -->
    <div
      v-show="previewId"
      class="flex flex-wrap items-center gap-12 rounded-12 border border-line bg-raised px-16 py-12"
    >
      <audio
        ref="previewAudioRef"
        preload="none"
        @playing="
          previewLoading = false;
          previewPlaying = true
        "
        @pause="previewPlaying = false"
        @ended="previewPlaying = false"
        @timeupdate="previewTime = previewAudioRef?.currentTime ?? 0"
        @durationchange="previewDuration = previewAudioRef?.duration || 0"
        @error="
          previewLoading = false;
          previewPlaying = false
        "
      />
      <button
        type="button"
        class="grid size-36 shrink-0 place-items-center rounded-full bg-accent text-white hover:opacity-90"
        :aria-label="previewPlaying ? 'Pause preview' : 'Play preview'"
        @click="previewPlaying ? previewAudioRef?.pause() : previewAudioRef?.play()"
      >
        <UiIcon :name="previewPlaying ? 'pause' : 'play'" class="size-16" />
      </button>
      <div class="min-w-160 flex-1">
        <div class="truncate text-footnote font-semibold text-ink">{{ previewTitle }}</div>
        <div class="truncate text-caption text-muted">
          {{ previewAuthor }}
          <template v-if="previewFormatLabel"> · {{ previewFormatLabel }}</template>
          <template v-if="previewLoading"> · Loading preview…</template>
        </div>
        <input
          type="range"
          min="0"
          :max="previewDuration || 1"
          step="0.5"
          :value="previewTime"
          class="mt-4 w-full accent-progress-fill"
          @input="onPreviewSeek"
        />
      </div>
      <div class="flex shrink-0 items-center gap-8 text-caption text-muted tabular-nums">
        <span>{{ formatDuration(previewTime) || '0:00' }}</span>
        <span>/</span>
        <span>{{ formatDuration(previewDuration) || '0:00' }}</span>
      </div>
      <a
        v-if="previewYouTubeUrl"
        :href="previewYouTubeUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="rounded-full border border-line bg-surface px-10 py-5 text-caption text-ink hover:bg-hover"
      >
        YouTube ↗
      </a>
      <button
        type="button"
        class="grid size-30 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
        aria-label="Close preview"
        @click="stopPreview"
      >
        <UiIcon name="close" class="size-14" />
      </button>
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
            :aria-label="previewId === item.id && previewPlaying ? 'Pause' : 'Preview'"
            @click="togglePreview(item)"
          >
            <UiIcon :name="previewId === item.id && previewPlaying ? 'pause' : 'play'" class="size-14" />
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
            :aria-label="previewId === item.id && previewPlaying ? 'Pause' : 'Preview'"
            @click="togglePreview(item)"
          >
            <UiIcon :name="previewId === item.id && previewPlaying ? 'pause' : 'play'" class="size-14" />
          </button>
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-full bg-accent px-14 py-7 text-caption font-medium text-white hover:opacity-90"
            @click="downloadTrack(item)"
          >
            <UiIcon name="download" class="size-13" />
            <span>Download</span>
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
    </section>
  </div>
</template>
