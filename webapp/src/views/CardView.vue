<script setup lang="ts">
/**
 * What takes space on the card (owner, round 16): the used space split into
 * the measured music and other files, then formats, the largest albums and
 * artists, and possible duplicates. Read-only; the whole card is measured in
 * one request (combined-009; before it, one media read per file) and
 * remembered in this browser. Add music lives here (it left the top bar, 2026-09-30).
 */
import { computed, onMounted, ref, watch } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import CardTabs from '../components/card/CardTabs.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import type { Album } from '../domain/album'
import { cardSpace, formatBytes } from '../domain/device'
import { relativeFolder } from '../domain/files'
import { albumSpace, artistSpace, byFormat, cardUsage, duplicates, playsByPath, type FileFacts } from '../domain/space'
import { inTrash } from '../domain/trash'
import { locale, t } from '../i18n'
import { connection } from '../stores/connection'
import { device, refreshDevice } from '../stores/device'
import {
  albumCover,
  enrichment,
  enrichmentLoaded,
  forgetSizes,
  measureCard,
  sizeUnreadable,
  wantSizes,
} from '../stores/enrichment'
import { artistImage } from '../stores/artistPictures'
import { history, loadHistory } from '../stores/history'
import { loadTrash, trash } from '../stores/trash'
import { hostState, manifestRevision, normalizeFolder } from '../stores/hostState'
import type { Manifest } from '../cardmode/scan'
import { setImportDestination } from '../stores/imports'
import { albums, library, tracks } from '../stores/library'
import { openDialog } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import UiSkeleton from '../ui/UiSkeleton.vue'
import UiTextButton from '../ui/UiTextButton.vue'
import { albumCardRoute, albumLines, artistRoute, leadArtist } from './captions'
import { CARD_ROW } from './cardRows'
import CollectionGate from './CollectionGate.vue'

const ALBUM_ROWS = 12
const ARTIST_ROWS = 10
const DUPLICATE_ROWS = 8

/** Music goes to the card's root; the file manager chooses a folder. */
function addMusic(): void {
  setImportDestination('')
  openDialog('import')
}
const bytes = (value: number) => formatBytes(value, locale.value)
const percent = (part: number, whole: number) => (whole > 0 ? `${Math.max((part / whole) * 100, 0.5)}%` : '0%')

/** Distinct files of the library: a CUE sheet's tracks share one. */
const withPath = computed(() => [
  ...new Map(
    tracks.value.flatMap((track) => (track.path ? [[track.path, { path: track.path }] as const] : [])),
  ).values(),
])
const measuredFiles = computed(() =>
  withPath.value.flatMap((track) => {
    const file = enrichment.files[track.path]
    return file ? [file] : []
  }),
)
/** Files the media route gave no size for lately (gone from the card or unreadable): not asked on every visit. */
const unreadable = computed(
  () => withPath.value.filter((track) => !enrichment.files[track.path] && sizeUnreadable(track.path)).length,
)
const music = computed(() => measuredFiles.value.reduce((sum, file) => sum + file.bytes, 0))
const complete = computed(() => measuredFiles.value.length + unreadable.value >= withPath.value.length)
const measuring = computed(() => enrichment.pending > 0 && !complete.value)

const hostCardSpace = ref<{ totalBytes: number; freeBytes: number } | null>(null)
const mediaBreakdown = ref({
  podcasts: { bytes: 0, files: 0 },
  photos: { bytes: 0, files: 0 },
  movies: { bytes: 0, files: 0 },
  series: { bytes: 0, files: 0 },
  music: { bytes: 0, files: 0 },
})
const cardInfo = computed(() => {
  const fromDevice = device.facts?.card ?? null
  if (fromDevice) return fromDevice
  if (!hostCardSpace.value) return null
  return {
    totalBytes: hostCardSpace.value.totalBytes,
    freeBytes: hostCardSpace.value.freeBytes,
  }
})
const usage = computed(() => cardUsage(cardInfo.value, music.value))
const breakdownTotal = computed(() => {
  const b = mediaBreakdown.value
  return b.music.bytes + b.podcasts.bytes + b.photos.bytes + b.movies.bytes + b.series.bytes
})
const displayMusicBytes = computed(() =>
  mediaBreakdown.value.music.bytes > 0 ? mediaBreakdown.value.music.bytes : music.value,
)
const categoryRows = computed(() => {
  const b = mediaBreakdown.value
  const total = usage.value?.total ?? Math.max(1, breakdownTotal.value)
  const usedMedia =
    displayMusicBytes.value + b.podcasts.bytes + b.photos.bytes + b.movies.bytes + b.series.bytes
  const otherBytes = usage.value ? Math.max(0, usage.value.total - usage.value.free - usedMedia) : 0
  return [
    { key: 'music', label: t('space_music'), color: 'var(--progress-fill)', bytes: displayMusicBytes.value, files: b.music.files || measuredFiles.value.length },
    { key: 'podcasts', label: t('podcasts'), color: '#7c8cf8', bytes: b.podcasts.bytes, files: b.podcasts.files },
    { key: 'photos', label: t('photos'), color: '#34d399', bytes: b.photos.bytes, files: b.photos.files },
    { key: 'movies', label: t('movies'), color: '#f59e0b', bytes: b.movies.bytes, files: b.movies.files },
    { key: 'series', label: t('series'), color: '#ec4899', bytes: b.series.bytes, files: b.series.files },
    { key: 'other', label: t('space_other'), color: 'rgba(128,128,128,0.45)', bytes: otherBytes, files: 0, total },
  ]
})
const level = computed(() => (cardInfo.value ? (cardSpace(cardInfo.value)?.level ?? 'ok') : 'ok'))
const formats = computed(() => byFormat(measuredFiles.value))

const played = computed(() => playsByPath(history.plays))
const playsShown = computed(() => connection.history)
const since = computed(() =>
  played.value.since === null
    ? null
    : new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }).format(played.value.since * 1000),
)

const files = computed<Readonly<Record<string, FileFacts>>>(() => enrichment.files)
const albumRows = computed(() => albumSpace(albums.value, tracks.value, files.value, played.value.counts))
const artistRows = computed(() => artistSpace(albumRows.value, leadArtist))
/** What the trash holds is no duplicate of anything, though the library lists it until the next scan. */
const duplicateRows = computed(() =>
  duplicates(
    tracks.value.filter((track) => !track.path || !inTrash(track.path, trash.listing?.entries ?? [])),
    files.value,
  ),
)

const allAlbums = ref(false)
const allArtists = ref(false)
const allDuplicates = ref(false)
/** The album's credit as its cards show it: the artist (or pair) with a link, or "Various artists". */
function creditOf(album: Album) {
  return albumLines(album)[0] ?? null
}
const shownAlbums = computed(() =>
  (allAlbums.value ? albumRows.value : albumRows.value.slice(0, ALBUM_ROWS)).map((entry) => ({
    ...entry,
    credit: creditOf(entry.album),
  })),
)
const shownArtists = computed(() => (allArtists.value ? artistRows.value : artistRows.value.slice(0, ARTIST_ROWS)))
const shownDuplicates = computed(() =>
  allDuplicates.value ? duplicateRows.value : duplicateRows.value.slice(0, DUPLICATE_ROWS),
)
const largestAlbum = computed(() => albumRows.value[0]?.bytes ?? 0)
const largestArtist = computed(() => artistRows.value[0]?.bytes ?? 0)

/** A card folder without the mount point, as the owner sees it in storage mode. */
const cardFolder = (folder: string) => folder.replace(/^\/tmp\/sdcard\/?/, '') || '/'

const meta = computed(() => {
  const total = withPath.value.length
  if (!connection.media) return t('space_needs_media')
  const done = Math.min(measuredFiles.value.length, total)
  const measured = t(measuring.value ? 'space_measuring' : 'space_measured', { done, total })
  return unreadable.value ? `${measured} · ${t('space_unreadable', { count: unreadable.value })}` : measured
})

/** CUE images: their files hold several tracks, whose durations come from the sheet. */
const cueImages = computed(
  () => new Set(tracks.value.flatMap((track) => (track.cue && track.path ? [track.path] : []))),
)
async function measure(): Promise<void> {
  // What this browser measured before counts first.
  await enrichmentLoaded()
  if (complete.value) return
  // Combined-009 walks the card once; earlier images answer null and are measured file by file.
  if (connection.historyWrites !== null) {
    const walked = await measureCard(
      withPath.value.map((track) => track.path),
      cueImages.value,
    )
    if (walked !== null) return
  }
  wantSizes(withPath.value)
}
async function measureAgain(): Promise<void> {
  await forgetSizes()
  await measure()
}

async function refreshHostDiskSpace(): Promise<void> {
  if (!connection.mediaServer) return
  try {
    const res = await fetch('/api/library/status', { cache: 'no-store' })
    if (!res.ok) return
    const data = (await res.json()) as { diskTotal?: number; diskFree?: number }
    if (typeof data.diskTotal === 'number' && data.diskTotal > 0 && typeof data.diskFree === 'number') {
      hostCardSpace.value = { totalBytes: data.diskTotal, freeBytes: data.diskFree }
    }
  } catch {
    // Ignore when unavailable.
  }
}

function pathInFolders(path: string, list: readonly string[]): boolean {
  const lower = path.toLowerCase()
  return list.some((f) => {
    const base = normalizeFolder(f).toLowerCase()
    return base === '/' ? true : lower === base || lower.startsWith(`${base}/`)
  })
}

async function refreshMediaBreakdown(): Promise<void> {
  if (!connection.mediaServer) return
  try {
    const res = await fetch('/api/manifest', { cache: 'no-cache' })
    if (!res.ok) return
    const manifest = (await res.json()) as Manifest
    const s = hostState.settings
    const next = {
      podcasts: { bytes: 0, files: 0 },
      photos: { bytes: 0, files: 0 },
      movies: { bytes: 0, files: 0 },
      series: { bytes: 0, files: 0 },
      music: { bytes: 0, files: 0 },
    }
    const audioRe = /\.(mp3|flac|m4a|aac|ogg|oga|opus|wav|dsf|dff|ape|wv)$/i
    for (const e of manifest.entries) {
      if (e.is_dir || e.size <= 0) continue
      if (pathInFolders(e.path, s.podcastFolders)) {
        next.podcasts.bytes += e.size
        next.podcasts.files++
      } else if (pathInFolders(e.path, s.photoFolders)) {
        next.photos.bytes += e.size
        next.photos.files++
      } else if (pathInFolders(e.path, s.movieFolders)) {
        next.movies.bytes += e.size
        next.movies.files++
      } else if (pathInFolders(e.path, s.seriesFolders)) {
        next.series.bytes += e.size
        next.series.files++
      } else if (audioRe.test(e.name)) {
        next.music.bytes += e.size
        next.music.files++
      }
    }
    mediaBreakdown.value = next
  } catch {
    // Ignore when unavailable.
  }
}

watch(manifestRevision, () => {
  void refreshHostDiskSpace()
  void refreshMediaBreakdown()
})

onMounted(() => {
  void refreshDevice()
  void refreshHostDiskSpace()
  void refreshMediaBreakdown()
  if (!history.loaded) void loadHistory()
  if (connection.trash) void loadTrash()
})
// The collection may arrive after the view opened (or change with a rescan).
watch(
  () => [library.status, connection.media, withPath.value.length] as const,
  ([status, media]) => {
    if (status === 'ready' && media) void measure()
  },
  { immediate: true },
)
</script>

<template>
  <CollectionGate :count="withPath.length">
    <template #heading="{ loading }">
      <ViewHeading :eyebrow="t('your_player')" :title="t('card_section')" :meta="loading ? null : meta">
        <div class="flex flex-wrap items-center gap-12 self-end">
          <!-- Uploading needs the player's import routes: not offered on a
               pure media server (the Host app). -->
          <UiPillButton
            v-if="!connection.mediaServer"
            icon="add-music"
            variant="secondary"
            data-testid="card-add-music"
            @click="addMusic"
            >{{ t('import_music') }}</UiPillButton
          >
          <CardTabs current="space" :trash="connection.trash" :management="!connection.mediaServer" />
        </div>
      </ViewHeading>
    </template>
    <template #skeleton>
      <UiSkeleton class="h-120 rounded-14" />
    </template>

    <section class="rounded-14 bg-soft px-20 py-18 phone:px-16" data-testid="card-usage">
      <div class="flex flex-wrap items-baseline justify-between gap-x-16 gap-y-4">
        <strong class="text-callout font-semibold">
          {{
            usage
              ? t('card_used_of', { used: bytes(usage.total - usage.free), total: bytes(usage.total) })
              : bytes(music)
          }}
        </strong>
        <span v-if="usage" class="text-footnote" :class="level === 'ok' ? 'text-muted' : 'font-semibold text-notice'">
          {{ t('card_free_short', { free: bytes(usage.free) }) }}
        </span>
      </div>
      <div v-if="usage" class="mt-12 flex h-10 overflow-hidden rounded-full bg-progress-bg" aria-hidden="true">
        <span
          v-for="cat in categoryRows.filter((c) => c.bytes > 0)"
          :key="cat.key"
          class="h-full"
          :style="{ width: percent(cat.bytes, usage.total), backgroundColor: cat.color }"
        />
      </div>
      <ul class="m-0 mt-12 flex list-none flex-wrap gap-x-18 gap-y-6 p-0 text-footnote text-muted">
        <li
          v-for="cat in categoryRows.filter((c) => c.key === 'music' || c.key === 'other' || c.bytes > 0)"
          :key="cat.key"
          class="flex items-center gap-6"
          :title="cat.key === 'other' ? t('space_other_note') : undefined"
        >
          <span class="size-8 rounded-full" :style="{ backgroundColor: cat.color }" aria-hidden="true" />
          {{ cat.label }} ·
          <strong class="font-semibold text-ink" :data-testid="cat.key === 'music' ? 'music-bytes' : undefined">{{
            bytes(cat.bytes)
          }}</strong>
        </li>
        <li v-if="usage" class="flex items-center gap-6">
          <span class="size-8 rounded-full border border-line bg-progress-bg" aria-hidden="true" />
          {{ t('space_free') }} · <strong class="font-semibold text-ink">{{ bytes(usage.free) }}</strong>
        </li>
        <li v-if="connection.trash && trash.listing?.bytes" class="flex items-center gap-6">
          <UiIcon name="trash" class="size-12 shrink-0" />
          <RouterLink
            to="/card/trash"
            class="underline-offset-3 hover:text-ink hover:underline"
            data-testid="space-trash"
            >{{ t('space_trash') }} ·
            <strong class="font-semibold text-ink">{{ bytes(trash.listing.bytes) }}</strong></RouterLink
          >
        </li>
      </ul>
      <p class="mt-12 mb-0 flex flex-wrap items-center gap-x-12 gap-y-4 text-footnote text-muted">
        <span>{{ t('space_measure_note') }}</span>
        <UiTextButton v-if="connection.media && complete" class="text-footnote" @click="measureAgain">{{
          t('space_measure_again')
        }}</UiTextButton>
      </p>
    </section>

    <template v-if="connection.mediaServer && categoryRows.some((c) => c.key !== 'other' && c.bytes > 0)">
      <SectionHeading title="By category" />
      <ul class="m-0 grid list-none gap-2 p-0" data-testid="space-categories">
        <li
          v-for="cat in categoryRows.filter((c) => c.bytes > 0)"
          :key="cat.key"
          class="grid grid-cols-[minmax(8rem,12rem)_1fr_auto] items-center gap-14 phone:grid-cols-[1fr_auto]"
          :class="[CARD_ROW, 'py-6']"
        >
          <span class="flex items-center gap-8 text-body font-semibold">
            <span class="size-8 shrink-0 rounded-full" :style="{ backgroundColor: cat.color }" aria-hidden="true" />
            <span>{{ cat.label }}</span>
            <small v-if="cat.files" class="font-normal text-muted">{{ t('file_count', { count: cat.files }) }}</small>
          </span>
          <span class="h-6 overflow-hidden rounded-full bg-progress-bg phone:hidden" aria-hidden="true">
            <span
              class="block h-full rounded-full"
              :style="{
                width: percent(cat.bytes, usage ? Math.max(1, usage.total - usage.free) : Math.max(1, breakdownTotal)),
                backgroundColor: cat.color,
              }"
            />
          </span>
          <span class="text-right text-body font-semibold tabular-nums">{{ bytes(cat.bytes) }}</span>
        </li>
      </ul>
    </template>

    <template v-if="formats.length">
      <SectionHeading :title="t('space_by_format')" />
      <ul class="m-0 grid list-none gap-2 p-0" data-testid="space-formats">
        <li
          v-for="format in formats"
          :key="format.label"
          class="grid grid-cols-[minmax(7rem,10rem)_1fr_auto] items-center gap-14 phone:grid-cols-[1fr_auto]"
          :class="[CARD_ROW, 'py-6']"
        >
          <span class="text-body font-semibold"
            >{{ format.label }}
            <small class="ml-6 font-normal text-muted">{{ t('file_count', { count: format.files }) }}</small></span
          >
          <span class="h-6 overflow-hidden rounded-full bg-progress-bg phone:hidden" aria-hidden="true">
            <span class="block h-full rounded-full bg-progress-fill" :style="{ width: percent(format.bytes, music) }" />
          </span>
          <span class="text-right text-body font-semibold tabular-nums">{{ bytes(format.bytes) }}</span>
        </li>
      </ul>
    </template>

    <template v-if="albumRows.length && music > 0">
      <SectionHeading
        :title="t('space_albums')"
        :subtitle="playsShown && since ? t('space_plays_since', { date: since }) : undefined"
      />
      <ol class="m-0 list-none p-0" data-testid="space-albums">
        <li
          v-for="entry in shownAlbums"
          :key="entry.album.key"
          class="flex items-center gap-14 border-b border-line py-9 last:border-b-0"
          :class="CARD_ROW"
        >
          <RouterLink
            :to="albumCardRoute(entry.album)"
            tabindex="-1"
            aria-hidden="true"
            class="group size-44 shrink-0 overflow-hidden rounded-6"
          >
            <Artwork :title="entry.album.title" :cover="albumCover(entry.album)" />
          </RouterLink>
          <div class="min-w-0 flex-1">
            <RouterLink
              :to="albumCardRoute(entry.album)"
              class="block truncate text-body font-semibold hover:underline"
            >
              {{ entry.album.title }}
            </RouterLink>
            <p class="m-0 mt-2 truncate text-footnote text-muted">
              <template v-if="entry.credit">
                <RouterLink v-if="entry.credit.to" :to="entry.credit.to" class="hover:text-ink hover:underline">{{
                  entry.credit.text
                }}</RouterLink>
                <template v-else>{{ entry.credit.text }}</template>
              </template>
              <template v-if="entry.formats.length"
                ><template v-if="entry.credit"> · </template>{{ entry.formats.join(', ') }}</template
              >
              <template v-if="playsShown">
                <template v-if="entry.credit || entry.formats.length">·</template>
                {{ entry.plays ? t('play_times', { count: entry.plays }) : t('space_not_played') }}
              </template>
            </p>
          </div>
          <span class="h-6 w-120 shrink-0 overflow-hidden rounded-full bg-progress-bg compact:w-80 phone:hidden">
            <span
              class="block h-full rounded-full bg-progress-fill"
              :style="{ width: percent(entry.bytes, largestAlbum) }"
            />
          </span>
          <span class="w-72 shrink-0 text-right text-body font-semibold tabular-nums">
            {{ entry.measured ? bytes(entry.bytes) : '—' }}
          </span>
        </li>
      </ol>
      <UiTextButton v-if="albumRows.length > ALBUM_ROWS" class="mt-10 text-footnote" @click="allAlbums = !allAlbums">
        {{ allAlbums ? t('space_show_fewer') : t('space_show_all', { count: albumRows.length }) }}
      </UiTextButton>

      <SectionHeading :title="t('space_artists')" />
      <ol class="m-0 list-none p-0" data-testid="space-artists">
        <li
          v-for="artist in shownArtists"
          :key="artist.name ?? ''"
          class="flex items-center gap-14 border-b border-line py-9 last:border-b-0"
          :class="CARD_ROW"
        >
          <RouterLink
            v-if="artist.name"
            :to="artistRoute(artist.name)"
            tabindex="-1"
            aria-hidden="true"
            class="group size-44 shrink-0 overflow-hidden rounded-full"
          >
            <Artwork :title="artist.name" artist :cover="artistImage(artist.name)" />
          </RouterLink>
          <span
            v-else
            class="grid size-44 shrink-0 place-items-center rounded-full bg-soft text-secondary"
            aria-hidden="true"
          >
            <UiIcon name="artist" class="size-18" />
          </span>
          <div class="min-w-0 flex-1">
            <RouterLink
              v-if="artist.name"
              :to="artistRoute(artist.name)"
              class="block truncate text-body font-semibold hover:underline"
              >{{ artist.name }}</RouterLink
            >
            <span v-else class="block truncate text-body font-semibold">{{ t('various_artists') }}</span>
            <p class="m-0 mt-2 text-footnote text-muted">{{ t('album_count', { count: artist.albums }) }}</p>
          </div>
          <span class="h-6 w-120 shrink-0 overflow-hidden rounded-full bg-progress-bg compact:w-80 phone:hidden">
            <span
              class="block h-full rounded-full bg-progress-fill"
              :style="{ width: percent(artist.bytes, largestArtist) }"
            />
          </span>
          <span class="w-72 shrink-0 text-right text-body font-semibold tabular-nums">{{ bytes(artist.bytes) }}</span>
        </li>
      </ol>
      <UiTextButton
        v-if="artistRows.length > ARTIST_ROWS"
        class="mt-10 text-footnote"
        @click="allArtists = !allArtists"
      >
        {{ allArtists ? t('space_show_fewer') : t('space_show_all', { count: artistRows.length }) }}
      </UiTextButton>
    </template>

    <template v-if="music > 0">
      <SectionHeading :title="t('space_duplicates')" :subtitle="t('space_duplicates_hint')" />
      <ul v-if="duplicateRows.length" class="m-0 grid list-none gap-10 p-0" data-testid="space-duplicates">
        <li
          v-for="pair in shownDuplicates"
          :key="pair.copies[0].folder + pair.copies[1].folder"
          class="rounded-10 bg-soft px-14 py-11 transition-colors duration-150 hover:bg-hover"
        >
          <p class="m-0 text-body font-semibold">{{ t('duplicate_tracks', { count: pair.tracks }) }}</p>
          <p
            v-for="copy in pair.copies"
            :key="copy.folder"
            class="m-0 mt-5 flex items-center gap-8 text-footnote text-muted"
          >
            <RouterLink
              :to="{ name: 'cardFiles', query: { folder: relativeFolder(copy.folder) } }"
              class="min-w-0 flex-1 truncate hover:text-ink hover:underline"
              :title="copy.folder"
              >{{ cardFolder(copy.folder) }}</RouterLink
            >
            <span v-if="copy.formats.length" class="shrink-0">{{ copy.formats.join(', ') }}</span>
            <span class="w-72 shrink-0 text-right font-semibold text-ink tabular-nums">{{
              copy.bytes ? bytes(copy.bytes) : '—'
            }}</span>
          </p>
        </li>
      </ul>
      <p v-else-if="complete" class="m-0 text-footnote text-muted">{{ t('space_no_duplicates') }}</p>
      <UiTextButton
        v-if="duplicateRows.length > DUPLICATE_ROWS"
        class="mt-10 text-footnote"
        @click="allDuplicates = !allDuplicates"
      >
        {{ allDuplicates ? t('space_show_fewer') : t('space_show_all', { count: duplicateRows.length }) }}
      </UiTextButton>
    </template>
  </CollectionGate>
</template>
