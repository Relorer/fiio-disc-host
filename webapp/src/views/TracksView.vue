<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import CollectionHeading from './CollectionHeading.vue'
import MediaImportButton from './MediaImportButton.vue'
import TrackList from '../components/track/TrackList.vue'
import TrackListSkeleton from '../components/track/TrackListSkeleton.vue'
import { genreTracks, sameGenre } from '../domain/genre'
import { sortTracks, TRACK_SORTS } from '../domain/history'
import type { SelectionTarget, TrackKey } from '../gateway/selection'
import { t } from '../i18n'
import { connection } from '../stores/connection'
import { disliked } from '../stores/disliked'
import { favoriteTracks } from '../stores/favoriteTracks'
import { history, loadHistory, sourceOf } from '../stores/history'
import { hostState } from '../stores/hostState'
import { tracks, library, trackByPath } from '../stores/library'
import { trackSort } from '../stores/preferences'
import UiFilter from '../ui/UiFilter.vue'
import UiIcon from '../ui/UiIcon.vue'
import { openTrackMenu, openTrackPanel } from '../stores/ui'
import { countLine } from './captions'
import CollectionGate from './CollectionGate.vue'
import { useGenreFilter } from './genreFilter'
import { sourceNote } from './sourceTiles'
import { onRowFavorite, onRowUnfavorite, trackRowProps } from './trackRows'
import { playFrom } from './playAlbum'

const { genre } = useGenreFilter()
const route = useRoute()
const router = useRouter()
const onlyFavorites = computed({
  get: () => route.query.favorites === '1',
  set: (checked: boolean) => void router.replace({ query: { ...route.query, favorites: checked ? '1' : undefined } }),
})
const source = computed(() => (genre.value ? genreTracks(tracks.value, genre.value) : tracks.value))
const items = computed(() =>
  onlyFavorites.value ? favoriteTracks(genre.value) : sortTracks(source.value, trackSort.value, history.most),
)
const unavailable = (track: { path: string | null }) =>
  library.status === 'ready' && (!track.path || !trackByPath.value.has(track.path))
/** "Most played" only with recorded plays; "Recently played" with the service's history (next image). */
const sorts = computed(() =>
  TRACK_SORTS.filter(
    (value) => (value !== 'played' || history.most.length > 0) && (value !== 'recent' || history.plays.length > 0),
  ).map((value) => ({
    value,
    text: t(`track_sort_${value}`),
  })),
)
/** The last play of each path, for the source note of the history order. */
const lastPlay = computed(() => new Map(history.plays.map((play) => [play.path, play])))
const sourceNoteOf = (track: { path: string | null }) => {
  const play = track.path ? lastPlay.value.get(track.path) : undefined
  return play ? sourceNote(sourceOf(play)) : null
}
onMounted(() => void loadHistory())
/** With a genre filter, playback stays in that stock genre (reference). */
const target = (track: TrackKey & { genre?: string | null; path: string | null }): SelectionTarget =>
  onlyFavorites.value
    ? { kind: 'favorites', track: { title: track.title, artist: track.artist, path: track.path }, genre: genre.value }
    : genre.value
      ? {
          kind: 'genre',
          // Stock plays one spelling of a genre: the track's own.
          genre: track.genre && sameGenre(track.genre, genre.value) ? track.genre : genre.value,
          track: { title: track.title, artist: track.artist },
        }
      : { kind: 'library', track: { title: track.title, artist: track.artist } }
const skeletonRows = computed(() => Math.max(1, Math.min(library.summary?.tracks ?? 10, 12)))
const columns = computed(() => ({
  title: t('column_title'),
  album: t('column_album'),
  duration: t('column_duration'),
}))
</script>

<template>
  <CollectionGate :count="items.length" :empty-text="onlyFavorites ? t('favorites_empty') : undefined">
    <template #heading="{ loading }">
      <CollectionHeading
        :title="t('tracks')"
        :meta="loading ? null : countLine(genre !== null || onlyFavorites, items.length)"
      >
        <div class="ui-toolbar">
          <MediaImportButton
            v-if="connection.mediaServer"
            class="phone:basis-full"
            :target-folder="hostState.settings.musicImportFolder"
            accept="audio/*"
            label="Import music"
          />
          <UiFilter v-model="trackSort" class="phone:flex-1" :label="t('sort_tracks')" :options="sorts" />
          <button
            type="button"
            :aria-pressed="onlyFavorites"
            class="ui-chip shrink-0"
            @click="onlyFavorites = !onlyFavorites"
          >
            <UiIcon name="heart" class="size-15" :class="{ 'text-accent': onlyFavorites }" :filled="onlyFavorites" />
            {{ t('favorites_only') }}
          </button>
          <RouterLink
            v-if="onlyFavorites && !connection.mediaServer && disliked.available"
            to="/disliked"
            data-testid="disliked-link"
            class="ui-action"
            >{{ t('disliked_section') }} · {{ disliked.records.length }}</RouterLink
          >
        </div>
      </CollectionHeading>
    </template>
    <template #skeleton>
      <TrackListSkeleton :rows="skeletonRows" actions :header="columns" />
    </template>
    <TrackList
      v-bind="trackRowProps"
      :tracks="items"
      :unavailable-of="onlyFavorites ? unavailable : null"
      :unavailable-label="t('track_unavailable')"
      :header="columns"
      :album-note="trackSort === 'recent' ? sourceNoteOf : null"
      @menu="(index, anchor) => items[index] && openTrackMenu(items[index], target(items[index]), anchor)"
      @open="(index, anchor) => items[index] && openTrackPanel(items[index], target(items[index]), anchor)"
      @play="(index) => items[index] && playFrom(target(items[index]))"
      @favorite="onRowFavorite"
      @unfavorite="onRowUnfavorite"
    />
  </CollectionGate>
</template>
