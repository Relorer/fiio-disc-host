<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import CoverCard from '../components/collection/CoverCard.vue'
import CoverGrid from '../components/collection/CoverGrid.vue'
import CoverRow from '../components/collection/CoverRow.vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import SourceTile from '../components/home/SourceTile.vue'
import WaveArtwork from '../components/home/WaveArtwork.vue'
import HomePodcasts from './HomePodcasts.vue'
import UiIcon from '../ui/UiIcon.vue'
import UiSkeleton from '../ui/UiSkeleton.vue'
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
const homeActive = ref(true)
const waveTrack = computed(() => (waveActive.value ? browserTrack.value : upcomingTracks.value[0]))
const waveCover = computed(() => (waveTrack.value ? coverFor(waveTrack.value) : null))
// Starting the Wave consumes its preview. Rebuild it when another mix takes over on Home.
watch(
  [homeActive, waveActive],
  ([visible, active]) => {
    if (visible && !active) prepareWave()
  },
  { immediate: true },
)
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
onDeactivated(() => {
  homeActive.value = false
})
onActivated(() => {
  homeActive.value = true
  // Stale-while-revalidate: reveal cached Home instantly, then refresh history in background.
  setTimeout(() => void loadHistory(), 60)
})
</script>

<template>
  <CollectionGate :count="1">
    <template #heading>
      <section class="wave-stage" :aria-label="t('my_wave')">
        <WaveArtwork v-if="homeActive" :cover="waveCover" :playing="wavePlaying" />
        <div class="wave-copy">
          <h1>{{ t('auto_name_my_wave') }}</h1>
          <div v-if="waveTrack" class="wave-track" :class="{ 'is-playing': wavePlaying }">
            <span class="wave-meter" aria-hidden="true"><i v-for="i in 5" :key="i" /></span>
            <p class="truncate">
              <bdi>{{ waveTrack.title }}</bdi>
              <span v-if="waveTrack.artist">
                · <bdi>{{ creditLabel(waveTrack.artist) }}</bdi></span
              >
            </p>
          </div>
          <div class="wave-actions">
            <button
              type="button"
              class="wave-start"
              :disabled="!playableMusic.length && !waveActive"
              :aria-label="t(wavePlaying ? 'pause' : 'home_play_wave')"
              @click="toggleWave"
            >
              <UiIcon :name="wavePlaying ? 'pause' : 'play'" class="size-18" filled />
              {{ t(wavePlaying ? 'pause' : 'listen') }}
            </button>
            <RouterLink to="/wave" class="wave-open" :title="t('home_open_wave')">
              <UiIcon name="sliders" class="size-16 rotate-90" /> {{ t('home_tune_wave') }}
            </RouterLink>
          </div>
        </div>
      </section>
    </template>
    <template #skeleton>
      <UiSkeleton class="mt-26 mb-16 h-26 w-128 phone:mt-20 phone:mb-12" />
      <div class="@container">
        <div class="grid grid-cols-4 gap-16 @max-[605px]:grid-cols-2 @max-[605px]:gap-10">
          <UiSkeleton v-for="n in 4" :key="n" class="aspect-5/3 rounded-14" />
        </div>
      </div>
    </template>
    <ForYouSection v-if="autoPlaylists.available" />
    <GeneratedMixesSection v-else />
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
        <SectionHeading :title="t('recently_played')" />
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
        <SectionHeading :title="t('recently_played')" />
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
  container-type: inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  position: relative;
  isolation: isolate;
  overflow: hidden;
  border-radius: 24px;
  background: var(--soft);
}
.wave-copy {
  grid-area: 1 / 1;
  align-self: center;
  width: 48%;
  padding: 32px 0 32px 5.5cqw;
}
.wave-copy h1 {
  font-size: calc(clamp(38px, 6.4cqw, 88px) + var(--heading-step));
  line-height: 1.04;
  letter-spacing: -0.055em;
  font-weight: 750;
}
.wave-track {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 14px;
  font-size: calc(var(--text-callout) + 1px);
  font-weight: 500;
  color: color-mix(in srgb, var(--ink) 80%, transparent);
}
.wave-meter {
  display: flex;
  align-items: center;
  gap: 2px;
  color: var(--accent);
}
.wave-meter i {
  height: 7px;
  width: 3px;
  background: currentColor;
  border-radius: 2px;
  animation: none 0.6s ease-in-out infinite alternate;
}
.wave-meter i:nth-child(2) {
  height: 15px;
  animation-delay: -0.25s;
}
.wave-meter i:nth-child(3) {
  height: 11px;
  animation-delay: -0.5s;
}
.wave-meter i:nth-child(4) {
  height: 19px;
  animation-delay: -0.15s;
}
.is-playing .wave-meter i {
  animation-name: pulse-bar;
}
@keyframes pulse-bar {
  from {
    transform: scaleY(0.45);
  }
  to {
    transform: scaleY(1.15);
  }
}
.wave-actions,
.wave-start,
.wave-open {
  display: flex;
  align-items: center;
  gap: 10px;
}
.wave-actions {
  flex-wrap: wrap;
  margin-top: clamp(22px, 3cqw, 36px);
}
.wave-start,
.wave-open {
  justify-content: center;
  min-height: 46px;
  border-radius: 30px;
  padding-inline: clamp(14px, 2.2cqw, 32px);
  font-size: var(--text-callout);
  font-weight: 600;
}
.wave-start {
  background: var(--ink);
  color: var(--paper);
}
.wave-start:enabled:hover {
  transform: translateY(-2px);
}
.wave-start:disabled {
  opacity: 0.6;
}
.wave-open {
  background: color-mix(in srgb, var(--paper) 48%, transparent);
  border: 1px solid color-mix(in srgb, var(--ink) 14%, transparent);
}
.wave-open:hover {
  background: var(--paper);
}
@container (max-width: 720px) {
  .wave-copy {
    width: 50%;
    padding-left: 4cqw;
  }
  .wave-start,
  .wave-open {
    gap: 6px;
    padding-inline: 10px;
    min-height: 44px;
    font-size: var(--text-body);
  }
}
@container (max-width: 590px) {
  .wave-copy {
    grid-area: 2 / 1;
    width: 100%;
    padding: 0 12px 26px;
    text-align: center;
  }
  .wave-copy h1 {
    font-size: calc(clamp(34px, 11cqw, 48px) + var(--heading-step));
  }
  .wave-track,
  .wave-actions {
    justify-content: center;
  }
  .wave-track {
    font-size: var(--text-body);
    margin-top: 10px;
  }
}
@container (max-width: 310px) {
  .wave-actions {
    gap: 6px;
  }
  .wave-start,
  .wave-open {
    padding-inline: 8px;
  }
}
@media (prefers-contrast: more), (forced-colors: active) {
  .wave-copy {
    width: 100%;
    padding: 32px 5cqw;
  }
  .wave-track {
    color: var(--ink);
  }
}
@media (prefers-reduced-transparency: reduce) {
  .wave-open {
    background: var(--paper);
  }
}
</style>
