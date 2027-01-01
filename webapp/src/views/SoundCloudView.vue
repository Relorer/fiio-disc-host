<script setup lang="ts">
/**
 * SoundCloud track search and download queue. Searches run through the local
 * Host (/api/soundcloud/*) only: no Invidious mirrors, OAuth or player are
 * involved, so the screen works like YouTubeView without any setup gate.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale, t, type MessageKey } from '../i18n'
import { formatBytes } from '../domain/device'
import { formatDuration } from '../domain/track'
import EmptyState from '../components/common/EmptyState.vue'
import CollectionHeading from './CollectionHeading.vue'
import SoundCloudCover from './SoundCloudCover.vue'
import { SoundCloudError, resolveSoundCloudTrack, searchSoundCloud, type Track } from '../lib/soundcloud'
import { toast } from '../stores/ui'
import {
  activeSoundCloudCount,
  cancelSoundCloudJob,
  clearFinishedSoundCloudJobs,
  enqueueSoundCloudTrack,
  failedSoundCloudCount,
  removeSoundCloudJob,
  retryFailedSoundCloudJobs,
  retrySoundCloudJob,
  soundcloudJobs,
  type SoundCloudDownloadJob,
} from '../stores/soundcloud'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import UiProgress from '../ui/UiProgress.vue'
import UiSkeleton from '../ui/UiSkeleton.vue'
import UiTextField from '../ui/UiTextField.vue'

interface SearchFailure {
  code: string | null
  detail: string
  retryAfterSec: number | undefined
}

const ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  host_unsupported: 'sc_error_host_unsupported',
  network_error: 'sc_error_network',
  unsupported_url: 'sc_error_unsupported_url',
  not_found: 'sc_error_not_found',
  bad_request: 'sc_error_bad_request',
  unavailable: 'sc_error_track_unavailable',
  upstream_unavailable: 'sc_error_unavailable',
  service_unavailable: 'sc_error_unavailable',
  upstream_error: 'sc_error_upstream',
  invalid_response: 'sc_error_bad_response',
  http_error: 'sc_error_bad_response',
}

const UNAVAILABLE_KEYS: Readonly<Record<string, MessageKey>> = {
  blocked: 'sc_unavailable_blocked',
  drm: 'sc_unavailable_drm',
  preview_only: 'sc_unavailable_preview_only',
  no_audio: 'sc_unavailable_no_audio',
}

const action =
  'grid size-38 shrink-0 place-items-center rounded-full text-secondary hover:bg-hover hover:text-ink disabled:opacity-60 [&>svg]:size-18'

const route = useRoute()
const router = useRouter()

const query = ref('')
const searching = ref(false)
const loadingMore = ref(false)
const searchError = ref<SearchFailure | null>(null)
const searchCancelled = ref(false)
const submitted = ref('')
const results = ref<Track[]>([])
const nextOffset = ref<number | null>(null)

let requestSeq = 0
let searchController: AbortController | null = null
let moreController: AbortController | null = null

function toFailure(error: unknown): SearchFailure {
  if (error instanceof SoundCloudError) {
    return { code: error.code, detail: error.message, retryAfterSec: error.retryAfterSec }
  }
  return {
    code: null,
    detail: error instanceof Error ? error.message : String(error),
    retryAfterSec: undefined,
  }
}

function failureText(failure: SearchFailure): string {
  if (failure.code === 'rate_limited') {
    return t('sc_error_rate_limited', { seconds: failure.retryAfterSec ?? 1 })
  }
  const key = failure.code ? ERROR_KEYS[failure.code] : undefined
  return key ? t(key) : failure.detail || t('sc_error_generic')
}

function soundCloudLink(value: string): string | null {
  if (/^https?:\/\//i.test(value)) return value
  if (/^(?:www\.|m\.|on\.)?soundcloud\.com\//i.test(value)) return `https://${value}`
  return null
}

function mergeTracks(existing: readonly Track[], incoming: readonly Track[]): Track[] {
  const seen = new Set(existing.map((track) => track.id))
  const merged = [...existing]
  for (const track of incoming) {
    if (seen.has(track.id)) continue
    seen.add(track.id)
    merged.push(track)
  }
  return merged
}

async function runSearch(term = query.value.trim()): Promise<void> {
  const q = term.trim()
  if (!q) return
  const id = ++requestSeq
  searchController?.abort()
  moreController?.abort()
  moreController = null
  const controller = new AbortController()
  searchController = controller
  query.value = q
  submitted.value = q
  searching.value = true
  loadingMore.value = false
  searchError.value = null
  searchCancelled.value = false
  results.value = []
  nextOffset.value = null
  try {
    const link = soundCloudLink(q)
    if (link) {
      const track = await resolveSoundCloudTrack(link, { signal: controller.signal })
      if (id !== requestSeq) return
      results.value = [track]
      nextOffset.value = null
    } else {
      const page = await searchSoundCloud(q, 0, { signal: controller.signal })
      if (id !== requestSeq) return
      results.value = mergeTracks([], page.items)
      nextOffset.value = page.nextOffset
    }
  } catch (error) {
    if (id !== requestSeq || controller.signal.aborted) return
    searchError.value = toFailure(error)
  } finally {
    if (id === requestSeq) {
      searching.value = false
      if (searchController === controller) searchController = null
    }
  }
}

async function loadMore(): Promise<void> {
  const offset = nextOffset.value
  if (offset === null || loadingMore.value || searching.value) return
  const id = requestSeq
  moreController?.abort()
  const controller = new AbortController()
  moreController = controller
  loadingMore.value = true
  searchError.value = null
  try {
    const page = await searchSoundCloud(submitted.value, offset, { signal: controller.signal })
    if (id !== requestSeq || controller.signal.aborted) return
    results.value = mergeTracks(results.value, page.items)
    nextOffset.value = page.nextOffset
  } catch (error) {
    if (id !== requestSeq || controller.signal.aborted) return
    searchError.value = toFailure(error)
  } finally {
    if (id === requestSeq) {
      loadingMore.value = false
      if (moreController === controller) moreController = null
    }
  }
}

function submitSearch(): void {
  const q = query.value.trim()
  if (!q) return
  if (route.query.q) void router.replace({ query: { ...route.query, q: undefined } })
  void runSearch(q)
}

function cancelSearch(): void {
  moreController?.abort()
  moreController = null
  loadingMore.value = false
  const controller = searchController
  if (!controller) return
  searchController = null
  requestSeq++
  controller.abort()
  searching.value = false
  searchCancelled.value = true
}

function retrySearch(): void {
  const q = query.value.trim() || submitted.value
  if (!q) return
  void runSearch(q)
}

watch(
  () => (typeof route.query.q === 'string' ? route.query.q.trim() : ''),
  (q) => {
    if (!q) return
    query.value = q
    void runSearch(q)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  requestSeq++
  searchController?.abort()
  moreController?.abort()
  searchController = null
  moreController = null
})

function formatTrackDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  return formatDuration(ms) ?? ''
}

function unavailableText(reason: string): string {
  return t(UNAVAILABLE_KEYS[reason] ?? 'sc_unavailable_other')
}

function finished(job: SoundCloudDownloadJob): boolean {
  return ['done', 'error', 'cancelled'].includes(job.status)
}

function isActive(job: SoundCloudDownloadJob): boolean {
  return !finished(job)
}

function jobTitle(job: SoundCloudDownloadJob): string {
  return job.title || job.trackId || job.sourceUrl || t('sc_unknown_track')
}

function jobErrorText(job: SoundCloudDownloadJob): string {
  if (job.errorCode === 'rate_limited') return t('sc_error_rate_limited_short')
  const key = job.errorCode ? ERROR_KEYS[job.errorCode] : undefined
  return key ? t(key) : job.error || t('pc_failed')
}

function jobStatusText(job: SoundCloudDownloadJob): string {
  switch (job.status) {
    case 'queued':
      return t('pc_waiting')
    case 'resolving':
      return t('sc_resolving')
    case 'downloading': {
      const parts =
        job.partCount > 0
          ? ' · ' + t('sc_parts', { index: Math.min(job.partIndex + 1, job.partCount), total: job.partCount })
          : ''
      return t('pc_downloading') + parts + ' · ' + formatBytes(job.loadedBytes, locale.value)
    }
    case 'packing':
      return t('sc_packing')
    case 'uploading':
      return t('sc_uploading') + ' · ' + String(job.uploadPercent) + '%'
    case 'waiting':
      return job.error
        ? t('sc_retrying', { seconds: job.retryInSec, attempt: job.attempt + 1, max: job.maxAttempts }) +
            ' · ' +
            job.error
        : t('sc_next', { seconds: job.retryInSec })
    case 'cancelled':
      return t('sc_cancelled')
    case 'done':
      return job.savedPath ? t('sc_saved') + ' · ' + job.savedPath : t('sc_saved')
    case 'error':
      return jobErrorText(job)
  }
}

function jobProgress(job: SoundCloudDownloadJob): number | null {
  if (job.status === 'uploading') return job.uploadPercent
  if (job.status === 'downloading' && job.partCount > 0) {
    const current = Math.max(0, Math.min(job.partIndex, job.partCount))
    const within =
      job.partTotalBytes && job.partTotalBytes > 0
        ? Math.max(0, Math.min(1, job.partLoadedBytes / job.partTotalBytes))
        : 0
    return Math.min(100, ((current + within) / job.partCount) * 100)
  }
  return null
}

const jobsByTrack = computed(() => {
  const map = new Map<string, SoundCloudDownloadJob>()
  for (const job of soundcloudJobs.jobs) {
    if (!job.trackId || map.has(job.trackId)) continue
    map.set(job.trackId, job)
  }
  return map
})

const rows = computed(() =>
  results.value.map((track) => {
    const job = jobsByTrack.value.get(track.id) ?? null
    return {
      track,
      job,
      duration: formatTrackDuration(track.durationMs),
      unavailable: track.unavailableReason === null ? null : unavailableText(track.unavailableReason),
      status: job ? jobStatusText(job) : '',
      progress: job ? jobProgress(job) : null,
    }
  }),
)

function downloadTrack(track: Track): void {
  if (track.unavailableReason !== null) return
  enqueueSoundCloudTrack(track)
  toast('sc_queued', false, { title: track.title })
}

function retryJob(job: SoundCloudDownloadJob): void {
  if (job.writeUncertain) {
    if (!confirm(t('sc_retry_overwrite_confirm'))) return
    retrySoundCloudJob(job.id, { confirmOverwrite: true })
    return
  }
  retrySoundCloudJob(job.id)
}
</script>

<template>
  <CollectionHeading :title="t('soundcloud')">
    <form class="ui-toolbar" data-testid="sc-search-form" @submit.prevent="submitSearch">
      <UiTextField v-model="query" variant="search" class="min-w-0 flex-1" :label="t('sc_search_hint')" />
      <UiPillButton type="submit" :disabled="searching || !query.trim()" class="shrink-0 phone:px-16">
        <UiIcon v-if="searching" name="refresh" class="animate-spin" />{{ t('search') }}
      </UiPillButton>
      <UiPillButton
        v-if="searching"
        variant="secondary"
        class="shrink-0"
        data-testid="sc-cancel-search"
        @click="cancelSearch"
      >
        {{ t('cancel') }}
      </UiPillButton>
    </form>
  </CollectionHeading>
  <div class="grid min-w-0 gap-22">
    <details
      v-if="soundcloudJobs.jobs.length"
      data-testid="sc-queue"
      class="group/queue min-w-0 rounded-18 bg-soft px-16"
    >
      <summary
        class="flex cursor-pointer list-none items-center gap-10 py-13 text-footnote font-semibold [&::-webkit-details-marker]:hidden"
      >
        <UiIcon name="download" class="size-17" />{{ t('pc_downloads') }}
        <span class="font-normal text-muted tabular-nums"
          >{{ activeSoundCloudCount }} / {{ soundcloudJobs.jobs.length }}</span
        >
        <span v-if="failedSoundCloudCount" class="text-accent">{{ t('pc_failed') }} · {{ failedSoundCloudCount }}</span>
        <UiIcon name="chevron" class="ml-auto size-16 group-open/queue:rotate-180" />
      </summary>
      <div v-for="job in soundcloudJobs.jobs" :key="job.id" :data-job-id="job.id" class="ui-line ui-media-row flex">
        <div class="min-w-0 flex-1">
          <p class="truncate text-footnote font-medium">{{ jobTitle(job) }}</p>
          <p class="text-caption wrap-anywhere text-muted" :class="{ 'text-accent': job.status === 'error' }">
            {{ jobStatusText(job) }}
          </p>
          <UiProgress
            v-if="jobProgress(job) !== null"
            class="mt-5"
            variant="thin"
            :label="jobTitle(job)"
            :value="jobProgress(job) ?? 0"
            :max="100"
          />
        </div>
        <a
          v-if="job.permalink"
          :class="action"
          :href="job.permalink"
          target="_blank"
          rel="noopener noreferrer"
          :aria-label="t('sc_open') + ' · ' + jobTitle(job)"
          :title="t('sc_open')"
          ><UiIcon name="soundcloud"
        /></a>
        <button
          v-if="!finished(job)"
          :class="action"
          :aria-label="t('cancel') + ' · ' + jobTitle(job)"
          :title="t('cancel')"
          @click="cancelSoundCloudJob(job.id)"
        >
          <UiIcon name="close" />
        </button>
        <button
          v-else-if="job.status === 'error'"
          :class="action"
          :aria-label="t('sc_retry_job') + ' · ' + jobTitle(job)"
          :title="t('sc_retry_job')"
          @click="retryJob(job)"
        >
          <UiIcon name="refresh" />
        </button>
        <button
          v-if="finished(job)"
          :class="action"
          :aria-label="t('sc_remove_job') + ' · ' + jobTitle(job)"
          :title="t('sc_remove_job')"
          @click="removeSoundCloudJob(job.id)"
        >
          <UiIcon name="trash" />
        </button>
      </div>
      <div
        v-if="soundcloudJobs.jobs.some(finished)"
        class="flex flex-wrap gap-14 border-t border-line py-12 text-footnote"
      >
        <button v-if="failedSoundCloudCount" class="font-medium hover:underline" @click="retryFailedSoundCloudJobs">
          {{ t('sc_retry_failed') }}
        </button>
        <button class="text-secondary hover:underline" @click="clearFinishedSoundCloudJobs">
          {{ t('sc_clear_finished') }}
        </button>
      </div>
    </details>
    <div v-if="searchError" role="alert" data-testid="sc-error" class="rounded-14 bg-soft p-16 text-footnote">
      <p class="font-semibold">{{ t('sc_error') }}</p>
      <p class="mt-4 wrap-anywhere text-muted">{{ failureText(searchError) }}</p>
      <UiPillButton variant="secondary" icon="refresh" class="mt-12" :disabled="searching" @click="retrySearch">
        {{ t('sc_retry_search') }}
      </UiPillButton>
    </div>
    <div v-if="searching" role="status" :aria-label="t('pc_loading')">
      <div v-for="i in 5" :key="i" class="flex items-center gap-12 py-9">
        <UiSkeleton class="h-46 w-46 rounded-8 phone:h-40 phone:w-40" />
        <div class="flex-1 space-y-8"><UiSkeleton class="h-12 w-2/3" /><UiSkeleton class="h-9 w-1/4" /></div>
      </div>
    </div>
    <section v-else-if="results.length" class="min-w-0">
      <div class="mb-12 flex flex-wrap items-center justify-between gap-10">
        <h2 class="text-title2 font-semibold">
          {{ t('pc_results') }} <span class="ml-6 text-footnote font-normal text-muted">{{ results.length }}</span>
        </h2>
      </div>
      <ul data-testid="sc-results">
        <li
          v-for="row in rows"
          :key="row.track.id"
          :data-track-id="row.track.id"
          class="group ui-line ui-media-row flex"
        >
          <SoundCloudCover :id="row.track.id" :has-cover="row.track.hasCover" />
          <div class="min-w-0 flex-1">
            <p class="truncate font-medium" :title="row.track.title">{{ row.track.title }}</p>
            <p class="truncate text-footnote text-muted">
              {{ row.track.artist
              }}<span v-if="row.duration" class="hidden tabular-nums phone:inline"> · {{ row.duration }}</span>
            </p>
            <p v-if="row.unavailable !== null" class="text-caption wrap-anywhere text-accent">{{ row.unavailable }}</p>
            <p
              v-if="row.job && row.status"
              class="text-caption wrap-anywhere text-muted"
              :class="{ 'text-accent': row.job.status === 'error' }"
            >
              {{ row.status }}
            </p>
            <UiProgress
              v-if="row.job && row.progress !== null"
              class="mt-5"
              variant="thin"
              :label="row.track.title"
              :value="row.progress"
              :max="100"
            />
          </div>
          <span v-if="row.duration" class="text-footnote text-muted tabular-nums phone:hidden">{{ row.duration }}</span>
          <div class="flex shrink-0 items-center">
            <a
              :class="action"
              :href="row.track.permalink"
              target="_blank"
              rel="noopener noreferrer"
              :aria-label="t('sc_open') + ' · ' + row.track.title"
              :title="t('sc_open')"
              ><UiIcon name="soundcloud"
            /></a>
            <button
              v-if="row.job && isActive(row.job)"
              :class="action"
              :aria-label="t('cancel') + ' · ' + row.track.title"
              :title="t('cancel')"
              @click="cancelSoundCloudJob(row.job.id)"
            >
              <UiIcon name="close" />
            </button>
            <button
              v-else-if="row.job && row.job.status === 'error'"
              :class="action"
              :aria-label="t('sc_retry_job') + ' · ' + row.track.title"
              :title="t('sc_retry_job')"
              @click="retryJob(row.job)"
            >
              <UiIcon name="refresh" />
            </button>
            <button
              v-else
              :class="action"
              :disabled="row.unavailable !== null"
              :aria-label="t('pc_download') + ' · ' + row.track.title"
              :title="row.unavailable ?? t('pc_download')"
              @click="downloadTrack(row.track)"
            >
              <UiIcon name="download" />
            </button>
          </div>
        </li>
      </ul>
      <div v-if="nextOffset !== null" class="mt-16 flex justify-center">
        <UiPillButton variant="secondary" :disabled="loadingMore" data-testid="sc-load-more" @click="loadMore">
          <UiIcon v-if="loadingMore" name="refresh" class="animate-spin" />{{ t('sc_load_more') }}
        </UiPillButton>
      </div>
    </section>
    <EmptyState v-else-if="searchCancelled" icon="search" :title="t('sc_search_cancelled')">
      <UiPillButton variant="secondary" icon="refresh" @click="retrySearch">{{ t('sc_retry_search') }}</UiPillButton>
    </EmptyState>
    <EmptyState
      v-else-if="!searchError && submitted"
      icon="search"
      :title="t('search_nothing', { query: submitted })"
    />
    <EmptyState
      v-else-if="!searchError && !soundcloudJobs.jobs.length"
      icon="music"
      :title="t('sc_start')"
      :text="t('sc_hint')"
    />
  </div>
</template>
