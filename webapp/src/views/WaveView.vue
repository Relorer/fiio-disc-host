<script setup lang="ts">
/**
 * My Wave — infinite dynamic radio stream over the music library
 * (podcasts and disliked tracks are automatically excluded).
 *
 * Scoring algorithm for the next track:
 *  - Strongly penalises recently played tracks
 *  - Penalises repeating the same artist or album back-to-back
 *  - Boosts liked tracks
 *  - Boosts tracks matching the current track's genre (smooth mood flow)
 *  - Picks with weighted randomness among the top candidates
 *
 * Registers an infinite wave provider with stores/browser.ts so the queue
 * keeps topping itself up forever as playback approaches the end.
 */
import { computed } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import WaveMotion from '../components/home/WaveMotion.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { formatDuration } from '../domain/track'
import { activeProfileLabel, clapStats } from '../stores/clap'
import { coverFor } from '../stores/enrichment'
import { isLiked, toggleLike } from '../stores/hostState'
import { openTrackMenu } from '../stores/ui'
import {
  current,
  dislikeTrack,
  playableMusic,
  playTrack,
  prepareWave,
  refreshPreview,
  skipNext,
  startWave,
  upcomingTracks,
} from '../stores/wavePlayback'
import UiIconButton from '../ui/UiIconButton.vue'
import { t } from '../i18n'
import UiIcon from '../ui/UiIcon.vue'

prepareWave()
const currentCover = computed(() => (current.value ? coverFor(current.value) : null))
</script>

<template>
  <ViewHeading eyebrow="INFINITE STREAM" title="My Wave" :meta="`${playableMusic.length} tracks`" />

  <section class="ui-hero">
    <WaveMotion />
    <Artwork
      v-if="currentCover"
      aria-hidden="true"
      :title="current?.title ?? ''"
      :cover="currentCover"
      class="ui-hero-art opacity-70"
    />
    <div class="flex w-full flex-wrap items-center gap-20">
      <div
        class="relative size-118 shrink-0 overflow-hidden rounded-18 border border-white/15 bg-white/10 phone:size-84"
      >
        <Artwork v-if="current" :title="current.title" :cover="currentCover" class="size-full" />
        <div v-else class="grid size-full place-items-center bg-white/10">
          <UiIcon name="visualizer" class="size-44 text-white" />
        </div>
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-8">
          <div
            class="inline-flex items-center gap-7 rounded-full border border-white/18 bg-white/10 px-10 py-3 text-[11px] font-semibold tracking-wider text-white/85 uppercase"
          >
            <span class="size-6 rounded-full bg-(--ui-hero-accent)" aria-hidden="true" />
            <span>My Wave · Infinite</span>
          </div>
          <RouterLink
            to="/clap"
            class="inline-flex items-center gap-6 rounded-full border border-white/18 bg-white/10 px-10 py-3 text-[11px] font-semibold tracking-wider text-white/85 uppercase hover:bg-white/20"
            :title="
              clapStats.waveReady
                ? `Powered by local CLAP audio embeddings (${activeProfileLabel})`
                : 'Click to open CLAP indexing'
            "
          >
            <UiIcon name="clap" class="size-12" />
            <span>{{ clapStats.waveReady ? `CLAP · ${clapStats.indexed}` : 'Classic mode' }}</span>
          </RouterLink>
        </div>
        <p
          class="mt-10 mb-0 truncate pb-[0.15em] text-[clamp(26px,3.2vw,38px)] leading-[1.12] font-bold tracking-heading"
        >
          {{ current ? current.title : 'Catch your vibe' }}
        </p>
        <p class="mt-0 mb-0 truncate text-body text-white/72">
          {{
            current
              ? [current.artist, current.album].filter(Boolean).join(' · ') || 'Unknown artist'
              : 'Endless smart radio that avoids repeats, boosts your likes, and flows smoothly by genre.'
          }}
        </p>

        <div class="mt-20 flex flex-wrap items-center gap-10">
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="ui-pill bg-(--ui-hero-text) text-[#30362a] hover:enabled:bg-white disabled:opacity-40"
            @click="startWave"
          >
            <UiIcon name="play" filled class="size-16" />
            <span>{{ current ? 'Restart wave' : 'Start My Wave' }}</span>
          </button>
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="ui-pill border border-white/20 bg-white/10 text-white hover:bg-white/20 disabled:opacity-40"
            @click="skipNext"
          >
            <UiIcon name="next" class="size-16" />
            <span>Next</span>
          </button>
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="ui-pill border border-white/20 bg-white/10 text-white hover:bg-white/20 disabled:opacity-40"
            @click="refreshPreview"
          >
            <UiIcon name="shuffle" class="size-16" />
            <span>Refresh</span>
          </button>
          <button
            v-if="current?.path"
            type="button"
            class="ui-pill border border-white/20 bg-white/10 hover:bg-white/20"
            :class="isLiked(current.path) ? 'text-[#ff758f]' : 'text-white'"
            @click="toggleLike(current.path)"
          >
            <UiIcon name="heart" :filled="isLiked(current.path)" class="size-16" />
            <span>{{ isLiked(current.path) ? 'Liked' : 'Like' }}</span>
          </button>
          <button
            v-if="current?.path"
            type="button"
            class="ui-pill border border-white/20 bg-white/10 text-white/85 hover:bg-white/20"
            @click="dislikeTrack(current.path, true)"
          >
            <UiIcon name="ban" class="size-16" />
            <span>Dislike</span>
          </button>
        </div>
      </div>
    </div>
  </section>

  <!-- Immediate preview of the first tracks in the wave -->
  <section v-if="upcomingTracks.length" class="mt-24">
    <div class="mb-12 flex flex-wrap items-baseline justify-between gap-6">
      <h2 class="m-0 text-title3 font-bold tracking-heading">Up next in your wave</h2>
      <span class="text-footnote text-muted">Endless auto-queue</span>
    </div>
    <ol class="@container m-0 min-w-0 list-none p-0">
      <li
        v-for="(item, idx) in upcomingTracks"
        :key="`${item.path ?? idx}-${idx}`"
        class="ui-media-row flex min-w-0 items-center rounded-12 px-10 py-8 @max-[400px]:gap-4 @max-[400px]:px-4"
      >
        <button
          type="button"
          class="group flex min-w-0 flex-1 items-center gap-12 text-left @max-[400px]:gap-8"
          :aria-label="`${t('play')} ${item.title}`"
          @click="playTrack(item)"
        >
          <span class="relative size-44 shrink-0 overflow-hidden rounded-8 bg-soft">
            <Artwork :title="item.title" :cover="coverFor(item)" />
            <span
              class="absolute inset-0 grid place-items-center bg-black/45 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100"
            >
              <UiIcon name="play" filled class="size-16" />
            </span>
          </span>
          <span class="min-w-0 flex-1">
            <span class="block truncate text-body font-medium" :title="item.title">{{ item.title }}</span>
            <span class="mt-3 flex items-baseline gap-6 text-caption text-muted">
              <span class="truncate">{{
                [item.artist, item.album].filter(Boolean).join(' · ') || 'Unknown artist'
              }}</span>
              <span class="shrink-0 tabular-nums @min-[401px]:hidden">{{ formatDuration(item.durationMs) }}</span>
            </span>
          </span>
        </button>
        <span class="shrink-0 text-right text-footnote text-muted tabular-nums @max-[401px]:hidden">{{
          formatDuration(item.durationMs) ?? '--:--'
        }}</span>
        <div v-if="item.path" class="flex shrink-0 items-center">
          <UiIconButton
            icon="heart"
            :label="isLiked(item.path) ? 'Unlike' : 'Like'"
            :pressed="isLiked(item.path)"
            fill
            @click="toggleLike(item.path)"
          />
          <UiIconButton icon="ban" :label="t('dislike')" @click="dislikeTrack(item.path, false)" />
          <UiIconButton
            icon="more"
            :label="t('track_actions')"
            @click="(e: MouseEvent) => openTrackMenu(item, null, e.currentTarget as HTMLElement)"
          />
        </div>
      </li>
    </ol>
  </section>
</template>
