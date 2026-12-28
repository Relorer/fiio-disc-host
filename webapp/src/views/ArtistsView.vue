<script setup lang="ts">
/**
 * The collection's artists. By default only those with records of their own
 * (owner, 2026-10-02): an artist known only from another's joint credits shows
 * under All. The genre filter keeps the artists a genre page lists (anyone
 * credited on its tracks, joint credits included). Both live in the hash query
 * (`?all=1`, `?genre=`), as on Albums and Tracks; pinned artists lead the list.
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import CoverCard from '../components/collection/CoverCard.vue'
import CoverCardSkeleton from '../components/collection/CoverCardSkeleton.vue'
import LibraryGrid from '../components/collection/LibraryGrid.vue'
import CollectionHeading from './CollectionHeading.vue'
import { genreArtists } from '../domain/genre'
import { t } from '../i18n'
import { artistImage } from '../stores/artistPictures'
import { artists, tracks } from '../stores/library'
import { artistPinnedAt, isPinnedArtist, pinnedFirst } from '../stores/pins'

import { artistRoute, countLine } from './captions'
import { playFrom } from './playAlbum'
import CollectionGate from './CollectionGate.vue'
import { useGenreFilter } from './genreFilter'
import { useProgressiveList } from './useProgressiveList'

const route = useRoute()
const { genre } = useGenreFilter()
const inGenre = computed(() =>
  genre.value ? new Set(genreArtists(tracks.value, genre.value).map((artist) => artist.name)) : null,
)
// A pinned artist stays in view whichever artists are shown.
const items = computed(() =>
  pinnedFirst(
    artists.value.filter(
      (artist) =>
        (route.query.all === '1' || artist.own || isPinnedArtist(artist.name)) &&
        (!inGenre.value || inGenre.value.has(artist.name)),
    ),
    (artist) => artistPinnedAt(artist.name),
  ),
)
const { visible: shownItems, sentinel, hasMore } = useProgressiveList(items, 48)
</script>

<template>
  <CollectionGate :count="items.length">
    <template #heading="{ loading }">
      <CollectionHeading :title="t('artists')" :meta="loading ? null : countLine(genre !== null, items.length)" />
    </template>
    <template #skeleton>
      <LibraryGrid><CoverCardSkeleton v-for="n in 10" :key="n" artist :lines="0" /></LibraryGrid>
    </template>
    <LibraryGrid>
      <CoverCard
        v-for="artist in shownItems"
        :key="artist.name"
        :title="artist.name"
        :to="artistRoute(artist.name)"
        artist
        :cover="artistImage(artist.name)"
        :pinned-label="isPinnedArtist(artist.name) ? t('pinned_mark') : null"
        :open-label="t('open_item', { name: artist.name })"
        :play-label="artist.literal ? t('play_item', { name: artist.name }) : null"
        @play="playFrom({ kind: 'artist', artist: artist.name })"
      />
    </LibraryGrid>
    <div v-if="hasMore" ref="sentinel" aria-hidden="true" class="h-1" />
  </CollectionGate>
</template>
