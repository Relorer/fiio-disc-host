<script setup lang="ts">
/**
 * Podcasts section:
 *  - Library: downloaded episodes grouped by show (album name), with covers
 *  - Subscriptions: shows subscribed in Host (auto-detects fiio-disc-podcasts on card)
 *  - Search: client-side iTunes Search + direct RSS URL (minimal load on FiiO)
 *  - Downloads: episodes downloaded directly by the player (libcurl -> .part -> rename)
 *
 * Duplicate detection checks ALL tracks across ALL folders on the TF card so
 * already-downloaded episodes are never downloaded twice.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import MediaImportButton from './MediaImportButton.vue'
import {
  buildEpisodeDest,
  detectPodcastsApp,
  fetchPodcastDownloads,
  fetchPodcastFeed,
  importPodcastsAppSubscriptions,
  isEpisodeDownloaded,
  queuePodcastDownload,
  searchPodcasts,
  type PodcastDownloadJob,
  type PodcastEpisodeItem,
  type PodcastFeed,
  type PodcastSearchResult,
  type PodcastsAppStatus,
} from '../cardmode/podcasts'
import { ensureScan } from '../cardmode/client'
import { formatDuration, type LibraryTrack } from '../domain/track'
import { playInBrowser } from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import {
  hostState,
  isLiked,
  isPodcastSubscribed,
  setTrackMetaOverride,
  subscribePodcast,
  toggleLike,
  unsubscribePodcast,
} from '../stores/hostState'
import { allTracks, podcastTracks } from '../stores/library'
import { openTrackMenu } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'

type Tab = 'library' | 'subscriptions' | 'search' | 'downloads'
const tab = ref<Tab>('library')
const selectedAlbum = ref<string | null>(null)
const appStatus = ref<PodcastsAppStatus | null>(null)

// Search & feed state
const query = ref('')
const searching = ref(false)
const searchError = ref('')
const results = ref<PodcastSearchResult[]>([])
const activeFeed = ref<PodcastFeed | null>(null)
const loadingFeed = ref(false)
const loadingFeedUrl = ref('')
const dlNote = ref('')
const downloads = ref<PodcastDownloadJob[]>([])
let dlTimer: ReturnType<typeof setInterval> | null = null

const HOMOGLYPHS: Record<string, string> = {
  a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у',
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

const grouped = computed(() => {
  const map = new Map<string, { album: string; episodes: LibraryTrack[] }>()
  for (const track of podcastTracks.value) {
    const album = showNameFor(track)
    const key = normalizeShowKey(album)
    const existing = map.get(key)
    if (existing) existing.episodes.push(track)
    else map.set(key, { album, episodes: [track] })
  }
  return [...map.values()].sort((a, b) => a.album.localeCompare(b.album))
})

const shownGroups = computed(() =>
  selectedAlbum.value ? grouped.value.filter((g) => g.album === selectedAlbum.value) : grouped.value,
)

function showCover(episodes: readonly LibraryTrack[]): Blob | null {
  for (const ep of episodes) {
    const cover = coverFor(ep)
    if (cover) return cover
  }
  return null
}

function playEpisode(episodes: LibraryTrack[], index: number): void {
  playInBrowser(episodes, index)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const activeDlCount = computed(
  () => downloads.value.filter((j) => j.state === 'queued' || j.state === 'downloading').length,
)

const seenDoneIds = new Set<number>()

async function refreshDownloads(): Promise<void> {
  const list = await fetchPodcastDownloads()
  let newlyDone = false
  for (const job of list) {
    if (job.state === 'done' && !seenDoneIds.has(job.id)) {
      seenDoneIds.add(job.id)
      newlyDone = true
    }
  }
  downloads.value = list
  if (newlyDone) {
    // Automatically refresh library scan so newly downloaded episodes appear right away.
    void ensureScan(true)
  }
}

async function runSearch(): Promise<void> {
  if (!query.value.trim()) return
  searching.value = true
  searchError.value = ''
  activeFeed.value = null
  try {
    results.value = await searchPodcasts(query.value)
    if (!results.value.length) searchError.value = 'Nothing found.'
  } catch {
    searchError.value = 'Search failed. Check internet access.'
  } finally {
    searching.value = false
  }
}

async function openFeed(feedUrl: string): Promise<void> {
  loadingFeed.value = true
  loadingFeedUrl.value = feedUrl
  searchError.value = ''
  dlNote.value = ''
  activeFeed.value = null
  try {
    // Stay on the current tab (Subscriptions stays in Subscriptions, Search stays in Search).
    activeFeed.value = await fetchPodcastFeed(feedUrl)
  } catch {
    searchError.value = 'Could not load RSS feed.'
  } finally {
    loadingFeed.value = false
    loadingFeedUrl.value = ''
  }
}

async function downloadEpisode(feed: PodcastFeed, ep: PodcastEpisodeItem): Promise<void> {
  if (isEpisodeDownloaded(allTracks.value, feed.title, ep.title)) {
    dlNote.value = `Already on card: ${ep.title}`
    return
  }
  const dest = buildEpisodeDest(hostState.settings.podcastImportFolder, feed.title, ep.title, ep.audioUrl)
  dlNote.value = `Starting download: ${ep.title}…`
  const res = await queuePodcastDownload({
    url: ep.audioUrl,
    dest,
    title: ep.title,
    coverUrl: ep.imageUrl || feed.imageUrl,
  })
  if (res.alreadyExists) {
    dlNote.value = `Already exists: ${dest}`
  } else if (res.ok) {
    dlNote.value = `Downloading on player: ${ep.title}`
    // Store clean show/episode metadata override so it groups immediately once indexed.
    void setTrackMetaOverride(dest, { title: ep.title, artist: feed.title, album: feed.title })
    void refreshDownloads()
  } else {
    dlNote.value = res.error || 'Download failed'
  }
}

async function syncFromPodcastsApp(): Promise<number> {
  const subs = await importPodcastsAppSubscriptions()
  let added = 0
  for (const s of subs) {
    if (!isPodcastSubscribed(s.feedUrl)) {
      await subscribePodcast(s)
      added++
    }
  }
  return added
}

function onVisibilityChange(): void {
  if (!document.hidden && (tab.value === 'downloads' || activeDlCount.value > 0)) {
    void refreshDownloads()
  }
}

onMounted(async () => {
  appStatus.value = await detectPodcastsApp()
  if (appStatus.value.installed && appStatus.value.hasLibrary) {
    await syncFromPodcastsApp()
  }
  await refreshDownloads()
  document.addEventListener('visibilitychange', onVisibilityChange)
  dlTimer = setInterval(() => {
    if (document.hidden) return
    if (tab.value === 'downloads' || activeDlCount.value > 0) void refreshDownloads()
  }, 2000)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (dlTimer) clearInterval(dlTimer)
})
</script>

<template>
  <ViewHeading eyebrow="AUDIO" title="Podcasts" :meta="`${podcastTracks.length} episodes · ${grouped.length} shows`">
    <div class="flex flex-wrap items-center gap-12 self-end">
      <MediaImportButton
        :target-folder="hostState.settings.podcastImportFolder"
        accept="audio/*"
        label="Import podcast"
      />
    </div>
  </ViewHeading>

  <!-- Subtle auto-detection note when fiio-disc-podcasts is installed -->
  <p v-if="appStatus?.installed" class="mt-0 mb-14 text-caption text-muted">
    Detected <strong>fiio-disc-podcasts</strong> on card · saving downloads to
    <code class="text-ink">{{ hostState.settings.podcastImportFolder }}</code>
  </p>

  <!-- Section tabs -->
  <div class="mb-18 flex flex-wrap gap-8">
    <button
      type="button"
      class="rounded-full border px-14 py-6 text-footnote"
      :class="tab === 'library' ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink hover:bg-soft'"
      @click="tab = 'library'"
    >
      Library ({{ podcastTracks.length }})
    </button>
    <button
      type="button"
      class="rounded-full border px-14 py-6 text-footnote"
      :class="
        tab === 'subscriptions' ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink hover:bg-soft'
      "
      @click="tab = 'subscriptions'"
    >
      Subscriptions ({{ hostState.podcastSubscriptions.length }})
    </button>
    <button
      type="button"
      class="rounded-full border px-14 py-6 text-footnote"
      :class="tab === 'search' ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink hover:bg-soft'"
      @click="tab = 'search'"
    >
      Search &amp; RSS
    </button>
    <button
      type="button"
      class="rounded-full border px-14 py-6 text-footnote"
      :class="
        tab === 'downloads' ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink hover:bg-soft'
      "
      @click="tab = 'downloads'; refreshDownloads()"
    >
      Downloads<template v-if="activeDlCount"> ({{ activeDlCount }})</template>
    </button>
  </div>

  <!-- TAB: LIBRARY -->
  <template v-if="tab === 'library'">
    <div v-if="!grouped.length" class="max-w-640 rounded-14 border border-line bg-raised p-24 text-body text-muted">
      No podcast episodes found. Use <strong>Search &amp; RSS</strong> to find and download shows, or add audio files to
      <code class="text-ink">{{ hostState.settings.podcastFolders.join(', ') }}</code>.
    </div>
    <template v-else>
      <div v-if="grouped.length > 1" class="mb-18 flex flex-wrap gap-8">
        <button
          type="button"
          class="rounded-full border px-14 py-6 text-footnote"
          :class="selectedAlbum === null ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink'"
          @click="selectedAlbum = null"
        >
          All ({{ grouped.length }})
        </button>
        <button
          v-for="group in grouped"
          :key="group.album"
          type="button"
          class="rounded-full border px-14 py-6 text-footnote"
          :class="
            selectedAlbum === group.album ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink'
          "
          @click="selectedAlbum = group.album"
        >
          {{ group.album }} ({{ group.episodes.length }})
        </button>
      </div>

      <div class="grid gap-24">
        <section v-for="group in shownGroups" :key="group.album">
          <div class="mb-12 flex items-center gap-14">
            <div class="size-64 shrink-0 overflow-hidden rounded-10 bg-soft shadow-sm">
              <Artwork :title="group.album" :cover="showCover(group.episodes)" />
            </div>
            <div class="min-w-0 flex-1">
              <h2 class="m-0 truncate text-title3 font-bold tracking-heading">{{ group.album }}</h2>
              <p class="m-0 mt-2 text-footnote text-muted">{{ group.episodes.length }} episodes</p>
            </div>
          </div>
          <div class="divide-y divide-line overflow-hidden rounded-12 border border-line bg-raised">
            <div
              v-for="(ep, idx) in group.episodes"
              :key="ep.path ?? `${group.album}-${idx}`"
              class="flex items-center gap-12 px-14 py-10 hover:bg-soft"
            >
              <div class="size-40 shrink-0 overflow-hidden rounded-6 bg-soft">
                <Artwork :title="ep.title || group.album" :cover="coverFor(ep)" />
              </div>
              <button
                type="button"
                class="grid size-34 shrink-0 place-items-center rounded-full bg-soft text-ink hover:bg-accent hover:text-white"
                :aria-label="`Play ${ep.title}`"
                @click="playEpisode(group.episodes, idx)"
              >
                <UiIcon name="play" filled class="size-14" />
              </button>
              <div class="min-w-0 flex-1">
                <p class="m-0 truncate text-body font-medium">{{ ep.title }}</p>
                <p v-if="ep.artist" class="m-0 truncate text-caption text-muted">{{ ep.artist }}</p>
              </div>
              <button
                v-if="ep.path"
                type="button"
                class="grid size-30 shrink-0 place-items-center rounded-full hover:bg-hover"
                :class="isLiked(ep.path) ? 'text-accent' : 'text-muted'"
                :aria-label="isLiked(ep.path) ? 'Unlike' : 'Like'"
                @click="toggleLike(ep.path)"
              >
                <UiIcon name="heart" :filled="isLiked(ep.path)" class="size-16" />
              </button>
              <button
                v-if="ep.path"
                type="button"
                class="grid size-30 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
                aria-label="Track actions"
                @click="(e) => openTrackMenu(ep, null, e.currentTarget as HTMLElement)"
              >
                <UiIcon name="more" class="size-16" />
              </button>
              <span class="w-44 shrink-0 text-right text-footnote text-muted tabular-nums">
                {{ formatDuration(ep.durationMs) ?? '--:--' }}
              </span>
            </div>
          </div>
        </section>
      </div>
    </template>
  </template>

  <!-- TAB: SUBSCRIPTIONS -->
  <template v-else-if="tab === 'subscriptions'">
    <p v-if="searchError" class="mb-14 text-footnote text-accent">{{ searchError }}</p>
    <p v-if="dlNote" role="status" class="mb-14 text-footnote text-muted">{{ dlNote }}</p>

    <div v-if="loadingFeed" class="mb-14 flex items-center gap-10 rounded-12 border border-line bg-raised p-16 text-body text-muted">
      <UiIcon name="refresh" class="size-16 animate-spin text-accent" />
      <span>Loading episodes…</span>
    </div>

    <section v-else-if="activeFeed" class="max-w-820">
      <button type="button" class="mb-12 text-footnote text-muted hover:text-ink" @click="activeFeed = null">
        ← Back to subscriptions
      </button>
      <div class="mb-16 flex flex-wrap items-center gap-16 rounded-14 border border-line bg-raised p-16">
        <img
          v-if="activeFeed.imageUrl"
          :src="activeFeed.imageUrl"
          alt=""
          class="size-72 shrink-0 rounded-10 bg-soft object-cover"
        />
        <div class="min-w-0 flex-1">
          <h2 class="m-0 truncate text-title3 font-bold">{{ activeFeed.title }}</h2>
          <p v-if="activeFeed.author" class="m-0 mt-2 truncate text-footnote text-muted">{{ activeFeed.author }}</p>
        </div>
        <button
          type="button"
          class="rounded-full border border-line bg-surface px-14 py-7 text-footnote text-accent hover:bg-hover"
          @click="unsubscribePodcast(activeFeed.feedUrl); activeFeed = null"
        >
          Unsubscribe
        </button>
      </div>
      <div class="divide-y divide-line overflow-hidden rounded-12 border border-line bg-raised">
        <div
          v-for="ep in activeFeed.episodes"
          :key="ep.audioUrl"
          class="flex items-center gap-12 px-14 py-10 hover:bg-soft"
        >
          <div class="min-w-0 flex-1">
            <p class="m-0 truncate text-body font-medium">{{ ep.title }}</p>
            <p class="m-0 truncate text-caption text-muted">
              {{ [ep.pubDate, ep.durationText].filter(Boolean).join(' · ') }}
            </p>
          </div>
          <span
            v-if="isEpisodeDownloaded(allTracks, activeFeed.title, ep.title)"
            class="shrink-0 rounded-full bg-soft px-10 py-4 text-caption font-medium text-secondary"
          >
            On card
          </span>
          <button
            v-else
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-full border border-line bg-surface px-12 py-6 text-footnote hover:bg-accent hover:text-white"
            @click="downloadEpisode(activeFeed, ep)"
          >
            <UiIcon name="download" class="size-14" />
            <span>Download</span>
          </button>
        </div>
      </div>
    </section>

    <div
      v-else-if="!hostState.podcastSubscriptions.length"
      class="max-w-640 rounded-14 border border-line bg-raised p-24 text-body text-muted"
    >
      No subscriptions yet. Open <strong>Search &amp; RSS</strong> to subscribe to podcasts.
    </div>
    <div v-else class="grid max-w-820 gap-10">
      <div
        v-for="sub in hostState.podcastSubscriptions"
        :key="sub.feedUrl"
        class="flex items-center gap-14 rounded-12 border border-line bg-raised p-12"
      >
        <img
          v-if="sub.imageUrl"
          :src="sub.imageUrl"
          alt=""
          class="size-52 shrink-0 rounded-8 bg-soft object-cover"
        />
        <div v-else class="grid size-52 shrink-0 place-items-center rounded-8 bg-soft text-muted">
          <UiIcon name="karaoke" class="size-22" />
        </div>
        <div class="min-w-0 flex-1">
          <p class="m-0 truncate text-body font-semibold">{{ sub.title }}</p>
          <p v-if="sub.author" class="m-0 truncate text-caption text-muted">{{ sub.author }}</p>
        </div>
        <button
          type="button"
          :disabled="loadingFeed && loadingFeedUrl === sub.feedUrl"
          class="inline-flex items-center gap-6 rounded-full border border-line bg-surface px-14 py-6 text-footnote hover:bg-hover disabled:opacity-60"
          @click="openFeed(sub.feedUrl)"
        >
          <UiIcon v-if="loadingFeed && loadingFeedUrl === sub.feedUrl" name="refresh" class="size-13 animate-spin" />
          <span>Episodes</span>
        </button>
        <button
          type="button"
          class="rounded-full border border-line bg-surface px-12 py-6 text-footnote text-accent hover:bg-hover"
          @click="unsubscribePodcast(sub.feedUrl)"
        >
          Remove
        </button>
      </div>
    </div>
  </template>

  <!-- TAB: SEARCH & RSS -->
  <template v-else-if="tab === 'search'">
    <form class="mb-18 flex max-w-640 gap-10" @submit.prevent="runSearch">
      <input
        v-model="query"
        type="text"
        placeholder="Podcast name or RSS feed URL…"
        class="min-w-0 flex-1 rounded-10 border border-line bg-raised px-14 py-9 text-body text-ink"
      />
      <button
        type="submit"
        :disabled="searching || !query.trim()"
        class="rounded-full bg-accent px-18 py-8 text-footnote font-semibold text-white hover:opacity-90 disabled:opacity-40"
      >
        {{ searching ? 'Searching…' : 'Search' }}
      </button>
    </form>

    <p v-if="searchError" class="mb-14 text-footnote text-accent">{{ searchError }}</p>
    <p v-if="dlNote" role="status" class="mb-14 text-footnote text-muted">{{ dlNote }}</p>

    <!-- Active RSS feed episodes -->
    <div v-if="loadingFeed" class="text-body text-muted">Loading RSS feed…</div>
    <section v-else-if="activeFeed" class="max-w-820">
      <button
        type="button"
        class="mb-12 text-footnote text-muted hover:text-ink"
        @click="activeFeed = null"
      >
        ← Back to results
      </button>
      <div class="mb-16 flex flex-wrap items-center gap-16 rounded-14 border border-line bg-raised p-16">
        <img
          v-if="activeFeed.imageUrl"
          :src="activeFeed.imageUrl"
          alt=""
          class="size-72 shrink-0 rounded-10 bg-soft object-cover"
        />
        <div class="min-w-0 flex-1">
          <h2 class="m-0 truncate text-title3 font-bold">{{ activeFeed.title }}</h2>
          <p v-if="activeFeed.author" class="m-0 mt-2 truncate text-footnote text-muted">{{ activeFeed.author }}</p>
        </div>
        <button
          type="button"
          class="rounded-full px-16 py-8 text-footnote font-semibold"
          :class="
            isPodcastSubscribed(activeFeed.feedUrl)
              ? 'border border-line bg-surface text-ink'
              : 'bg-accent text-white'
          "
          @click="
            isPodcastSubscribed(activeFeed.feedUrl)
              ? unsubscribePodcast(activeFeed.feedUrl)
              : subscribePodcast({
                  feedUrl: activeFeed.feedUrl,
                  title: activeFeed.title,
                  author: activeFeed.author,
                  imageUrl: activeFeed.imageUrl,
                })
          "
        >
          {{ isPodcastSubscribed(activeFeed.feedUrl) ? 'Subscribed' : 'Subscribe' }}
        </button>
      </div>

      <div class="divide-y divide-line overflow-hidden rounded-12 border border-line bg-raised">
        <div
          v-for="ep in activeFeed.episodes"
          :key="ep.audioUrl"
          class="flex items-center gap-12 px-14 py-10 hover:bg-soft"
        >
          <div class="min-w-0 flex-1">
            <p class="m-0 truncate text-body font-medium">{{ ep.title }}</p>
            <p class="m-0 truncate text-caption text-muted">
              {{ [ep.pubDate, ep.durationText].filter(Boolean).join(' · ') }}
            </p>
          </div>
          <span
            v-if="isEpisodeDownloaded(allTracks, activeFeed.title, ep.title)"
            class="shrink-0 rounded-full bg-soft px-10 py-4 text-caption font-medium text-secondary"
          >
            On card
          </span>
          <button
            v-else
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-full border border-line bg-surface px-12 py-6 text-footnote hover:bg-accent hover:text-white"
            @click="downloadEpisode(activeFeed, ep)"
          >
            <UiIcon name="download" class="size-14" />
            <span>Download</span>
          </button>
        </div>
      </div>
    </section>

    <!-- Search results -->
    <div v-else-if="results.length" class="grid max-w-820 gap-10">
      <div
        v-for="item in results"
        :key="item.feedUrl"
        class="flex items-center gap-14 rounded-12 border border-line bg-raised p-12"
      >
        <img
          v-if="item.imageUrl"
          :src="item.imageUrl"
          alt=""
          class="size-52 shrink-0 rounded-8 bg-soft object-cover"
        />
        <div v-else class="grid size-52 shrink-0 place-items-center rounded-8 bg-soft text-muted">
          <UiIcon name="karaoke" class="size-22" />
        </div>
        <div class="min-w-0 flex-1">
          <p class="m-0 truncate text-body font-semibold">{{ item.title }}</p>
          <p v-if="item.author" class="m-0 truncate text-caption text-muted">{{ item.author }}</p>
        </div>
        <button
          type="button"
          class="rounded-full border border-line bg-surface px-12 py-6 text-footnote hover:bg-hover"
          @click="openFeed(item.feedUrl)"
        >
          Episodes
        </button>
        <button
          type="button"
          class="rounded-full px-12 py-6 text-footnote font-medium"
          :class="
            isPodcastSubscribed(item.feedUrl)
              ? 'border border-line bg-surface text-secondary'
              : 'bg-accent text-white'
          "
          @click="
            isPodcastSubscribed(item.feedUrl)
              ? unsubscribePodcast(item.feedUrl)
              : subscribePodcast({
                  feedUrl: item.feedUrl,
                  title: item.title,
                  author: item.author,
                  imageUrl: item.imageUrl,
                })
          "
        >
          {{ isPodcastSubscribed(item.feedUrl) ? 'Subscribed' : 'Subscribe' }}
        </button>
      </div>
    </div>
  </template>

  <!-- TAB: DOWNLOADS -->
  <template v-else>
    <div v-if="!downloads.length" class="max-w-640 rounded-14 border border-line bg-raised p-24 text-body text-muted">
      No podcast downloads queued on the player yet.
    </div>
    <div v-else class="grid max-w-820 gap-10">
      <div
        v-for="job in downloads"
        :key="job.id"
        class="rounded-12 border border-line bg-raised p-14"
      >
        <div class="flex items-center justify-between gap-12">
          <strong class="truncate text-body">{{ job.title || job.file }}</strong>
          <span class="shrink-0 text-caption text-muted capitalize">{{ job.state }}</span>
        </div>
        <div v-if="job.total > 0" class="mt-8 h-6 overflow-hidden rounded-full bg-soft">
          <div
            class="h-full rounded-full bg-accent transition-[width] duration-200"
            :style="{ width: `${Math.min(100, Math.round((job.downloaded / job.total) * 100))}%` }"
          />
        </div>
        <p class="m-0 mt-6 flex justify-between text-caption text-muted tabular-nums">
          <span>{{ job.error || job.file }}</span>
          <span>
            {{ formatBytes(job.downloaded) }}
            <template v-if="job.total > 0"> / {{ formatBytes(job.total) }}</template>
          </span>
        </p>
      </div>
    </div>
  </template>
</template>
