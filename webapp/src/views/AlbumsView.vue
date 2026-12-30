<script setup lang="ts">
import { computed } from 'vue'
import CoverCard from '../components/collection/CoverCard.vue'
import CoverCardSkeleton from '../components/collection/CoverCardSkeleton.vue'
import LibraryGrid from '../components/collection/LibraryGrid.vue'
import CollectionHeading from './CollectionHeading.vue'
import { albumScope, albumTracks, sortAlbums, type Album } from '../domain/album'
import { findGenre, genreAlbums } from '../domain/genre'
import { locale, t } from '../i18n'
import { albumSort } from '../stores/preferences'
import { albumCover } from '../stores/enrichment'
import { albums, genres, tracks } from '../stores/library'
import { albumPinnedAt, isPinnedAlbum, pinnedFirst } from '../stores/pins'

import { albumCardRoute, albumLines, countLine, genreAlbumRoute } from './captions'
import { playAlbumCard, playFrom } from './playAlbum'
import CollectionGate from './CollectionGate.vue'
import { useGenreFilter } from './genreFilter'
import { useProgressiveList } from './useProgressiveList'

const { genre } = useGenreFilter()
const current = computed(() => (genre.value ? findGenre(genres.value, genre.value) : null))
const source = computed(() =>
  genre.value ? (current.value ? genreAlbums(albums.value, current.value) : []) : albums.value,
)
/** The album also holds tracks outside the filtered genre. */
const mixed = (album: Album) =>
  genre.value !== null &&
  albumTracks(tracks.value, album.title, albumScope(album)).some((track) => track.genre !== genre.value)
// Pinned albums lead the list (combined-008), each order kept below them.
const items = computed(() =>
  pinnedFirst(
    sortAlbums(
      source.value.filter((album) => album.trackCount > 1),
      albumSort.value,
      locale.value,
    ),
    albumPinnedAt,
  ),
)
const { visible: shownItems, sentinel, hasMore } = useProgressiveList(items, 48)
</script>

<template>
  <CollectionGate :count="items.length" :empty-text="source.length ? t('no_albums_in_your_library_yet') : ''">
    <template #heading="{ loading }">
      <CollectionHeading :title="t('albums')" :meta="loading ? null : countLine(genre !== null, items.length)" />
    </template>
    <template #skeleton>
      <LibraryGrid><CoverCardSkeleton v-for="n in 10" :key="n" :lines="1" /></LibraryGrid>
    </template>
    <LibraryGrid>
      <CoverCard
        v-for="album in shownItems"
        :key="album.key"
        :title="album.title"
        :pinned-label="isPinnedAlbum(album) ? t('pinned_mark') : null"
        :to="genre ? genreAlbumRoute(album, genre, mixed(album)) : albumCardRoute(album)"
        :cover="albumCover(album, albumScope(album))"
        :lines="albumLines(album)"
        :open-label="t('open_item', { name: album.title })"
        :play-label="t('play_item', { name: album.title })"
        @play="
          genre && mixed(album) ? playFrom({ kind: 'genreAlbum', genre, album: album.title }) : playAlbumCard(album)
        "
      />
    </LibraryGrid>
    <div v-if="hasMore" ref="sentinel" aria-hidden="true" class="h-1" />
  </CollectionGate>
</template>
