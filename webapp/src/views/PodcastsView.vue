<script setup lang="ts">
/**
 * Podcasts section: tracks matched by Settings' podcast genres or folders,
 * grouped by artist (show/author). Excluded from all Music sections.
 */
import { computed, ref } from 'vue'
import MediaImportButton from './MediaImportButton.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { formatDuration, type LibraryTrack } from '../domain/track'
import { playInBrowser } from '../stores/browser'
import { hostState, isLiked, toggleLike } from '../stores/hostState'
import { podcastTracks } from '../stores/library'
import UiIcon from '../ui/UiIcon.vue'

const selectedArtist = ref<string | null>(null)

function showNameFor(track: LibraryTrack): string {
  const artist = (track.artist ?? '').trim()
  if (artist) return artist
  const albumArtist = (track.albumArtist ?? '').trim()
  if (albumArtist) return albumArtist
  const album = (track.album ?? '').trim()
  if (album) return album
  // Fall back to the subfolder name inside a configured podcast folder (e.g. /Podcasts/MyShow/ep.mp3).
  const path = track.path ?? ''
  if (path) {
    const lower = path.toLowerCase()
    for (const folder of hostState.settings.podcastFolders) {
      const base = folder.replace(/\/+$/, '').toLowerCase()
      if (lower.startsWith(`${base}/`)) {
        const rel = path.slice(base.length + 1)
        const slash = rel.indexOf('/')
        if (slash > 0) return rel.slice(0, slash)
      }
    }
  }
  return 'Unknown host'
}

const grouped = computed(() => {
  const map = new Map<string, LibraryTrack[]>()
  for (const track of podcastTracks.value) {
    const artist = showNameFor(track)
    const list = map.get(artist)
    if (list) list.push(track)
    else map.set(artist, [track])
  }
  return [...map.entries()]
    .map(([artist, episodes]) => ({ artist, episodes }))
    .sort((a, b) => a.artist.localeCompare(b.artist))
})

const shownGroups = computed(() =>
  selectedArtist.value ? grouped.value.filter((g) => g.artist === selectedArtist.value) : grouped.value,
)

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
        :class="selectedArtist === null ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink'"
        @click="selectedArtist = null"
      >
        All ({{ grouped.length }})
      </button>
      <button
        v-for="group in grouped"
        :key="group.artist"
        type="button"
        class="rounded-full border px-14 py-6 text-footnote"
        :class="
          selectedArtist === group.artist ? 'border-accent bg-accent text-white' : 'border-line bg-raised text-ink'
        "
        @click="selectedArtist = group.artist"
      >
        {{ group.artist }} ({{ group.episodes.length }})
      </button>
    </div>

    <div class="grid gap-24">
      <section v-for="group in shownGroups" :key="group.artist">
        <h2 class="mt-0 mb-10 flex items-center justify-between text-title3 font-bold tracking-heading">
          <span>{{ group.artist }}</span>
          <span class="text-footnote font-normal text-muted">{{ group.episodes.length }} episodes</span>
        </h2>
        <div class="divide-y divide-line overflow-hidden rounded-12 border border-line bg-raised">
          <div
            v-for="(ep, idx) in group.episodes"
            :key="ep.path ?? `${group.artist}-${idx}`"
            class="flex items-center gap-12 px-14 py-10 hover:bg-soft"
          >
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
              <p v-if="ep.album" class="m-0 truncate text-caption text-muted">{{ ep.album }}</p>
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
            <span class="shrink-0 text-footnote text-muted tabular-nums">
              {{ formatDuration(ep.durationMs) ?? '—:—' }}
            </span>
          </div>
        </div>
      </section>
    </div>
  </template>
</template>
