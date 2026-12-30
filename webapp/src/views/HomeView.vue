<script setup lang="ts">
import { computed, onActivated, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import CoverCard from '../components/collection/CoverCard.vue'
import CoverCardSkeleton from '../components/collection/CoverCardSkeleton.vue'
import CoverGrid from '../components/collection/CoverGrid.vue'
import CoverRow from '../components/collection/CoverRow.vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import SourceTile from '../components/home/SourceTile.vue'
import WaveCover from '../components/home/WaveCover.vue'
import HomePodcasts from './HomePodcasts.vue'
import UiIcon from '../ui/UiIcon.vue'
import { recentAlbums, albumScope } from '../domain/album'
import { creditLabel } from '../domain/artist'
import { recentlyPlayedAlbums } from '../domain/history'
import { t } from '../i18n'
import { connection } from '../stores/connection'
import { browserIsWave, browserPlayback, browserTrack, toggleBrowser } from '../stores/browser'
import { playableMusic, prepareWave, startWave, upcomingTracks } from '../stores/wavePlayback'
import { autoPlaylists } from '../stores/autoPlaylists'
import ForYouSection from './ForYouSection.vue'
import GeneratedMixesSection from './GeneratedMixesSection.vue'
import { albumCover, coverFor } from '../stores/enrichment'
import { history, loadHistory, recentSourcesShown } from '../stores/history'
import { albums, tracks } from '../stores/library'
import { isPinnedAlbum, pins } from '../stores/pins'
import UiTextButton from '../ui/UiTextButton.vue'
import { albumCardRoute, albumLines, artistRoute } from './captions'
import CollectionGate from './CollectionGate.vue'
import { sourceTile } from './sourceTiles'
import { playFrom, playAlbumCard } from './playAlbum'

const router = useRouter()
const recent = computed(() => recentAlbums(albums.value, 5))
const waveActive = computed(() => !!browserTrack.value && browserIsWave())
const wavePlaying = computed(() => waveActive.value && browserPlayback.playing)
const waveArtwork = computed(() => (waveActive.value ? browserTrack.value : upcomingTracks.value[0]))
const waveCover = computed(() => (waveArtwork.value ? coverFor(waveArtwork.value) : null))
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
onMounted(() => {
  prepareWave()
  void loadHistory()
})
onActivated(() => {
  // Stale-while-revalidate: reveal cached Home instantly, then refresh history in background.
  setTimeout(() => void loadHistory(), 60)
})
</script>

<template>
  <CollectionGate :count="1">
    <template #heading>
      <section class="wave-stage ui-wave-stage" :aria-label="t('my_wave')">
        <WaveCover
          :track-key="waveArtwork?.path"
          :title="waveArtwork?.album || waveArtwork?.title || t('my_wave')"
          :cover="waveCover"
        />
        <div class="min-w-0">
          <h1>{{ t('auto_name_my_wave') }}</h1>
          <div class="wave-actions">
            <button
              type="button"
              class="wave-start"
              :disabled="!playableMusic.length && !waveActive"
              :aria-label="t(wavePlaying ? 'pause' : 'home_play_wave')"
              @click="toggleWave"
            >
              <UiIcon :name="wavePlaying ? 'pause' : 'play'" class="size-16" filled />
              {{ t(wavePlaying ? 'pause' : 'listen') }}
            </button>
            <RouterLink to="/wave" class="wave-open" :title="t('home_open_wave')">
              <UiIcon name="sliders" class="size-16 rotate-90" /> {{ t('home_tune_wave') }}
            </RouterLink>
          </div>
          <p v-if="waveActive && browserTrack" class="wave-track">
            {{ [browserTrack.title, browserTrack.artist].filter(Boolean).join(' · ') }}
          </p>
        </div>
      </section>
    </template>
    <template #skeleton>
      <div class="grid grid-cols-4 gap-18 phone:grid-cols-2"><CoverCardSkeleton v-for="n in 4" :key="n" /></div>
    </template>
    <div class="home-mixes">
      <ForYouSection v-if="autoPlaylists.available" />
      <GeneratedMixesSection v-else />
    </div>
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
    <div class="grid min-w-0">
      <section v-if="tiles.length" class="min-w-0" :aria-label="t('recently_played')">
        <SectionHeading :title="t('recently_played')" :subtitle="t('recently_played_subtitle')" />
        <div
          role="list"
          :aria-label="t('recently_played')"
          class="grid grid-cols-2 gap-10 min-[1100px]:grid-cols-4 phone:gap-8 phone:[&>*:nth-child(n+5)]:hidden compact:[&>*:nth-child(n+7)]:hidden"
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
        <SectionHeading :title="t('recently_played')" :subtitle="t('recently_played_subtitle')" />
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
      <HomePodcasts />
    </div>
    <SectionHeading :title="t('auto_name_recently_added')">
      <UiTextButton icon="arrow" class="shrink-0 whitespace-nowrap" @click="router.push('/albums')">
        {{ t('all_albums') }}
      </UiTextButton>
    </SectionHeading>
    <CoverGrid v-if="recent.length" home data-testid="recent-albums">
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
.wave-stage {
  min-height: clamp(222px, 32vh, 360px);
}
.wave-actions {
  margin-top: clamp(14px, 3vw, 22px);
}
.wave-stage h1 {
  font-size: clamp(36px, 4.6vw, 72px);
  font-weight: 700;
  letter-spacing: -0.05em;
  line-height: 1.08;
}
.wave-actions,
.wave-start,
.wave-open {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.wave-start,
.wave-open {
  min-height: 44px;
  border-radius: 30px;
  padding: 0 clamp(14px, 1.6vw, 24px);
  font-size: 15px;
  font-weight: 600;
}
.wave-start {
  background: #fff;
  color: #141816;
}
.wave-start:enabled:hover {
  opacity: 0.85;
}
.wave-start:disabled {
  opacity: 0.6;
}
.wave-open {
  background: #1a1e20;
  border: 1px solid #fff4;
}
.wave-open:hover {
  background: #303638;
}
.wave-track {
  margin-top: 12px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 14px;
}
</style>
