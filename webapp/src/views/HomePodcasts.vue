<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n'
import { browserPlayback, browserTrack, playInBrowser, toggleBrowser } from '../stores/browser'
import { hostState } from '../stores/hostState'
import { podcastTracks } from '../stores/library'
import { progress } from '../stores/podcastProgress'
import UiIcon from '../ui/UiIcon.vue'

const episode = computed(() => {
  const available = podcastTracks.value.filter((track) => track.path)
  const current = available.find(
    (track) => track.path === browserTrack.value?.path && !progress.get(track.path ?? '')?.played,
  )
  const recent = [...available]
    .filter((track) => track.path && progress.get(track.path)?.position && !progress.get(track.path)?.played)
    .sort((a, b) => (progress.get(b.path ?? '')?.updated ?? 0) - (progress.get(a.path ?? '')?.updated ?? 0))
  return (
    current ??
    recent[0] ??
    available
      .filter((track) => !progress.get(track.path ?? '')?.played)
      .sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0))[0]
  )
})
const saved = computed(() => (episode.value?.path ? progress.get(episode.value.path) : undefined))
const playing = computed(() => episode.value?.path === browserTrack.value?.path && browserPlayback.playing)
const suggestedShow = computed(
  () => hostState.podcastSubscriptions.find((show) => show.hasNewEpisodes) ?? hostState.podcastSubscriptions[0],
)

function play() {
  const track = episode.value
  if (!track?.path) return
  if (track.path === browserTrack.value?.path) toggleBrowser()
  else playInBrowser([track])
}
</script>

<template>
  <section class="ui-panel flex min-w-0 flex-col justify-between gap-14" :aria-label="t('podcasts')">
    <div class="flex items-center gap-10">
      <UiIcon name="karaoke" class="size-18 text-secondary" />
      <h2 class="text-title3 font-bold">{{ t('podcasts') }}</h2>
    </div>
    <div v-if="episode" class="min-w-0">
      <h3 class="line-clamp-2 text-callout font-semibold wrap-anywhere">{{ episode.title }}</h3>
      <p v-if="episode.artist" class="mt-4 truncate text-footnote text-muted">{{ episode.artist }}</p>
      <progress
        v-if="saved?.duration && saved.position"
        class="ui-progress mt-12"
        :aria-label="t('pc_resume')"
        :value="saved.position"
        :max="saved.duration"
      />
    </div>
    <RouterLink
      v-else-if="suggestedShow"
      :to="{ name: 'podcasts', query: { show: suggestedShow.feedUrl } }"
      class="block min-w-0 hover:underline"
    >
      <h3 class="line-clamp-2 text-callout font-semibold wrap-anywhere">{{ suggestedShow.title }}</h3>
      <p v-if="suggestedShow.author" class="mt-4 truncate text-footnote text-muted">{{ suggestedShow.author }}</p>
    </RouterLink>
    <p v-else class="max-w-300 text-footnote text-secondary">{{ t('pc_empty') }}</p>
    <div class="ui-toolbar">
      <button
        v-if="episode"
        type="button"
        class="ui-pill bg-strong text-strong-ink hover:bg-strong-hover"
        @click="play"
      >
        <UiIcon :name="playing ? 'pause' : 'play'" filled />
        {{ t(playing ? 'pause' : saved?.position ? 'pc_resume' : 'play') }}
      </button>
      <RouterLink to="/podcasts" class="ui-action">
        {{ t('pc_shows') }} <UiIcon name="arrow" class="size-14" />
      </RouterLink>
    </div>
  </section>
</template>
