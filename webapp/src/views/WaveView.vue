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
import { computed, onUnmounted, ref, watch } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { clapSimilarityToWeight } from '../domain/clap'
import { formatDuration, type LibraryTrack } from '../domain/track'
import {
  browserCanPlay,
  browserIsWave,
  browserPlayback,
  browserTrack,
  playInBrowser,
  rebuildWaveAhead,
  setBrowserWaveFeedback,
  setBrowserWaveProvider,
  type WaveFeedback,
} from '../stores/browser'
import { activeProfileLabel, clapStats, createWaveScorer, hydrateClapIndex } from '../stores/clap'
import { coverFor } from '../stores/enrichment'
import { dislikedSet, hostState, isLiked, likedSet, toggleDislike, toggleLike } from '../stores/hostState'
import { tracks } from '../stores/library'
import { openTrackMenu } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'

void hydrateClapIndex()

const recentPaths = ref<string[]>([])
const lastTrack = ref<LibraryTrack | null>(null)
const previewWave = ref<LibraryTrack[]>([])

// Dynamic session taste state (mirrors musik's live radio feedback on skip / finish).
const positiveSignals = ref<Map<string, number>>(new Map())
const negativeSignals = ref<Map<string, number>>(new Map())
const positiveGenres = ref<Map<string, number>>(new Map())
const negativeGenres = ref<Map<string, number>>(new Map())
const positiveArtists = ref<Map<string, number>>(new Map())
const negativeArtists = ref<Map<string, number>>(new Map())
const feedbackRevision = ref(0)

const waveScore = computed(() => {
  void feedbackRevision.value
  return clapStats.value.waveReady
    ? createWaveScorer(likedSet.value, { positive: positiveSignals.value, negative: negativeSignals.value })
    : null
})
const playableMusic = computed(() => {
  const supported = new Map<string, boolean>()
  return tracks.value.filter(({ path }) => {
    if (!path || dislikedSet.value.has(path)) return false
    const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
    if (!supported.has(ext)) supported.set(ext, browserCanPlay(path))
    return supported.get(ext)
  })
})
const current = computed(() => {
  const path = browserTrack.value?.path
  return path ? (playableMusic.value.find((t) => t.path === path) ?? lastTrack.value) : lastTrack.value
})
const currentCover = computed(() => (current.value ? coverFor(current.value) : null))

function pickNext(seedTrack: LibraryTrack | null, exclude: ReadonlySet<string> = new Set()): LibraryTrack | null {
  const all = playableMusic.value
  if (!all.length) return null
  const fresh = all.filter((t) => t.path && !exclude.has(t.path))
  const pool = fresh.length ? fresh : all
  if (pool.length === 1) return pool[0] ?? null

  const recentSet = new Set(recentPaths.value.slice(0, Math.min(20, Math.floor(pool.length / 2))))
  const seedGenre = (seedTrack?.genre ?? '').trim().toLowerCase()
  const seedArtist = (seedTrack?.artist ?? '').trim().toLowerCase()
  const seedAlbum = (seedTrack?.album ?? '').trim().toLowerCase()

  const score = waveScore.value
  const seedPath = seedTrack?.path ?? null
  const liked = likedSet.value
  const statsByPath = hostState.listeningStats?.byPath
  const nowMs = Date.now()
  const HOUR_MS = 3_600_000

  // Only the best twelve participate in the draw. Avoid sorting the whole card.
  const top: { track: LibraryTrack; weight: number }[] = []
  for (const track of pool) {
    let weight = 10
    const path = track.path ?? ''
    if (recentSet.has(path)) {
      weight *= 0.08
    } else if (path && statsByPath) {
      const lastPlayedAt = statsByPath[path]?.lastPlayedAt ?? 0
      if (lastPlayedAt > 0) {
        const ageMs = nowMs - lastPlayedAt
        if (ageMs < 6 * HOUR_MS) weight *= 0.05
        else if (ageMs < 24 * HOUR_MS) weight *= 0.15
        else if (ageMs < 72 * HOUR_MS) weight *= 0.45
      }
    }
    const artist = (track.artist ?? '').trim().toLowerCase()
    const album = (track.album ?? '').trim().toLowerCase()
    const genre = (track.genre ?? '').trim().toLowerCase()
    if (seedArtist && artist === seedArtist) weight *= 0.25
    if (seedAlbum && album === seedAlbum) weight *= 0.2

    const sim = score && path ? score(path, seedPath) : null
    if (sim !== null) {
      // CLAP audio similarity drives the mood flow; genre gives a gentle nudge.
      weight *= clapSimilarityToWeight(sim)
      if (seedGenre && genre === seedGenre) weight *= 1.15
    } else if (seedGenre && genre === seedGenre) {
      // Classic fallback when CLAP isn't indexed enough yet.
      weight *= 1.8
    }

    if (path && liked.has(path)) weight *= 1.6
    // Apply live session feedback from skips and long listens / finishes.
    const posG = genre ? (positiveGenres.value.get(genre) ?? 0) : 0
    const negG = genre ? (negativeGenres.value.get(genre) ?? 0) : 0
    const posA = artist ? (positiveArtists.value.get(artist) ?? 0) : 0
    const negA = artist ? (negativeArtists.value.get(artist) ?? 0) : 0
    if (posG > 0) weight *= 1 + Math.min(0.8, posG * 0.25)
    if (negG > 0) weight *= Math.max(0.2, 1 - Math.min(0.8, negG * 0.3))
    if (posA > 0) weight *= 1 + Math.min(0.5, posA * 0.2)
    if (negA > 0) weight *= Math.max(0.25, 1 - Math.min(0.75, negA * 0.35))
    if (path && negativeSignals.value.has(path)) weight *= 0.05
    weight *= 0.7 + Math.random() * 0.6
    if (top.length === 12 && weight <= (top[11]?.weight ?? 0)) continue
    const index = top.findIndex((entry) => weight > entry.weight)
    top.splice(index < 0 ? top.length : index, 0, { track, weight })
    if (top.length > 12) top.pop()
  }
  const total = top.reduce((sum, item) => sum + item.weight, 0)
  let roll = Math.random() * total
  for (const item of top) {
    roll -= item.weight
    if (roll <= 0) return item.track
  }
  return top[0]?.track ?? null
}

// Yield between picks so the USB worker can service audio ranges and keepalives.
let previewTimer: ReturnType<typeof setTimeout> | undefined
onUnmounted(() => clearTimeout(previewTimer))
function refreshPreview(): void {
  clearTimeout(previewTimer)
  previewWave.value = []
  const used = new Set<string>(current.value?.path ? [current.value.path] : [])
  function append() {
    const next = pickNext(previewWave.value.at(-1) ?? current.value, used)
    if (!next?.path) return
    used.add(next.path)
    previewWave.value.push(next)
    if (previewWave.value.length < Math.min(8, playableMusic.value.length))
      previewTimer = setTimeout(append, 0)
  }
  append()
}

watch(
  playableMusic,
  (list) => {
    // Immediately prune any newly disliked track from the preview list.
    previewWave.value = previewWave.value.filter((t) => t.path && !dislikedSet.value.has(t.path))
    if (list.length && !previewWave.value.length) refreshPreview()
    // Re-attach infinite provider after a page reload if the restored queue was My Wave.
    if (list.length && browserIsWave()) installInfiniteProvider()
  },
  { immediate: true },
)

const upcomingTracks = computed<LibraryTrack[]>(() => {
  // When the browser queue is active on the wave, show the next queued items (excluding disliked).
  if (browserPlayback.queue.length && browserPlayback.index >= 0 && current.value) {
    const ahead = browserPlayback.queue
      .slice(browserPlayback.index + 1, browserPlayback.index + 16)
      .filter((item) => item.path && !dislikedSet.value.has(item.path))
      .slice(0, 8)
      .map((item) => (item.path ? playableMusic.value.find((t) => t.path === item.path) : undefined))
      .filter((t): t is LibraryTrack => Boolean(t))
    if (ahead.length) return ahead
  }
  return previewWave.value.filter((t) => t.path && !dislikedSet.value.has(t.path))
})

function recordWaveSignal(feedback: WaveFeedback): void {
  const track = playableMusic.value.find((t) => t.path === feedback.path)
  const genre = (track?.genre ?? '').trim().toLowerCase()
  const artist = (track?.artist ?? '').trim().toLowerCase()
  if (feedback.outcome === 'early_skip') {
    const strength = Math.max(0.35, 1 - feedback.ratio)
    negativeSignals.value.set(feedback.path, Math.min(1.5, (negativeSignals.value.get(feedback.path) ?? 0) + strength))
    if (genre) negativeGenres.value.set(genre, (negativeGenres.value.get(genre) ?? 0) + strength)
    if (artist) negativeArtists.value.set(artist, (negativeArtists.value.get(artist) ?? 0) + strength)
    feedbackRevision.value++
    rebuildWaveAhead()
    refreshPreview()
  } else if (feedback.outcome === 'finished') {
    const strength = Math.max(0.6, feedback.ratio || 1)
    positiveSignals.value.set(feedback.path, Math.min(1.5, (positiveSignals.value.get(feedback.path) ?? 0) + strength))
    if (genre) positiveGenres.value.set(genre, (positiveGenres.value.get(genre) ?? 0) + strength)
    if (artist) positiveArtists.value.set(artist, (positiveArtists.value.get(artist) ?? 0) + strength)
    feedbackRevision.value++
    rebuildWaveAhead()
  }
}

function installInfiniteProvider(): void {
  setBrowserWaveFeedback(recordWaveSignal)
  setBrowserWaveProvider((tail, existingPaths) => {
    const seed = playableMusic.value.find((t) => t.path === tail?.path) ?? lastTrack.value
    const next = pickNext(seed, existingPaths)
    if (next?.path)
      recentPaths.value = [next.path, ...recentPaths.value.filter((p) => p !== next.path)].slice(0, 50)
    return next
  })
}

function startWave(): void {
  const first = previewWave.value[0] ?? pickNext(current.value)
  if (!first) return
  playTrack(first)
}

function playTrack(track: LibraryTrack): void {
  if (!track.path) return
  lastTrack.value = track
  recentPaths.value = [track.path, ...recentPaths.value.filter((p) => p !== track.path)].slice(0, 50)
  clearTimeout(previewTimer)
  // Start inside the click, reusing any already prepared successors.
  const preview = previewWave.value.some((item) => item.path === track.path) ? previewWave.value : upcomingTracks.value
  const index = preview.findIndex((item) => item.path === track.path)
  const queue = [track, ...(index < 0 ? [] : preview.slice(index + 1))]
  installInfiniteProvider()
  playInBrowser(queue, 0, null, { keepWave: true })
  previewWave.value = []
}

function skipNext(): void {
  const prev = current.value
  const duration = browserPlayback.lengthMs
  const heard = browserPlayback.position
  const ratio = duration && duration > 0 ? Math.max(0, Math.min(1, heard / duration)) : 0
  if (prev?.path) {
    if (heard < 20_000 || (ratio < 0.3 && heard < 45_000)) {
      const strength = Math.max(0.35, 1 - ratio)
      negativeSignals.value.set(prev.path, Math.min(1.5, (negativeSignals.value.get(prev.path) ?? 0) + strength))
      const g = (prev.genre ?? '').trim().toLowerCase()
      const a = (prev.artist ?? '').trim().toLowerCase()
      if (g) negativeGenres.value.set(g, (negativeGenres.value.get(g) ?? 0) + strength)
      if (a) negativeArtists.value.set(a, (negativeArtists.value.get(a) ?? 0) + strength)
      feedbackRevision.value++
    } else if (ratio >= 0.85) {
      const strength = Math.max(0.6, ratio || 1)
      positiveSignals.value.set(prev.path, Math.min(1.5, (positiveSignals.value.get(prev.path) ?? 0) + strength))
      const g = (prev.genre ?? '').trim().toLowerCase()
      const a = (prev.artist ?? '').trim().toLowerCase()
      if (g) positiveGenres.value.set(g, (positiveGenres.value.get(g) ?? 0) + strength)
      if (a) positiveArtists.value.set(a, (positiveArtists.value.get(a) ?? 0) + strength)
      feedbackRevision.value++
    }
  }
  const next = pickNext(prev, prev?.path ? new Set([prev.path]) : new Set())
  if (next) playTrack(next)
}

async function dislikeTrack(path: string | null | undefined, isCurrent: boolean): Promise<void> {
  if (!path) return
  const added = await toggleDislike(path)
  if (added) {
    previewWave.value = previewWave.value.filter((t) => t.path !== path)
    if (isCurrent) skipNext()
    else if (previewWave.value.length < 6) refreshPreview()
  }
}
</script>

<template>
  <ViewHeading eyebrow="INFINITE STREAM" title="My Wave" :meta="`${playableMusic.length} tracks`" />

  <!-- Sleek shadowless editorial aurora hero -->
  <section
    class="relative overflow-hidden rounded-24 border border-white/15 p-32 text-white phone:p-20"
    style="
      background:
        radial-gradient(ellipse 65% 85% at 12% 15%, rgba(99, 102, 241, 0.55), transparent 62%),
        radial-gradient(ellipse 55% 75% at 88% 20%, rgba(244, 63, 94, 0.42), transparent 58%),
        radial-gradient(ellipse 60% 70% at 58% 95%, rgba(14, 165, 233, 0.36), transparent 60%),
        linear-gradient(145deg, #0f172a 0%, #17142b 52%, #0c1f35 100%);
    "
  >
    <!-- Soft ambient cover wash -->
    <div
      v-if="currentCover"
      aria-hidden="true"
      class="pointer-events-none absolute -inset-24 scale-115 opacity-28 blur-3xl saturate-150"
    >
      <Artwork :title="current?.title ?? ''" :cover="currentCover" class="size-full" />
    </div>
    <!-- Subtle concentric sound rings on the right -->
    <div aria-hidden="true" class="pointer-events-none absolute -top-60 -right-60 size-320 rounded-full border border-white/10" />
    <div aria-hidden="true" class="pointer-events-none absolute -top-110 -right-110 size-420 rounded-full border border-white/6" />

    <div class="relative z-10 flex flex-wrap items-center gap-26">
      <div class="relative size-118 shrink-0 overflow-hidden rounded-18 border border-white/15 bg-white/10 phone:size-84">
        <Artwork v-if="current" :title="current.title" :cover="currentCover" class="size-full" />
        <div
          v-else
          class="grid size-full place-items-center bg-linear-to-br from-[#6366f1] via-[#ec4899] to-[#38bdf8]"
        >
          <UiIcon name="visualizer" class="size-44 text-white" />
        </div>
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-8">
          <div class="inline-flex items-center gap-7 rounded-full border border-white/18 bg-white/10 px-10 py-3 text-[11px] font-semibold tracking-wider text-white/85 uppercase backdrop-blur-md">
            <span class="size-6 rounded-full bg-[#38bdf8]" aria-hidden="true" />
            <span>My Wave · Infinite</span>
          </div>
          <RouterLink
            to="/clap"
            class="inline-flex items-center gap-6 rounded-full border border-white/18 bg-white/10 px-10 py-3 text-[11px] font-semibold tracking-wider text-white/85 uppercase backdrop-blur-md hover:bg-white/20"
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
        <p class="mt-10 mb-0 truncate text-[clamp(26px,3.2vw,38px)] leading-[1.12] font-bold tracking-heading">
          {{ current ? current.title : 'Catch your vibe' }}
        </p>
        <p class="mt-6 mb-0 truncate text-body text-white/72">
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
            class="inline-flex items-center gap-8 rounded-full bg-white px-22 py-10 text-body font-semibold text-[#0f172a] transition-transform hover:scale-[1.03] disabled:opacity-40"
            @click="startWave"
          >
            <UiIcon name="play" filled class="size-16" />
            <span>{{ current ? 'Restart wave' : 'Start My Wave' }}</span>
          </button>
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="inline-flex items-center gap-8 rounded-full border border-white/20 bg-white/10 px-16 py-9 text-body text-white backdrop-blur-md hover:bg-white/20 disabled:opacity-40"
            @click="skipNext"
          >
            <UiIcon name="next" class="size-16" />
            <span>Next</span>
          </button>
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="inline-flex items-center gap-8 rounded-full border border-white/20 bg-white/10 px-16 py-9 text-body text-white backdrop-blur-md hover:bg-white/20 disabled:opacity-40"
            @click="refreshPreview"
          >
            <UiIcon name="shuffle" class="size-16" />
            <span>Refresh</span>
          </button>
          <button
            v-if="current?.path"
            type="button"
            class="inline-flex items-center gap-8 rounded-full border border-white/20 bg-white/10 px-14 py-9 text-body backdrop-blur-md hover:bg-white/20"
            :class="isLiked(current.path) ? 'text-[#ff758f]' : 'text-white'"
            @click="toggleLike(current.path)"
          >
            <UiIcon name="heart" :filled="isLiked(current.path)" class="size-16" />
            <span>{{ isLiked(current.path) ? 'Liked' : 'Like' }}</span>
          </button>
          <button
            v-if="current?.path"
            type="button"
            class="inline-flex items-center gap-8 rounded-full border border-white/20 bg-white/10 px-14 py-9 text-body text-white/85 backdrop-blur-md hover:bg-white/20"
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
    <div class="mb-12 flex items-center justify-between">
      <h2 class="m-0 text-title3 font-bold tracking-heading">Up next in your wave</h2>
      <span class="text-footnote text-muted">Endless auto-queue</span>
    </div>

    <div class="divide-y divide-line overflow-hidden rounded-14 border border-line bg-raised">
      <div
        v-for="(item, idx) in upcomingTracks"
        :key="`${item.path ?? idx}-${idx}`"
        class="flex items-center gap-12 px-14 py-10 hover:bg-soft"
      >
        <div class="size-42 shrink-0 overflow-hidden rounded-8 bg-soft">
          <Artwork :title="item.title" :cover="coverFor(item)" />
        </div>
        <button
          type="button"
          class="grid size-32 shrink-0 place-items-center rounded-full bg-soft text-ink hover:bg-accent hover:text-white"
          :aria-label="`Play ${item.title}`"
          @click="playTrack(item)"
        >
          <UiIcon name="play" filled class="size-14 translate-x-1" />
        </button>
        <div class="min-w-0 flex-1">
          <p class="m-0 truncate text-body font-medium">{{ item.title }}</p>
          <p class="m-0 truncate text-caption text-muted">
            {{ [item.artist, item.album].filter(Boolean).join(' · ') || 'Unknown artist' }}
          </p>
        </div>
        <button
          v-if="item.path"
          type="button"
          class="grid size-30 shrink-0 place-items-center rounded-full hover:bg-hover"
          :class="isLiked(item.path) ? 'text-accent' : 'text-muted'"
          :aria-label="isLiked(item.path) ? 'Unlike' : 'Like'"
          @click="toggleLike(item.path)"
        >
          <UiIcon name="heart" :filled="isLiked(item.path)" class="size-16" />
        </button>
        <button
          v-if="item.path"
          type="button"
          class="grid size-30 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-accent"
          aria-label="Dislike"
          title="Add to Disliked playlist"
          @click="dislikeTrack(item.path, false)"
        >
          <UiIcon name="ban" class="size-15" />
        </button>
        <button
          v-if="item.path"
          type="button"
          class="grid size-30 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
          aria-label="Track actions"
          @click="(e) => openTrackMenu(item, null, e.currentTarget as HTMLElement)"
        >
          <UiIcon name="more" class="size-16" />
        </button>
        <span class="w-44 shrink-0 text-right text-footnote text-muted tabular-nums">
          {{ formatDuration(item.durationMs) ?? '--:--' }}
        </span>
      </div>
    </div>
  </section>
</template>
