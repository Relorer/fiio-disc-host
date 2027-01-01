<script setup lang="ts">
import { computed } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import TrackList from '../components/track/TrackList.vue'
import TrackListSkeleton from '../components/track/TrackListSkeleton.vue'
import { creditLabel } from '../domain/artist'
import { trackCredits } from '../domain/track'
import { t } from '../i18n'
import { activeProfileLabel, clapStats } from '../stores/clap'
import { coverFor } from '../stores/enrichment'
import { isLiked, toggleLike } from '../stores/hostState'
import { openTrackMenu, openTrackPanel } from '../stores/ui'
import { dislikeTrack, playableMusic, playTrack, skipNext, startWave, upcomingTracks } from '../stores/wavePlayback'
import UiIcon from '../ui/UiIcon.vue'
import UiIconButton from '../ui/UiIconButton.vue'
import UiPageHeading from '../ui/UiPageHeading.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import UiSkeleton from '../ui/UiSkeleton.vue'
import CollectionGate from './CollectionGate.vue'
import { artistRoute, trackAlbumRoute } from './captions'
import { trackColumnLabels } from './trackRows'
import WavePreferences from './WavePreferences.vue'
import { useWaveControls } from './useWaveControls'

const { waveActive, wavePlaying, waveTrack, waveCover, toggleWave } = useWaveControls()
// Before playback the first preview already has the featured slot.
const queue = computed(() => (waveActive.value ? upcomingTracks.value : upcomingTracks.value.slice(1)))
const header = computed(() => ({ ...trackColumnLabels.value, title: t('queue') }))
const credits = computed(() => {
  const track = waveTrack.value
  return track && trackCredits({ artist: track.artist && creditLabel(track.artist), album: track.album })
})

function next() {
  if (waveActive.value) skipNext()
  else if (queue.value[0]) playTrack(queue.value[0])
}
</script>

<template>
  <CollectionGate :count="playableMusic.length" :empty-text="t('wave_empty')">
    <template #heading="{ loading }">
      <UiPageHeading :title="t('my_wave')" :meta="loading ? null : t('track_count', { count: playableMusic.length })" />
    </template>
    <template #skeleton>
      <UiSkeleton class="mb-24 h-118 w-118 rounded-12 phone:size-76" />
      <TrackListSkeleton :rows="7" :header="header" heart="feedback" duration actions />
    </template>
    <section v-if="waveTrack" class="wave-feature" :aria-label="t('my_wave')">
      <div
        class="row-span-2 size-118 overflow-hidden rounded-12 bg-soft phone:row-span-1 phone:size-76"
        data-testid="wave-cover"
      >
        <Artwork :title="waveTrack.title" :cover="waveCover" />
      </div>
      <div class="flex min-w-0 items-center gap-8">
        <div class="min-w-0">
          <h2
            class="line-clamp-2 text-title2 font-bold tracking-heading wrap-anywhere phone:text-title3"
            :title="waveTrack.title"
          >
            {{ waveTrack.title }}
          </h2>
          <p v-if="credits" class="mt-5 truncate text-body text-muted" :title="credits">{{ credits }}</p>
        </div>
        <div v-if="waveTrack.path" class="ml-auto flex shrink-0">
          <UiIconButton
            icon="heart"
            :label="t(isLiked(waveTrack.path) ? 'remove_from_favorites' : 'add_to_favorites')"
            :pressed="isLiked(waveTrack.path)"
            fill
            @click="toggleLike(waveTrack.path)"
          />
          <UiIconButton icon="ban" :label="t('dislike')" @click="dislikeTrack(waveTrack.path, waveActive)" />
          <UiIconButton
            icon="more"
            :label="t('track_actions')"
            @click="(e: MouseEvent) => waveTrack && openTrackMenu(waveTrack, null, e.currentTarget as HTMLElement)"
          />
        </div>
      </div>
      <div class="ui-toolbar @container phone:col-span-2">
        <UiPillButton
          :icon="wavePlaying ? 'pause' : 'play'"
          :aria-label="t(wavePlaying ? 'pause' : waveActive ? 'play' : 'wave_start')"
          @click="toggleWave"
        >
          {{ t(wavePlaying ? 'pause' : 'listen') }}
        </UiPillButton>
        <button
          type="button"
          class="ui-action disabled:opacity-50 @max-[378px]:size-(--ui-control) @max-[378px]:p-0"
          :title="t('wave_next')"
          :disabled="!waveActive && !queue.length"
          @click="next"
        >
          <UiIcon name="next" class="size-15" /><span class="@max-[378px]:sr-only">{{ t('wave_next') }}</span>
        </button>
        <RouterLink
          to="/clap"
          class="ui-chip @max-[330px]:size-(--ui-control) @max-[330px]:p-0"
          :title="t('wave_mode')"
        >
          <UiIcon name="clap" class="size-15" />
          <span class="@max-[330px]:sr-only">{{
            clapStats.waveReady ? `CLAP · ${clapStats.indexed}` : t('wave_classic')
          }}</span>
          <span v-if="clapStats.waveReady" class="sr-only">{{ activeProfileLabel }}</span>
        </RouterLink>
        <UiIconButton v-if="waveActive" icon="refresh" :label="t('wave_restart')" @click="startWave" />
      </div>
    </section>
    <WavePreferences />
    <TrackList
      v-if="queue.length"
      :tracks="queue"
      :header="header"
      :play-label="t('play_label')"
      :open-label="t('open_track')"
      :menu-label="t('track_actions')"
      :cover-of="coverFor"
      :album-to="trackAlbumRoute"
      :artist-to="artistRoute"
      @play="(index) => queue[index] && playTrack(queue[index])"
      @open="(index, anchor) => queue[index] && openTrackPanel(queue[index], null, anchor)"
      @menu="(index, anchor) => queue[index] && openTrackMenu(queue[index], null, anchor)"
    >
      <template #feedback="{ track }">
        <UiIconButton
          icon="heart"
          small
          :label="t(isLiked(track.path) ? 'remove_from_favorites' : 'add_to_favorites')"
          :pressed="isLiked(track.path)"
          fill
          @click="toggleLike(track.path)"
        />
        <UiIconButton icon="ban" small :label="t('dislike')" @click="dislikeTrack(track.path, false)" />
      </template>
    </TrackList>
  </CollectionGate>
</template>

<style scoped>
.wave-feature {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 12px 20px;
  margin-bottom: 26px;
}
@media (max-width: 540px) {
  .wave-feature {
    gap: 16px 12px;
    margin-bottom: 20px;
  }
}
</style>
