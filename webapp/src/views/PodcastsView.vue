<script setup lang="ts">
/**
 * Podcasts section: tracks matched by Settings' podcast genres or folders,
 * grouped by album (show name). Excluded from all Music sections.
 */
import { computed, ref } from 'vue'
import MediaImportButton from './MediaImportButton.vue'
import Artwork from '../components/artwork/Artwork.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { formatDuration, type LibraryTrack } from '../domain/track'
import { playInBrowser } from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import { hostState, isLiked, toggleLike } from '../stores/hostState'
import { podcastTracks } from '../stores/library'
import { openTrackMenu } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'

const selectedAlbum = ref<string | null>(null)

/**
 * Map visually identical Cyrillic/Latin homoglyphs so tags like
 * "Животные в Cтудии" (Latin C) and "Животные в Студии" (Cyrillic С)
 * merge into a single podcast group.
 */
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
  const base = name.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
  return Array.from(base, (ch) => HOMOGLYPHS[ch] ?? ch).join('')
}

function showNameFor(track: LibraryTrack): string {
  const album = (track.album ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (album) return album
  const artist = (track.artist ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (artist) return artist
  const albumArtist = (track.albumArtist ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (albumArtist) return albumArtist
  // Fall back to the subfolder name inside a configured podcast folder (e.g. /Podcasts/MyShow/ep.mp3).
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
    if (existing) {
      existing.episodes.push(track)
    } else {
      map.set(key, { album, episodes: [track] })
    }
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

  <div v-if="!grouped.length" class="max-w-640 rounded-14 border border-line bg-raised p-24 text-body text-muted">
    No podcast episodes found. Add audio files to
    <code class="text-ink">{{ hostState.settings.podcastFolders.join(', ') }}</code>
    or tag them with genres
    <code class="text-ink">{{ hostState.settings.podcastGenres.join(', ') }}</code>
    (editable in Settings → Media &amp; folders).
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
              <UiIcon name="play" filled class="size-14 translate-x-1" />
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
