<script setup lang="ts">
import UiProgress from '../ui/UiProgress.vue'
import { computed } from 'vue'
import { t } from '../i18n'
import { browserPlayback, browserTrack, playInBrowser, toggleBrowser } from '../stores/browser'
import { hostState } from '../stores/hostState'
import { podcastTracks } from '../stores/library'
import { progress } from '../stores/podcastProgress'
import UiIcon from '../ui/UiIcon.vue'

import PodcastCover from './PodcastCover.vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import { coverFor } from '../stores/enrichment'
import { normalizeShowKey, showNameFor } from './podcastNames'
import type { LibraryTrack } from '../domain/track'

const cards = computed(() => {
  const shows = new Map(hostState.podcastSubscriptions.map((show) => [normalizeShowKey(show.title), show]))
  const episodes = podcastTracks.value
    .filter((track) => track.path && !progress.get(track.path)?.played)
    .map((track) => {
      const title = showNameFor(track)
      const key = normalizeShowKey(title)
      const saved = progress.get(track.path ?? '')
      return { track, title, key, saved, show: shows.get(key), current: track.path === browserTrack.value?.path }
    })
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        (b.saved?.updated ?? 0) - (a.saved?.updated ?? 0) ||
        (b.track.addedAt ?? 0) - (a.track.addedAt ?? 0),
    )
  const unique = new Set<string>()
  const distinct = episodes.filter((item) => {
    if (unique.has(item.key)) return false
    unique.add(item.key)
    return true
  })
  const subscriptions = [...shows].filter(([key]) => !unique.has(key)).map(([, show]) => show)
  return { episodes: distinct.slice(0, 6), subscriptions: subscriptions.slice(0, 6) }
})

function play(track: LibraryTrack) {
  if (track.path === browserTrack.value?.path) toggleBrowser()
  else playInBrowser([track])
}
</script>

<template>
  <section v-if="cards.episodes.length || cards.subscriptions.length" class="min-w-0" :aria-label="t('podcasts')">
    <SectionHeading :title="t('podcasts')">
      <RouterLink to="/podcasts" class="flex items-center gap-6 text-footnote font-semibold hover:underline">
        {{ t('pc_shows') }} <UiIcon name="arrow" class="size-14" />
      </RouterLink>
    </SectionHeading>
    <div class="shows">
      <article
        v-for="{ track, title, show, saved, current } in cards.episodes"
        :key="track.path ?? track.title"
        class="show relative"
      >
        <span class="relative block">
          <PodcastCover :title="title" :url="show?.imageUrl ?? ''" :cover="coverFor(track)" />
          <span class="absolute right-8 bottom-8 grid size-32 place-items-center rounded-full bg-black/70 text-white">
            <UiIcon :name="current && browserPlayback.playing ? 'pause' : 'play'" class="size-14" filled />
          </span>
          <UiProgress
            v-if="saved?.duration && saved.position"
            class="absolute inset-x-0 bottom-0"
            :label="t('pc_resume')"
            :value="saved.position"
            :max="saved.duration"
          />
        </span>
        <h3 class="mt-10 line-clamp-2 text-body font-bold">{{ track.title }}</h3>
        <span class="mt-4 block truncate text-footnote text-muted">{{ title }}</span>
        <button
          type="button"
          class="absolute inset-0 size-full"
          :aria-label="
            t(current && browserPlayback.playing ? 'pause' : saved?.position ? 'pc_resume' : 'play') + ' ' + track.title
          "
          @click="play(track)"
        />
      </article>
      <RouterLink
        v-for="show in cards.subscriptions"
        :key="show.feedUrl"
        class="show"
        :to="{ name: 'podcasts', query: { show: show.feedUrl } }"
      >
        <PodcastCover :title="show.title" :url="show.imageUrl" />
        <strong class="mt-10 line-clamp-2 text-body">{{ show.title }}</strong>
        <span class="mt-4 block truncate text-footnote text-muted">{{ show.author }}</span>
      </RouterLink>
    </div>
  </section>
</template>

<style scoped>
.shows {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: clamp(132px, calc((100% - 64px) / 5), 210px);
  align-items: start;
  gap: 16px;
  overflow-x: auto;
  scroll-snap-type: x proximity;
  scrollbar-width: thin;
  padding: 4px 2px 10px;
}
.show {
  min-width: 0;
  padding: 0;
  text-align: left;
  scroll-snap-align: start;
  overflow-wrap: anywhere;
}
.show:hover h3,
.show:hover strong {
  text-decoration: underline;
}
</style>
