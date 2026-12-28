<script setup lang="ts">
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { t, locale } from '../i18n'
import {
  getCachedPodcastFeed,
  PodcastFeedError,
  searchPodcasts,
  normKey,
  type PodcastEpisodeItem,
  type PodcastFeed,
  type PodcastSearchResult,
} from '../cardmode/podcasts'
import { formatDuration, type LibraryTrack } from '../domain/track'
import {
  browserPlayback,
  browserTrack,
  playInBrowser,
  toggleBrowser,
  seekInBrowser,
  setPodcastRate,
  setPodcastTimer,
  sleepUntil,
} from '../stores/browser'
import { podcastRate, rates, progress, markPlayed } from '../stores/podcastProgress'
import {
  jobsUnavailable,
  activePodcastCount,
  refreshJobs,
  downloadEpisode,
  destination,
  downloading,
  autoFeeds,
  enableAuto,
  disableAuto,
  loadPodcast,
  markShowOpened,
  rememberSubscription,
  subscriptionFor,
  subscriptionFeeds,
  nextPodcastCheck,
} from '../stores/podcastDownloads'
import { coverFor } from '../stores/enrichment'
import {
  hostState,
  isLiked,
  isPodcastSubscribed,
  subscribePodcast,
  toggleLike,
  unsubscribePodcast,
} from '../stores/hostState'
import { podcastTracks, allTracks } from '../stores/library'
import { connection } from '../stores/connection'
import { openTrackMenu } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'
import UiSkeleton from '../ui/UiSkeleton.vue'
import UiChips from '../ui/UiChips.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import UiTextField from '../ui/UiTextField.vue'
import LibraryGrid from '../components/collection/LibraryGrid.vue'
import PodcastCover from './PodcastCover.vue'
import CollectionHeading from './CollectionHeading.vue'
import MediaImportButton from './MediaImportButton.vue'

const HOMOGLYPHS: Record<string, string> = {
  a: 'а',
  b: 'в',
  c: 'с',
  e: 'е',
  h: 'н',
  k: 'к',
  m: 'м',
  o: 'о',
  p: 'р',
  t: 'т',
  x: 'х',
  y: 'у',
}

function normalizeShowKey(name: string): string {
  // Strip trailing parenthetical alias like "Завтракаст (Zavtracast)" so it merges with "Завтракаст".
  const stripped = name.replace(/\s*\([^()]*\)\s*$/, '').trim() || name
  const base = stripped.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
  return Array.from(base, (ch) => HOMOGLYPHS[ch] ?? ch).join('')
}

function showNameFor(track: LibraryTrack): string {
  const album = (track.album ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (album) return album
  const artist = (track.artist ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (artist) return artist
  const albumArtist = (track.albumArtist ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (albumArtist) return albumArtist
  const path = track.path ?? ''
  if (path) {
    const lower = path.toLowerCase()
    for (const folder of hostState.settings.podcastFolders) {
      const base = folder.replace(/\/+$/, '').toLowerCase()
      if (lower.startsWith(`${base}/`)) {
        const rel = path.slice(base.length + 1)
        const slash = rel.indexOf('/')
        if (slash > 0) return rel.slice(0, slash).normalize('NFC').replace(/\s+/g, ' ').trim()
      }
    }
  }
  return 'Unknown album'
}

type Show = PodcastSearchResult & { tracks: LibraryTrack[] }
interface Episode {
  id: string
  track?: LibraryTrack
  item?: PodcastEpisodeItem
  show: Show
  date: number
}
const route = useRoute(),
  router = useRouter()
const query = ref(''),
  searched = ref(''),
  searching = ref(false),
  searchError = ref(false),
  adding = ref(false)
const results = ref<PodcastSearchResult[]>([])
const feed = ref<PodcastFeed | null>(null),
  loading = ref(false),
  failed = ref<'pc_error' | 'pc_large' | 'pc_timeout' | 'pc_proxy' | null>(null)
const filter = ref('all'),
  limit = ref(10)
const filters = computed(() => [
  { value: 'all', text: t('pc_all') },
  { value: 'new', text: t('pc_unplayed') },
  { value: 'saved', text: t('pc_downloaded') },
])
onMounted(refreshJobs)
const shows = computed(() => {
  const map = new Map<string, Show>()
  for (const sub of hostState.podcastSubscriptions) map.set(sub.feedUrl, { ...sub, tracks: [] })
  const names = new Map([...map.values()].map((s) => [normalizeShowKey(s.title), s]))
  for (const tr of [...podcastTracks.value].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))) {
    const title = showNameFor(tr),
      key = normalizeShowKey(title)
    let show = names.get(key)
    if (!show) {
      show = { title, author: tr.artist === title ? '' : tr.artist || '', imageUrl: '', feedUrl: '', tracks: [] }
      map.set(key, show)
      names.set(key, show)
    }
    show.tracks.push(tr)
  }
  return [...map.values()]
})
const cards = computed<Show[]>(() => {
  if (!searched.value) return shows.value
  const localResults = shows.value.filter((s) =>
    s.title.toLocaleLowerCase().includes(searched.value.toLocaleLowerCase()),
  )
  const urls = new Set(localResults.map((s) => s.feedUrl))
  return [...localResults, ...results.value.filter((s) => !urls.has(s.feedUrl)).map((s) => ({ ...s, tracks: [] }))]
})
const selected = computed(() => (route.name === 'podcasts' ? String(route.query.show || '') : ''))
const keyOf = (s: PodcastSearchResult) => s.feedUrl || normalizeShowKey(s.title)
const source = computed<Show | undefined>(() =>
  [...shows.value, ...results.value.map((s) => ({ ...s, tracks: [] as LibraryTrack[] }))].find(
    (s) => keyOf(s) === selected.value,
  ),
)
const current = computed<Show | undefined>(() => {
  const s = source.value,
    f = feed.value
  if (!f) return s
  return {
    ...f,
    description: f.description || s?.description,
    tracks: s?.tracks.length
      ? s.tracks
      : shows.value.find((x) => normalizeShowKey(x.title) === normalizeShowKey(f.title))?.tracks || [],
  }
})
const refreshAt = ref(0)
let refreshTimeout: ReturnType<typeof setTimeout> | undefined
watch(
  () => [selected.value, subscriptionFor(selected.value)?.lastCheckedAt] as const,
  () => {
    clearTimeout(refreshTimeout)
    const next = nextPodcastCheck(selected.value)
    refreshAt.value = next > Date.now() ? next : 0
    if (refreshAt.value)
      refreshTimeout = setTimeout(() => {
        refreshAt.value = 0
      }, next - Date.now())
  },
  { immediate: true },
)
onBeforeUnmount(() => clearTimeout(refreshTimeout))
watch(
  () => subscriptionFeeds.get(selected.value),
  (data) => {
    if (data && !loading.value) {
      feed.value = data
      failed.value = null
      if (subscriptionFor(data.feedUrl)?.hasNewEpisodes) void markShowOpened(data.feedUrl)
    }
  },
)
let request = 0
async function loadFeed(force = false) {
  const id = ++request,
    url = source.value?.feedUrl
  failed.value = null
  loading.value = !!url
  if (!url) return
  try {
    const data = await loadPodcast(url, force)
    if (id !== request) return
    feed.value = data
    if (!force || subscriptionFor(url)?.hasNewEpisodes) void markShowOpened(url)
  } catch (error) {
    if (id !== request) return
    if (!force) void markShowOpened(url)
    const code = error instanceof PodcastFeedError ? error.status : 0
    failed.value =
      code === 413 ? 'pc_large' : code === 504 ? 'pc_timeout' : code === 502 || code === 501 ? 'pc_proxy' : 'pc_error'
  } finally {
    if (id === request) loading.value = false
  }
}
watch(
  () => [selected.value, source.value?.feedUrl] as const,
  ([key, url], prev) => {
    if (prev && prev[0] === key && prev[1] === url) return
    if (prev?.[0] === key && !url && feed.value?.feedUrl === key) return
    feed.value = url ? getCachedPodcastFeed(url, true) : null
    filter.value = 'all'
    limit.value = 10
    adding.value = false
    void loadFeed()
  },
  { immediate: true },
)
function open(s: PodcastSearchResult) {
  void router.push({ path: '/podcasts', query: { show: keyOf(s) } })
}
function back() {
  void router.push('/podcasts')
}
let searchId = 0
function clearSearch() {
  searchId++
  searching.value = false
  query.value = searched.value = ''
  results.value = []
  searchError.value = false
}
function findShow(title: string) {
  query.value = title
  back()
  void search()
}
async function search() {
  const term = query.value.trim()
  if (!term) {
    clearSearch()
    return
  }
  const id = ++searchId
  searching.value = true
  searchError.value = false
  searched.value = term
  results.value = []
  try {
    const list = await searchPodcasts(term)
    if (id !== searchId) return
    results.value = list
    if (list[0] && list[0].feedUrl === term) {
      searched.value = ''
      open(list[0])
    }
  } catch {
    if (id === searchId) searchError.value = true
  } finally {
    if (id === searchId) searching.value = false
  }
}
function toggleSubscription(s: Show) {
  const { feedUrl, title, author, imageUrl } = s
  if (isPodcastSubscribed(feedUrl)) {
    disableAuto(feedUrl)
    void unsubscribePodcast(feedUrl)
    back()
  } else if (feed.value)
    void subscribePodcast({ feedUrl, title, author, imageUrl, ...rememberSubscription(feed.value) })
}
function toggleAuto(url: string) {
  if (autoFeeds.has(url)) disableAuto(url)
  else if (feed.value?.feedUrl === url) enableAuto(feed.value)
}
const localEpisodes = computed(() =>
  shows.value.flatMap((show) => show.tracks.map((track) => local(show, track))).sort((a, b) => b.date - a.date),
)
function local(show: Show, track: LibraryTrack): Episode {
  const stamp = track.addedAt || 0
  return { id: track.path || track.title, show, track, date: stamp < 1e12 ? stamp * 1000 : stamp }
}
const episodes = computed<Episode[]>(() => {
  const show = current.value
  if (!show) return localEpisodes.value
  const matched = new Set<string>(),
    rows: Episode[] = []
  const paths = new Map(allTracks.value.map((tr) => [tr.path, tr]))
  const titles = new Map(show.tracks.map((tr) => [normKey(tr.title), tr]))
  for (const item of feed.value?.episodes || []) {
    const dest = destination(show.title, item)
    const track = paths.get(dest) || titles.get(normKey(item.title))
    if (matched.has(track?.path || dest)) continue
    matched.add(track?.path || dest)
    rows.push({ show, item, track, id: track?.path || dest, date: Date.parse(item.pubDate) || 0 })
  }
  return [...rows, ...show.tracks.filter((tr) => !matched.has(tr.path || tr.title)).map((tr) => local(show, tr))].sort(
    (a, b) => b.date - a.date,
  )
})
const filtered = computed(() => {
  // Keep the downloaded list in card order even when RSS adds publication dates.
  if (filter.value === 'saved') {
    return episodes.value.filter((ep) => ep.track).sort((a, b) => (b.track?.addedAt ?? 0) - (a.track?.addedAt ?? 0))
  }
  return filter.value === 'new' ? episodes.value.filter((ep) => !progress.get(ep.id)?.played) : episodes.value
})
const playing = (ep: Episode) => browserTrack.value?.path === ep.id && browserPlayback.playing
const resume = computed(() => {
  const active = episodes.value.find((ep) => ep.track && ep.id === browserTrack.value?.path)
  if (active && (browserPlayback.playing || progress.get(active.id)?.position) && !progress.get(active.id)?.played)
    return active
  return episodes.value
    .filter((ep) => ep.track && progress.get(ep.id)?.position)
    .sort((a, b) => (progress.get(b.id)?.updated || 0) - (progress.get(a.id)?.updated || 0))[0]
})
const first = computed(
  () =>
    resume.value ||
    episodes.value.find((e) => e.track && !progress.get(e.id)?.played) ||
    episodes.value.find((e) => e.track),
)
function play(ep: Episode) {
  if (!ep.track) return
  if (browserTrack.value?.path === ep.id) {
    toggleBrowser()
    return
  }
  const queue = filtered.value.flatMap((e) => (e.track ? [e.track] : []))
  const index = queue.findIndex((tr) => tr.path === ep.id)
  if (index < 0) playInBrowser([ep.track])
  else playInBrowser(queue, index)
}
function togglePlayed(ep: Episode) {
  const played = !progress.get(ep.id)?.played
  if (played && browserTrack.value?.path === ep.id) {
    if (browserPlayback.playing) toggleBrowser()
    seekInBrowser(0)
  }
  markPlayed(ep.id, played)
}
function skip(ms: number) {
  seekInBrowser(Math.max(0, Math.min(browserPlayback.lengthMs || Infinity, browserPlayback.position + ms)))
}
function duration(ep: Episode) {
  const d = ep.item?.durationText
  return ep.track?.durationMs
    ? formatDuration(ep.track.durationMs)
    : d && /^\d+$/.test(d)
      ? formatDuration(Number(d) * 1000)
      : d || ''
}
function metadata(ep: Episode) {
  return [
    !current.value ? ep.show.title : '',
    ep.date
      ? new Date(ep.date).toLocaleDateString(locale.value, { day: 'numeric', month: 'short', year: 'numeric' })
      : '',
    duration(ep),
  ]
    .filter(Boolean)
    .join(' · ')
}
function ratio(ep: Episode) {
  const p = progress.get(ep.id)
  return p?.duration ? Math.min(1, p.position / p.duration) : 0
}
function showCover(s: Show) {
  for (const tr of s.tracks) {
    const blob = coverFor(tr)
    if (blob) return blob
  }
  return null
}
</script>
<template>
  <CollectionHeading :title="t('podcasts')" />
  <div class="grid min-w-0 gap-24">
    <template v-if="!selected">
      <form class="ui-toolbar" @submit.prevent="search">
        <UiTextField
          v-model="query"
          class="min-w-0 flex-1 phone:basis-full"
          variant="search"
          :label="t('pc_query')"
          @update:model-value="
            (v) => {
              if (!v) clearSearch()
            }
          "
        />
        <UiPillButton type="submit" :disabled="searching">{{ t('search') }}</UiPillButton>
        <UiPillButton variant="secondary" icon="upload" :aria-expanded="adding" @click="adding = !adding">{{
          t('pc_add')
        }}</UiPillButton>
        <RouterLink
          class="ui-action"
          to="/podcast-downloads"
          :aria-label="t('pc_downloads')"
          ><UiIcon name="download" class="size-18" /><span class="phone:hidden">{{ t('pc_downloads') }}</span
          >{{ activePodcastCount || '' }}</RouterLink
        >
      </form>
      <MediaImportButton
        v-if="adding"
        :target-folder="hostState.settings.podcastImportFolder"
        accept="audio/*,.m4b,.opus,.flac"
        :label="t('pc_files')"
        @done="adding = false"
      />
    </template>
    <template v-else>
      <button
        class="inline-flex items-center gap-8 justify-self-start text-footnote text-secondary hover:text-ink"
        @click="back"
      >
        <UiIcon name="back" class="size-16" />{{ t(searched ? 'pc_results' : 'pc_shows') }}
      </button>
      <section v-if="current" class="flex min-w-0 items-center gap-24 phone:flex-col phone:gap-14 phone:text-center">
        <PodcastCover
          class="w-170 phone:w-120"
          :title="source?.title || current.title || t('podcasts')"
          :url="current.imageUrl"
          :cover="showCover(current)"
        />
        <div class="w-full min-w-0 space-y-10 wrap-anywhere">
          <h2 class="text-title1 font-bold tracking-title">{{ source?.title || current.title || t('podcasts') }}</h2>
          <div v-if="current.feedUrl" class="h-[4lh] max-w-720 overflow-y-auto text-footnote text-muted phone:mx-auto">
            <p v-if="current.author" class="truncate font-medium text-secondary">{{ current.author }}</p>
            <p v-if="current.description">{{ current.description }}</p>
            <div v-else-if="loading" class="space-y-6 pt-4">
              <UiSkeleton class="h-10 w-full" />
              <UiSkeleton class="h-10 w-4/5" />
            </div>
          </div>
          <p v-else-if="current.author" class="text-secondary">{{ current.author }}</p>
          <div class="flex flex-wrap items-center gap-8 phone:justify-center">
            <UiPillButton v-if="first" :icon="playing(first) ? 'pause' : 'play'" @click="play(first)">{{
              t(playing(first) ? 'pause' : resume ? 'pc_continue' : 'play_label')
            }}</UiPillButton>
            <template v-if="current.feedUrl">
              <UiPillButton
                :variant="first || isPodcastSubscribed(current.feedUrl) ? 'secondary' : 'primary'"
                :disabled="!feed && !isPodcastSubscribed(current.feedUrl)"
                @click="toggleSubscription(current)"
                >{{ t(isPodcastSubscribed(current.feedUrl) ? 'pc_unsubscribe' : 'pc_subscribe') }}</UiPillButton
              >
              <button
                class="tool disabled:opacity-60"
                :disabled="loading || !!refreshAt"
                :aria-label="t('refresh')"
                :title="
                  refreshAt
                    ? t('pc_next_check', {
                        time: new Date(refreshAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
                      })
                    : t('refresh')
                "
                @click="loadFeed(true)"
              >
                <UiIcon name="refresh" :class="{ 'animate-spin': loading }" />
              </button>
            </template>
            <UiPillButton v-else variant="secondary" icon="search" @click="findShow(current.title)">{{
              t('pc_find')
            }}</UiPillButton>
          </div>
          <template v-if="isPodcastSubscribed(current.feedUrl)">
            <button
              class="inline-flex items-center gap-8 text-footnote text-secondary"
              role="switch"
              :aria-checked="autoFeeds.has(current.feedUrl)"
              :disabled="!feed && !autoFeeds.has(current.feedUrl)"
              @click="toggleAuto(current.feedUrl)"
            >
              <span
                class="flex h-18 w-32 items-center rounded-full p-3"
                :class="autoFeeds.has(current.feedUrl) ? 'justify-end bg-strong' : 'bg-muted'"
                ><span class="size-12 rounded-full bg-surface" /></span
              >{{ t('pc_auto') }}
            </button>
            <p v-if="autoFeeds.has(current.feedUrl)" class="text-caption text-muted">{{ t('pc_auto_hint') }}</p>
          </template>
        </div>
      </section>
      <p v-if="!current" role="status" class="text-muted">
        {{ t(!hostState.loaded ? 'pc_loading' : 'pc_error') }}
      </p>
    </template>
    <section
      v-if="resume?.track && (selected || !searched)"
      class="flex min-w-0 flex-wrap items-center gap-14 rounded-20 bg-soft p-16"
    >
      <PodcastCover
        :title="resume.show.title"
        :url="resume.show.imageUrl"
        :cover="coverFor(resume.track)"
        class="w-72 phone:w-56"
      />
      <div class="min-w-0 flex-1">
        <p class="text-caption text-muted">
          {{ t('pc_resume') }} · {{ formatDuration(progress.get(resume.id)?.position || 0) }}
        </p>
        <button class="block w-full truncate text-left font-semibold" @click="play(resume)">
          {{ resume.track.title }}
        </button>
        <button
          v-if="!selected"
          class="block w-full truncate text-left text-footnote text-secondary"
          @click="open(resume.show)"
        >
          {{ resume.show.title }}
        </button>
        <div class="mt-8 h-4 overflow-hidden rounded-full bg-muted/20">
          <div class="h-full bg-accent" :style="{ width: ratio(resume) * 100 + '%' }" />
        </div>
      </div>
      <button
        class="grid size-44 place-items-center rounded-full bg-strong text-strong-ink"
        :aria-label="t(playing(resume) ? 'pause' : 'play_label')"
        @click="play(resume)"
      >
        <UiIcon :name="playing(resume) ? 'pause' : 'play'" filled class="size-18" />
      </button>
      <div v-if="browserTrack?.path === resume.id" class="flex flex-wrap items-center gap-8 text-footnote phone:w-full">
        <button class="tool" :title="t('pc_back')" :aria-label="t('pc_back')" @click="skip(-15000)">−15</button>
        <button class="tool" :title="t('pc_forward')" :aria-label="t('pc_forward')" @click="skip(30000)">+30</button>
        <select
          class="rounded-full bg-raised p-8"
          :aria-label="t('pc_speed')"
          :value="podcastRate"
          @change="setPodcastRate(Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-for="r in rates" :key="r" :value="r">{{ r }}×</option>
        </select>
        <select
          :key="sleepUntil"
          class="rounded-full bg-raised p-8"
          :aria-label="t('pc_sleep')"
          @change="setPodcastTimer(Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-if="sleepUntil" selected disabled>
            {{ new Date(sleepUntil).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) }}
          </option>
          <option value="0">{{ t('pc_sleep') }}</option>
          <option v-for="n in [5, 15, 30, 45, 60]" :key="n" :value="n">{{ n }} {{ t('pc_min') }}</option>
        </select>
      </div>
    </section>
    <section v-if="!selected" class="min-w-0">
      <div class="mb-14 flex items-center justify-between">
        <h2 class="text-title2 font-semibold">{{ t(searched ? 'pc_results' : 'pc_shows') }}</h2>
        <button v-if="searched" class="text-footnote text-secondary hover:text-ink" @click="clearSearch">
          {{ t('close') }}
        </button>
      </div>
      <p v-if="!cards.length" role="status" class="ui-empty">
        {{
          searching
            ? t('pc_loading')
            : searchError
              ? t('pc_error')
              : searched
                ? t('search_nothing', { query: searched })
                : t(
                    connection.gateway === false || jobsUnavailable
                      ? 'pc_offline'
                      : !hostState.loaded
                        ? 'pc_loading'
                        : 'pc_empty',
                  )
        }}
      </p>
      <LibraryGrid v-else>
        <button v-for="s in cards" :key="keyOf(s)" class="group min-w-0 self-start text-left" @click="open(s)">
          <PodcastCover :title="s.title" :url="s.imageUrl" :cover="showCover(s)" class="mb-10 w-full" />
          <span class="flex items-center gap-6"
            ><span
              v-if="subscriptionFor(s.feedUrl)?.hasNewEpisodes"
              class="size-7 shrink-0 rounded-full bg-accent"
              role="img"
              :aria-label="t('pc_new')"
              :title="t('pc_new')"
            /><span class="truncate font-semibold group-hover:underline" :title="s.title">{{ s.title }}</span></span
          >
          <span class="block truncate text-footnote text-muted">{{
            [
              isPodcastSubscribed(s.feedUrl) ? t('pc_subscribed') : '',
              s.tracks.length ? t('pc_episodes') + ' · ' + s.tracks.length : s.author,
            ]
              .filter(Boolean)
              .join(' · ')
          }}</span>
        </button>
      </LibraryGrid>
    </section>
    <section v-if="current || (!selected && !searched && episodes.length)" class="min-w-0">
      <div class="mb-12 flex flex-wrap items-center justify-between gap-10">
        <h2 class="text-title2 font-semibold">{{ t(current ? 'pc_episodes' : 'pc_latest') }}</h2>
        <UiChips v-if="current" v-model="filter" :options="filters" :label="t('pc_episodes')" />
      </div>
      <p v-if="failed" role="status" class="text-muted">{{ t(failed) }}</p>
      <p v-else-if="refreshAt && !feed && !loading" class="text-muted">
        {{
          t('pc_next_check', {
            time: new Date(refreshAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
          })
        }}
      </p>
      <p v-else-if="!filtered.length && !loading" class="text-muted">{{ t('pc_nothing') }}</p>
      <div v-if="loading && !feed && filter !== 'saved'" role="status" :aria-label="t('pc_loading')">
        <div v-for="i in 4" :key="i" class="ui-line ui-media-row flex">
          <UiSkeleton class="size-38 rounded-full" />
          <div class="flex-1 space-y-8"><UiSkeleton class="h-12 w-2/3" /><UiSkeleton class="h-9 w-1/3" /></div>
        </div>
      </div>
      <template v-else>
        <div
          v-for="ep in filtered.slice(0, limit)"
          :key="ep.id"
          class="ui-line ui-media-row flex phone:gap-4"
        >
          <button
            v-if="ep.track"
            class="relative grid size-44 shrink-0 place-items-center overflow-hidden rounded-12 bg-soft"
            :aria-label="t(playing(ep) ? 'pause' : 'play_label') + ' ' + ep.track.title"
            @click="play(ep)"
          >
            <PodcastCover
              v-if="!current"
              class="absolute inset-0 size-full"
              :cover="coverFor(ep.track)"
              :title="ep.show.title"
              :url="ep.show.imageUrl"
            />
            <span
              class="absolute inset-0 grid place-items-center"
              :class="!current ? 'bg-black/40 text-white' : 'text-ink'"
              ><UiIcon :name="playing(ep) ? 'pause' : 'play'" filled class="size-16"
            /></span>
          </button>
          <button
            v-else-if="ep.item && feed"
            class="tool"
            :disabled="downloading(ep.id)"
            :aria-label="t('pc_download') + ' ' + ep.item.title"
            :title="t('pc_download')"
            @click="downloadEpisode(feed, ep.item)"
          >
            <UiIcon
              :name="downloading(ep.id) ? 'refresh' : 'download'"
              :class="{ 'animate-spin': downloading(ep.id) }"
            />
          </button>
          <div class="min-w-0 flex-1">
            <button
              v-if="ep.track"
              class="line-clamp-2 text-left font-medium wrap-anywhere hover:underline"
              :class="{ 'text-accent': playing(ep) }"
              @click="play(ep)"
            >
              {{ ep.track.title }}
            </button>
            <p v-else class="line-clamp-2 font-medium wrap-anywhere">{{ ep.item?.title }}</p>
            <p class="truncate text-caption text-muted">
              {{ metadata(ep) }} <template v-if="downloading(ep.id)"> · {{ t('pc_downloading') }}</template>
            </p>
            <div v-if="ratio(ep)" class="mt-5 h-3 max-w-160 overflow-hidden rounded-full bg-soft">
              <div class="h-full bg-accent" :style="{ width: ratio(ep) * 100 + '%' }" />
            </div>
          </div>
          <button
            class="tool"
            :aria-pressed="!!progress.get(ep.id)?.played"
            :aria-label="t(progress.get(ep.id)?.played ? 'pc_unmark' : 'pc_played')"
            :title="t(progress.get(ep.id)?.played ? 'pc_unmark' : 'pc_played')"
            @click="togglePlayed(ep)"
          >
            <UiIcon v-if="progress.get(ep.id)?.played" name="check" class="rounded-full bg-strong text-strong-ink" />
            <span v-else class="size-18 rounded-full border border-muted/50" />
          </button>
          <template v-if="ep.track">
            <button
              class="tool"
              :aria-label="t(isLiked(ep.id) ? 'remove_from_favorites' : 'add_to_favorites')"
              @click="toggleLike(ep.id)"
            >
              <UiIcon name="heart" :filled="isLiked(ep.id)" :class="{ 'text-accent': isLiked(ep.id) }" />
            </button>
            <button
              class="tool"
              :aria-label="t('track_actions')"
              @click="openTrackMenu(ep.track, null, $event.currentTarget as HTMLElement)"
            >
              <UiIcon name="more" />
            </button>
          </template>
        </div>
        <UiPillButton v-if="filtered.length > limit" variant="secondary" class="mt-14" @click="limit += 30">{{
          t('pc_show_more')
        }}</UiPillButton>
      </template>
    </section>
  </div>
</template>
<style scoped>
.tool {
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  color: var(--color-secondary);
}
.tool:hover {
  background: var(--color-hover);
}
.tool svg {
  width: 18px;
  height: 18px;
}
</style>
