<script setup lang="ts">
/**
 * YouTube music search, playlist browser, and download queue powered
 * by configured Invidious mirrors. Hidden from Music and search until at least one
 * mirror is configured in Settings -> Media & folders.
 */
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { t, locale } from '../i18n'
import { formatBytes } from '../domain/device'
import UiTextField from '../ui/UiTextField.vue'
import UiChoiceGroup from '../ui/UiChoiceGroup.vue'
import UiProgress from '../ui/UiProgress.vue'
import UiSkeleton from '../ui/UiSkeleton.vue'
import PlaylistCover from '../layout/PlaylistCover.vue'
import EmptyState from '../components/common/EmptyState.vue'
import CollectionHeading from './CollectionHeading.vue'
import {
  fetchInvidiousPlaylist,
  fetchInvidiousVideo,
  formatDuration,
  parseYouTubeTarget,
  searchInvidious,
  type InvidiousPlaylistDetails,
  type InvidiousSearchItem,
} from '../lib/invidious'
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
const quality = computed(() => hostState.settings.invidiousQuality)
const kind = ref('all')
const submitted = ref('')
/* --- Search & playlist loading --- */
const route = useRoute()
const router = useRouter()
let requestId = 0
function submitSearch() {
  const q = query.value.trim()
  if (!q) return
  if (route.query.q) void router.replace({ name: 'youtube' })
  void runSearch()
}
watch(
  () =>
    route.name === 'youtube' && youtubeConfigured.value && typeof route.query.q === 'string'
      ? route.query.q.trim()
      : '',
  (q) => {
    if (!q) return
    query.value = q
    void runSearch(true)
  },
  { immediate: true },
)
async function runSearch(fromGlobalSearch = false): Promise<void> {
  const q = query.value.trim()
  if (!q || !youtubeConfigured.value) return
  searchError.value = ''
  openPlaylist.value = null
  kind.value = 'all'
  submitted.value = q

  const id = ++requestId
  results.value = []
  activeMirror.value = ''
  searching.value = false
  playlistLoading.value = false
  // A song or artist name can also look like an eleven-character video ID.
  const direct = fromGlobalSearch && !/^https?:/i.test(q) ? null : parseYouTubeTarget(q)
  if (direct?.kind === 'playlist') {
    await loadPlaylist(direct.id, id)
    return
  }
  if (direct?.kind === 'video') {
    searching.value = true
    try {
      const details = await fetchInvidiousVideo(hostState.settings.invidiousMirrors, direct.id)
      if (id !== requestId) return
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
      if (id !== requestId) return
      searchError.value = err instanceof Error ? err.message : 'Failed to fetch video'
      results.value = []
    } finally {
      if (id === requestId) searching.value = false
    }
    return
  }

  searching.value = true
  try {
    const res = await searchInvidious(hostState.settings.invidiousMirrors, q, 'all')
    if (id !== requestId) return
    activeMirror.value = res.mirror
    results.value = res.items
  } catch (err) {
    if (id !== requestId) return
    searchError.value = err instanceof Error ? err.message : 'Search failed'
    results.value = []
  } finally {
    if (id === requestId) searching.value = false
  }
}

async function loadPlaylist(playlistId: string, id = ++requestId): Promise<void> {
  playlistLoading.value = true
  searchError.value = ''
  try {
    const pl = await fetchInvidiousPlaylist(hostState.settings.invidiousMirrors, playlistId)
    if (id !== requestId) return
    activeMirror.value = pl.mirror
    openPlaylist.value = pl
  } catch (err) {
    if (id !== requestId) return
    searchError.value = err instanceof Error ? err.message : 'Failed to load playlist'
  } finally {
    if (id === requestId) playlistLoading.value = false
  }
}

function downloadTrack(item: InvidiousSearchItem, subfolder?: string): void {
  enqueueYouTubeDownload(item, { subfolder, quality: quality.value })
  toast('youtube_queued', false, { title: item.title })
}

function downloadAllPlaylist(pl: InvidiousPlaylistDetails): void {
  const count = enqueueYouTubePlaylist(
    pl.title,
    pl.videos.filter((item) => !pending.value.has(item.id)),
    quality.value,
  )
  if (count > 0) toast('youtube_playlist_queued', false, { count })
}

const filters = computed(() => [
  { value: 'all', text: t('pc_all') },
  { value: 'video', text: t('tracks') },
  { value: 'playlist', text: t('playlists') },
])
const mixed = computed(
  () => results.value.some((r) => r.type === 'playlist') && results.value.some((r) => r.type === 'video'),
)
const rows = computed(
  () => openPlaylist.value?.videos ?? results.value.filter((item) => kind.value === 'all' || item.type === kind.value),
)
const pending = computed(() => new Set(youtubeJobs.jobs.filter((job) => !finished(job)).map((job) => job.videoId)))
function finished(job: YouTubeDownloadJob) {
  return ['cancelled', 'done', 'error'].includes(job.status)
}
function jobProgress(job: YouTubeDownloadJob) {
  if (job.status === 'uploading') return job.uploadPercent
  if (job.status === 'downloading' && job.totalBytes) return (job.downloadedBytes * 100) / job.totalBytes
  return null
}
function jobStatusText(job: YouTubeDownloadJob) {
  switch (job.status) {
    case 'queued':
      return t('pc_waiting')
    case 'resolving':
      return t('yt_resolving')
    case 'downloading':
      return (
        t('pc_downloading') +
        ' · ' +
        formatBytes(job.downloadedBytes, locale.value) +
        (job.totalBytes ? ' / ' + formatBytes(job.totalBytes, locale.value) : '')
      )
    case 'converting':
      return t('yt_converting')
    case 'uploading':
      return t('yt_uploading') + ' · ' + String(job.uploadPercent) + '%'
    case 'waiting':
      return job.error
        ? t('yt_retrying', { seconds: job.retryInSec, attempt: job.attempt + 1, max: job.maxAttempts }) +
            ' · ' +
            job.error
        : t('yt_next', { seconds: job.retryInSec })
    case 'cancelled':
      return t('yt_cancelled')
    case 'done':
      return t('yt_saved') + ' · ' + job.savedPath
    case 'error':
      return job.error || t('pc_failed')
  }
}
const action =
  'grid size-38 shrink-0 place-items-center rounded-full text-secondary hover:bg-hover hover:text-ink disabled:opacity-60 [&>svg]:size-18'
const broken = ref(new Set<string>())
function closePlaylist() {
  openPlaylist.value = null
  if (!results.value.length) submitted.value = ''
}
</script>

<template>
  <CollectionHeading :title="t('youtube')">
    <form v-if="youtubeConfigured" class="ui-toolbar" @submit.prevent="submitSearch">
      <UiTextField v-model="query" variant="search" class="min-w-0 flex-1" :label="t('youtube_search_hint')" />
      <UiPillButton
        type="submit"
        :disabled="searching || playlistLoading || !query.trim()"
        class="shrink-0 phone:px-16"
      >
        <UiIcon v-if="searching || playlistLoading" name="refresh" class="animate-spin" />{{ t('search') }}
      </UiPillButton>
    </form>
  </CollectionHeading>
  <EmptyState v-if="!youtubeConfigured" icon="youtube" :title="t('youtube')" :text="t('yt_setup')">
    <RouterLink
      to="/settings?part=media"
      class="inline-flex items-center gap-8 rounded-full bg-soft px-16 py-10 text-footnote text-secondary hover:bg-hover"
      ><UiIcon name="settings" class="size-16" />{{ t('settings') }}</RouterLink
    >
  </EmptyState>
  <div v-else class="grid min-w-0 gap-22">
    <details v-if="youtubeJobs.jobs.length" class="group/queue min-w-0 rounded-18 bg-soft px-16">
      <summary
        class="flex cursor-pointer list-none items-center gap-10 py-13 text-footnote font-semibold [&::-webkit-details-marker]:hidden"
      >
        <UiIcon name="download" class="size-17" />{{ t('pc_downloads') }}
        <span class="font-normal text-muted tabular-nums"
          >{{ activeYouTubeCount }} / {{ youtubeJobs.jobs.length }}</span
        >
        <span v-if="failedYouTubeCount" class="text-accent">{{ t('pc_failed') }} · {{ failedYouTubeCount }}</span>
        <UiIcon name="chevron" class="ml-auto size-16 group-open/queue:rotate-180" />
      </summary>
      <div v-for="job in youtubeJobs.jobs" :key="job.id" class="ui-line ui-media-row flex">
        <div class="min-w-0 flex-1">
          <p class="truncate text-footnote font-medium">{{ job.title }}</p>
          <p class="text-caption wrap-anywhere text-muted" :class="{ 'text-accent': job.status === 'error' }">
            {{ [job.formatLabel, jobStatusText(job)].filter(Boolean).join(' · ') }}
          </p>
          <UiProgress
            v-if="jobProgress(job) !== null"
            class="mt-5"
            variant="thin"
            :label="job.title"
            :value="jobProgress(job) ?? 0"
            :max="100"
          />
        </div>
        <a
          :class="action"
          :href="job.youtubeUrl"
          target="_blank"
          rel="noopener noreferrer"
          :aria-label="t('yt_original')"
          :title="t('yt_original')"
          ><UiIcon name="youtube"
        /></a>
        <button
          v-if="!finished(job)"
          :class="action"
          :aria-label="t('cancel')"
          :title="t('cancel')"
          @click="cancelYouTubeJob(job.id)"
        >
          <UiIcon name="close" />
        </button>
      </div>
      <div
        v-if="youtubeJobs.jobs.some(finished)"
        class="flex flex-wrap gap-14 border-t border-line py-12 text-footnote"
      >
        <button v-if="failedYouTubeCount" class="font-medium hover:underline" @click="retryFailedYouTubeJobs">
          {{ t('yt_retry') }}
        </button>
        <button class="text-secondary hover:underline" @click="clearFinishedYouTubeJobs">{{ t('yt_clear') }}</button>
      </div>
    </details>
    <div v-if="searchError" role="alert" class="rounded-14 bg-soft p-16 text-footnote">
      <p class="font-semibold">{{ t('yt_error') }}</p>
      <p class="mt-4 wrap-anywhere text-muted">{{ searchError }}</p>
    </div>
    <div v-if="searching || playlistLoading" role="status" :aria-label="t('pc_loading')">
      <div v-for="i in 5" :key="i" class="flex items-center gap-12 py-9">
        <UiSkeleton class="h-46 w-82 rounded-8 phone:w-64" />
        <div class="flex-1 space-y-8"><UiSkeleton class="h-12 w-2/3" /><UiSkeleton class="h-9 w-1/4" /></div>
      </div>
    </div>
    <section v-else-if="openPlaylist || results.length" class="min-w-0">
      <template v-if="openPlaylist">
        <button
          class="mb-16 inline-flex items-center gap-8 text-footnote text-secondary hover:text-ink"
          @click="closePlaylist"
        >
          <UiIcon name="back" class="size-16" />{{ t(results.length ? 'pc_results' : 'yt_back') }}
        </button>
        <div class="mb-22 flex items-center gap-20 phone:flex-col phone:gap-12 phone:text-center">
          <div class="aspect-square w-144 shrink-0 overflow-hidden rounded-14 bg-soft phone:w-108">
            <img
              v-if="openPlaylist.thumbnailUrl && !broken.has(openPlaylist.thumbnailUrl)"
              :src="openPlaylist.thumbnailUrl"
              alt=""
              class="size-full object-cover"
              @error="broken.add(openPlaylist.thumbnailUrl)"
            />
            <PlaylistCover v-else :name="openPlaylist.title" />
          </div>
          <div class="min-w-0 space-y-10">
            <h2 class="text-title2 font-bold tracking-heading wrap-anywhere" :title="activeMirror">
              {{ openPlaylist.title }}
            </h2>
            <p class="text-footnote wrap-anywhere text-muted">
              {{
                [openPlaylist.author, t('track_count', { count: openPlaylist.videoCount })].filter(Boolean).join(' · ')
              }}
            </p>
            <div class="flex flex-wrap items-center gap-10 phone:justify-center">
              <UiPillButton
                icon="download"
                :disabled="!rows.some((r) => !r.liveNow && !pending.has(r.id))"
                @click="downloadAllPlaylist(openPlaylist)"
                >{{ t('yt_save') }}</UiPillButton
              >
              <a
                :class="action"
                :href="openPlaylist.youtubeUrl"
                target="_blank"
                rel="noopener noreferrer"
                :aria-label="t('yt_original')"
                :title="t('yt_original')"
                ><UiIcon name="youtube"
              /></a>
            </div>
          </div>
        </div>
        <p v-if="!rows.length" class="text-muted">{{ t('yt_empty') }}</p>
      </template>
      <div v-else class="mb-12 flex flex-wrap items-center justify-between gap-10">
        <h2 class="text-title2 font-semibold" :title="activeMirror">
          {{ t('pc_results') }} <span class="ml-6 text-footnote font-normal text-muted">{{ rows.length }}</span>
        </h2>
        <UiChoiceGroup v-if="mixed" v-model="kind" :label="t('pc_results')" :options="filters" />
      </div>
      <ul>
        <li v-for="(item, index) in rows" :key="item.id + '-' + String(index)" class="group ui-line ui-media-row flex">
          <span
            v-if="openPlaylist"
            class="w-24 shrink-0 text-center text-caption text-muted tabular-nums phone:hidden"
            >{{ index + 1 }}</span
          >
          <div
            class="relative grid h-46 w-82 shrink-0 place-items-center overflow-hidden rounded-8 bg-soft text-muted phone:h-40 phone:w-60"
          >
            <img
              v-if="item.thumbnailUrl && !broken.has(item.thumbnailUrl)"
              :src="item.thumbnailUrl"
              alt=""
              loading="lazy"
              class="size-full object-cover"
              @error="broken.add(item.thumbnailUrl)"
            />
            <UiIcon v-else :name="item.type === 'playlist' ? 'playlist' : 'music'" class="size-20" />
          </div>
          <div class="min-w-0 flex-1">
            <button
              v-if="item.type === 'playlist'"
              class="block w-full truncate text-left font-medium hover:underline"
              :title="item.title"
              @click="loadPlaylist(item.id)"
            >
              {{ item.title }}
            </button>
            <p v-else class="truncate font-medium" :title="item.title">{{ item.title }}</p>
            <p class="truncate text-footnote text-muted">
              {{ item.author
              }}<span v-if="item.type === 'playlist'"
                >{{ item.author ? ' · ' : '' }}{{ t('track_count', { count: item.videoCount }) }}</span
              >
              <span v-else-if="item.liveNow" class="text-accent"> · {{ t('yt_live') }}</span>
              <span v-else-if="item.lengthSeconds" class="hidden tabular-nums phone:inline">
                · {{ formatDuration(item.lengthSeconds) }}</span
              >
            </p>
          </div>
          <span
            v-if="item.type === 'video' && !item.liveNow"
            class="text-footnote text-muted tabular-nums phone:hidden"
            >{{ formatDuration(item.lengthSeconds) }}</span
          >
          <div class="flex shrink-0 items-center">
            <a
              :class="action"
              :href="item.youtubeUrl"
              target="_blank"
              rel="noopener noreferrer"
              :aria-label="t('yt_original') + ' · ' + item.title"
              :title="t('yt_original')"
              ><UiIcon name="youtube"
            /></a>
            <button
              v-if="item.type === 'playlist'"
              :class="action"
              :aria-label="t('yt_open') + ' · ' + item.title"
              :title="t('yt_open')"
              @click="loadPlaylist(item.id)"
            >
              <UiIcon name="arrow" />
            </button>
            <button
              v-else-if="!item.liveNow"
              :class="action"
              :disabled="pending.has(item.id)"
              :aria-label="t('pc_download') + ' · ' + item.title"
              :title="t(pending.has(item.id) ? 'pc_waiting' : 'pc_download')"
              @click="downloadTrack(item, openPlaylist?.title)"
            >
              <UiIcon :name="pending.has(item.id) ? 'clock' : 'download'" />
            </button>
          </div>
        </li>
      </ul>
    </section>
    <EmptyState
      v-else-if="!searchError && submitted"
      icon="search"
      :title="t('search_nothing', { query: submitted })"
    />
    <EmptyState
      v-else-if="!searchError && !youtubeJobs.jobs.length"
      icon="youtube"
      :title="t('yt_start')"
      :text="t('yt_hint')"
    />
  </div>
</template>
