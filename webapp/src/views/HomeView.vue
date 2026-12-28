<script setup lang="ts">
import { computed, onActivated, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import CoverCard from '../components/collection/CoverCard.vue'
import CoverCardSkeleton from '../components/collection/CoverCardSkeleton.vue'
import CoverGrid from '../components/collection/CoverGrid.vue'
import CoverRow from '../components/collection/CoverRow.vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import HomeHero from '../components/home/HomeHero.vue'
import SourceTile from '../components/home/SourceTile.vue'
import HomePodcasts from './HomePodcasts.vue'
import WaveMotion from '../components/home/WaveMotion.vue'
import UiIcon from '../ui/UiIcon.vue'
import { recentAlbums, albumScope } from '../domain/album'
import { creditLabel } from '../domain/artist'
import { recentlyPlayedAlbums } from '../domain/history'
import { t } from '../i18n'
import { connection } from '../stores/connection'
import { browserIsWave, browserPlayback, browserTrack, toggleBrowser } from '../stores/browser'
import { playableMusic, startWave } from '../stores/wavePlayback'
import { autoPlaylists } from '../stores/autoPlaylists'
import ForYouSection from './ForYouSection.vue'
import GeneratedMixesSection from '../components/home/GeneratedMixesSection.vue'
import { albumCover } from '../stores/enrichment'
import { history, loadHistory, recentSourcesShown } from '../stores/history'
import { albums, featuredAlbum, tracks } from '../stores/library'
import { isPinnedAlbum, pins } from '../stores/pins'
import UiTextButton from '../ui/UiTextButton.vue'
import { albumCardRoute, albumLines, artistRoute } from './captions'
import CollectionGate from './CollectionGate.vue'
import { sourceTile } from './sourceTiles'
import { playAlbumAction, playFrom, playAlbumCard } from './playAlbum'

const router = useRouter()
const recent = computed(() => recentAlbums(albums.value, 5))
const featured = featuredAlbum
const waveActive = computed(() => !!browserTrack.value && browserIsWave())
const wavePlaying = computed(() => waveActive.value && browserPlayback.playing)
function toggleWave() {
  if (waveActive.value) toggleBrowser()
  else startWave()
}
/** Pinned albums (newest pin first) and artists, from the service's store (combined-008). */
const pinnedAlbums = computed(() =>
  [...pins.albums]
    .sort((a, b) => b.at - a.at)
    .flatMap((pin) => {
      const exact = albums.value.filter((album) => album.key === pin.album)
      // A title pinned as a whole group: every release of that title.
      return exact.length ? exact : albums.value.filter((album) => JSON.stringify([album.title]) === pin.album)
    }),
)
const pinnedArtists = computed(() => [...pins.artists].sort((a, b) => b.at - a.at).map((pin) => pin.name))
const played = computed(() => recentlyPlayedAlbums(history.recent, albums.value, tracks.value, 8))
/** The service's history (next image): the sources the listener started. */
const tiles = computed(() =>
  recentSourcesShown.value.flatMap(({ source, path }) => {
    const tile = sourceTile(source, path)
    return tile ? [tile] : []
  }),
)
onMounted(() => void loadHistory())
onActivated(() => {
  // Stale-while-revalidate: reveal cached Home instantly, then refresh history in background.
  setTimeout(() => void loadHistory(), 60)
})
</script>

<template>
  <CollectionGate :count="1">
    <template #heading="{ loading }">
      <div class="grid gap-14 min-[1000px]:grid-cols-[3fr_2fr]">
        <HomeHero
          :label="t('album_from_your_collection')"
          :eyebrow="t(featured ? 'album_from_your_collection' : 'your_personal_collection')"
          :title="t('on_your_wavelength')"
          :description="t('your_favorite_records_all_in_one_place')"
          :cover="featured ? albumCover(featured, albumScope(featured)) : null"
          :featured="
            featured
              ? { title: featured.title, to: albumCardRoute(featured), credit: featured.artists[0] ?? null }
              : null
          "
          :artist-to="artistRoute"
          :action="t('play_album')"
          :action-disabled="!featured"
          :loading="loading"
          @play="featured && playAlbumAction(featured.title, albumScope(featured))"
        />
        <section class="ui-hero home-wave" :aria-label="t('my_wave')">
          <WaveMotion />
          <div class="relative min-w-0">
            <h2 class="text-large font-bold tracking-title">{{ t('my_wave') }}</h2>
            <p class="mt-8 mb-18 max-w-220 text-footnote text-white/85">{{ t('home_wave_description') }}</p>
            <div class="ui-toolbar">
              <button
                type="button"
                class="ui-pill bg-[#f5f3e8] text-[#30362a] hover:enabled:bg-white disabled:opacity-50"
                :disabled="!playableMusic.length && !waveActive"
                @click="toggleWave"
              >
                <UiIcon :name="wavePlaying ? 'pause' : 'play'" class="size-15" filled />
                {{ t(wavePlaying ? 'pause' : 'home_play_wave') }}
              </button>
              <RouterLink
                to="/wave"
                :aria-label="t('home_open_wave')"
                :title="t('home_open_wave')"
                class="ui-pill border border-white/30 text-white hover:bg-white/10"
              >
                <UiIcon name="arrow" class="size-15" />
              </RouterLink>
            </div>
          </div>
        </section>
      </div>
    </template>
    <template #skeleton>
      <SectionHeading :title="t('auto_name_recently_added')" />
      <CoverGrid home><CoverCardSkeleton v-for="n in 5" :key="n" /></CoverGrid>
    </template>
    <section v-if="pinnedAlbums.length || pinnedArtists.length" :aria-label="t('pinned_section')" data-testid="pinned">
      <SectionHeading :title="t('pinned_section')" />
      <CoverRow v-if="pinnedAlbums.length" :label="t('pinned_section')">
        <CoverCard
          v-for="album in pinnedAlbums"
          :key="album.key"
          role="listitem"
          :title="album.title"
          :to="albumCardRoute(album)"
          :cover="albumCover(album, albumScope(album))"
          :lines="albumLines(album)"
          :open-label="t('open_item', { name: album.title })"
          :play-label="t('play_item', { name: album.title })"
          @play="playAlbumCard(album)"
        />
      </CoverRow>
      <ul v-if="pinnedArtists.length" class="m-0 mt-12 flex list-none flex-wrap gap-8 p-0" data-testid="pinned-artists">
        <li v-for="name in pinnedArtists" :key="name">
          <RouterLink :to="artistRoute(name)" class="ui-action">{{ creditLabel(name) }}</RouterLink>
        </li>
      </ul>
    </section>
    <p
      v-if="connection.historyWrites === 'failing'"
      role="status"
      class="mt-14 rounded-12 bg-soft px-14 py-10 text-footnote text-notice"
      data-testid="history-failing"
    >
      {{ t('history_writes_failing') }}
    </p>
    <div class="mt-24 grid items-start gap-18 min-[1000px]:grid-cols-[3fr_2fr]">
      <section v-if="tiles.length" class="min-w-0" :aria-label="t('recently_played')">
        <SectionHeading class="mt-0!" :title="t('recently_played')" :subtitle="t('recently_played_subtitle')" />
        <div
          role="list"
          :aria-label="t('recently_played')"
          class="grid grid-cols-2 gap-10 phone:gap-8 phone:[&>*:nth-child(n+5)]:hidden compact:[&>*:nth-child(n+7)]:hidden"
        >
          <SourceTile
            v-for="tile in tiles"
            :key="tile.key"
            :title="tile.title"
            :caption="tile.caption"
            :to="tile.to"
            :cover="tile.cover"
            :art="tile.art ?? null"
            :open-label="t('open_item', { name: tile.title })"
            :play-label="tile.play ? t('play_item', { name: tile.title }) : null"
            @play="tile.play && playFrom(tile.play)"
          />
        </div>
      </section>
      <section v-else-if="played.length" class="min-w-0" :aria-label="t('recently_played')">
        <SectionHeading class="mt-0!" :title="t('recently_played')" :subtitle="t('recently_played_subtitle')" />
        <CoverRow :label="t('recently_played')">
          <CoverCard
            v-for="album in played"
            :key="album.key"
            role="listitem"
            :title="album.title"
            :pinned-label="isPinnedAlbum(album) ? t('pinned_mark') : null"
            :to="albumCardRoute(album)"
            :cover="albumCover(album, albumScope(album))"
            :lines="albumLines(album)"
            :open-label="t('open_item', { name: album.title })"
            :play-label="t('play_item', { name: album.title })"
            @play="playAlbumCard(album)"
          />
        </CoverRow>
      </section>
      <HomePodcasts :class="{ 'col-span-full': !tiles.length && !played.length }" />
    </div>
    <ForYouSection v-if="autoPlaylists.available" />
    <GeneratedMixesSection v-else />
    <SectionHeading :title="t('auto_name_recently_added')">
      <UiTextButton icon="arrow" class="shrink-0 whitespace-nowrap" @click="router.push('/albums')">
        {{ t('all_albums') }}
      </UiTextButton>
    </SectionHeading>
    <CoverGrid v-if="recent.length" home>
      <CoverCard
        v-for="album in recent"
        :key="album.key"
        :title="album.title"
        :pinned-label="isPinnedAlbum(album) ? t('pinned_mark') : null"
        :to="albumCardRoute(album)"
        :cover="albumCover(album, albumScope(album))"
        :lines="albumLines(album)"
        :open-label="t('open_item', { name: album.title })"
        :play-label="t('play_item', { name: album.title })"
        @play="playAlbumCard(album)"
      />
    </CoverGrid>
    <p v-else class="text-footnote text-muted">{{ t('no_albums_in_your_library_yet') }}</p>
  </CollectionGate>
</template>

<style scoped>
.home-wave {
  min-height: 190px;
  background: linear-gradient(130deg, #263631, #152e2d);
}
.home-wave::after {
  content: none;
}
</style>
