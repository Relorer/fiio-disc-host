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
import { computed, ref, watch } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { formatDuration, type LibraryTrack } from '../domain/track'
import { findAndSaveCover, findAndSaveLyrics } from '../cardmode/mediaSync'
import { browserPlayback, browserTrack, playInBrowser, setBrowserWaveProvider } from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import { isDisliked, isLiked, likedSet, toggleDislike, toggleLike } from '../stores/hostState'
import { tracks } from '../stores/library'
import { toast } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'

const recentPaths = ref<string[]>([])
const lastTrack = ref<LibraryTrack | null>(null)
const fetchingMeta = ref(false)
const metaNote = ref('')
const previewWave = ref<LibraryTrack[]>([])

const playableMusic = computed(() => tracks.value.filter((t) => Boolean(t.path) && !isDisliked(t.path)))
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

  const scored = pool.map((track) => {
    let weight = 10
    const path = track.path ?? ''
    if (recentSet.has(path)) weight *= 0.08
    const artist = (track.artist ?? '').trim().toLowerCase()
    const album = (track.album ?? '').trim().toLowerCase()
    const genre = (track.genre ?? '').trim().toLowerCase()
    if (seedArtist && artist === seedArtist) weight *= 0.25
    if (seedAlbum && album === seedAlbum) weight *= 0.2
    if (seedGenre && genre === seedGenre) weight *= 1.8
    if (path && likedSet.value.has(path)) weight *= 1.6
    weight *= 0.7 + Math.random() * 0.6
    return { track, weight }
  })

  scored.sort((a, b) => b.weight - a.weight)
  const top = scored.slice(0, Math.min(12, scored.length))
  const total = top.reduce((sum, item) => sum + item.weight, 0)
  let roll = Math.random() * total
  for (const item of top) {
    roll -= item.weight
    if (roll <= 0) return item.track
  }
  return top[0]?.track ?? null
}

function generateBatch(
  seed: LibraryTrack | null,
  exclude: ReadonlySet<string>,
  count: number,
): LibraryTrack[] {
  const result: LibraryTrack[] = []
  const used = new Set(exclude)
  let prev = seed
  const max = Math.min(count, Math.max(1, playableMusic.value.length))
  for (let i = 0; i < max; ++i) {
    const candidate = pickNext(prev, used)
    if (!candidate?.path) break
    used.add(candidate.path)
    result.push(candidate)
    prev = candidate
  }
  return result
}

function refreshPreview(): void {
  if (!playableMusic.value.length) {
    previewWave.value = []
    return
  }
  const exclude = new Set<string>(current.value?.path ? [current.value.path] : [])
  previewWave.value = generateBatch(current.value, exclude, 8)
}

watch(
  playableMusic,
  (list) => {
    if (list.length && !previewWave.value.length) refreshPreview()
  },
  { immediate: true },
)

const upcomingTracks = computed<LibraryTrack[]>(() => {
  // When the browser queue is active on the wave, show the next queued items.
  if (browserPlayback.queue.length && browserPlayback.index >= 0 && current.value) {
    const ahead = browserPlayback.queue
      .slice(browserPlayback.index + 1, browserPlayback.index + 9)
      .map((item) => (item.path ? playableMusic.value.find((t) => t.path === item.path) : undefined))
      .filter((t): t is LibraryTrack => Boolean(t))
    if (ahead.length) return ahead
  }
  return previewWave.value
})

function installInfiniteProvider(): void {
  setBrowserWaveProvider((curr, existingPaths, count) => {
    const seed = curr?.path ? (playableMusic.value.find((t) => t.path === curr.path) ?? lastTrack.value) : lastTrack.value
    const batch = generateBatch(seed, existingPaths, count)
    // Remember recently appended tracks to avoid immediate repeats.
    for (const item of batch) {
      if (item.path) recentPaths.value = [item.path, ...recentPaths.value.filter((p) => p !== item.path)].slice(0, 50)
    }
    return batch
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
  const exclude = new Set<string>([track.path])
  const queue: LibraryTrack[] = [track, ...generateBatch(track, exclude, 11)]
  installInfiniteProvider()
  playInBrowser(queue, 0, null, { keepWave: true })
  refreshPreview()
}

function skipNext(): void {
  const next = upcomingTracks.value[0] ?? pickNext(current.value)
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

async function fetchMissingMedia(): Promise<void> {
  const track = current.value
  if (!track?.path || fetchingMeta.value) return
  fetchingMeta.value = true
  metaNote.value = 'Searching lyrics and cover…'
  try {
    const [lyr, cov] = await Promise.all([
      findAndSaveLyrics({
        path: track.path,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
      }),
      findAndSaveCover({
        path: track.path,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
      }),
    ])
    const parts: string[] = []
    if (lyr) parts.push(lyr.saved ? 'Lyrics saved (.lrc)' : 'Lyrics found')
    if (cov) parts.push(cov.saved ? 'Cover saved' : 'Cover found')
    metaNote.value = parts.length ? parts.join(' · ') : 'Nothing new found online'
    if (parts.length) toast('lyrics_saved')
  } finally {
    fetchingMeta.value = false
  }
}
</script>

<template>
  <ViewHeading eyebrow="INFINITE STREAM" title="My Wave" :meta="`${playableMusic.length} tracks`" />

  <!-- Colorful animated-feel gradient hero banner -->
  <section
    class="relative overflow-hidden rounded-22 border border-white/12 p-28 text-white shadow-[0_20px_50px_rgba(0,0,0,0.28)] phone:p-18"
    style="
      background:
        radial-gradient(circle at 15% 20%, rgba(255, 92, 122, 0.72), transparent 52%),
        radial-gradient(circle at 82% 18%, rgba(114, 92, 255, 0.65), transparent 50%),
        radial-gradient(circle at 60% 90%, rgba(0, 198, 255, 0.45), transparent 55%),
        linear-gradient(135deg, #1b1332 0%, #2a1738 45%, #12233d 100%);
    "
  >
    <!-- Soft cover wash behind hero content -->
    <div
      v-if="currentCover"
      aria-hidden="true"
      class="pointer-events-none absolute -inset-24 scale-115 opacity-30 blur-3xl saturate-150"
    >
      <Artwork :title="current?.title ?? ''" :cover="currentCover" class="size-full" />
    </div>

    <div class="relative z-10 flex flex-wrap items-center gap-22">
      <div class="relative size-112 shrink-0 overflow-hidden rounded-16 bg-white/10 shadow-[0_14px_34px_rgba(0,0,0,0.45)] phone:size-84">
        <Artwork v-if="current" :title="current.title" :cover="currentCover" class="size-full" />
        <div
          v-else
          class="grid size-full place-items-center bg-linear-to-br from-[#ff5c7a] via-[#9c5bff] to-[#2bc5ff]"
        >
          <UiIcon name="shuffle" class="size-42 text-white drop-shadow" />
        </div>
      </div>

      <div class="min-w-0 flex-1">
        <p class="m-0 text-caption font-semibold tracking-wider text-white/70 uppercase">Endless Radio · My Wave</p>
        <p class="mt-6 mb-0 truncate text-[clamp(24px,3vw,34px)] leading-[1.15] font-bold tracking-heading">
          {{ current ? current.title : 'Catch your vibe' }}
        </p>
        <p class="mt-6 mb-0 truncate text-body text-white/78">
          {{
            current
              ? [current.artist, current.album].filter(Boolean).join(' · ') || 'Unknown artist'
              : 'Endless smart stream that avoids repeats, boosts your likes, and flows smoothly by genre.'
          }}
        </p>

        <div class="mt-18 flex flex-wrap items-center gap-10">
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="inline-flex items-center gap-8 rounded-full bg-white px-20 py-10 text-body font-semibold text-[#18122b] shadow-lg transition-transform hover:scale-105 disabled:opacity-40"
            @click="startWave"
          >
            <UiIcon name="play" filled class="size-16 translate-x-1" />
            <span>{{ current ? 'Restart wave' : 'Start My Wave' }}</span>
          </button>
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="inline-flex items-center gap-8 rounded-full border border-white/25 bg-white/12 px-16 py-9 text-body text-white backdrop-blur-md hover:bg-white/22 disabled:opacity-40"
            @click="skipNext"
          >
            <UiIcon name="next" class="size-16" />
            <span>Next</span>
          </button>
          <button
            type="button"
            :disabled="!playableMusic.length"
            class="inline-flex items-center gap-8 rounded-full border border-white/25 bg-white/12 px-16 py-9 text-body text-white backdrop-blur-md hover:bg-white/22 disabled:opacity-40"
            @click="refreshPreview"
          >
            <UiIcon name="shuffle" class="size-16" />
            <span>Refresh picks</span>
          </button>
          <button
            v-if="current?.path"
            type="button"
            class="inline-flex items-center gap-8 rounded-full border border-white/25 bg-white/12 px-14 py-9 text-body backdrop-blur-md hover:bg-white/22"
            :class="isLiked(current.path) ? 'text-[#ff758f]' : 'text-white'"
            @click="toggleLike(current.path)"
          >
            <UiIcon name="heart" :filled="isLiked(current.path)" class="size-16" />
            <span>{{ isLiked(current.path) ? 'Liked' : 'Like' }}</span>
          </button>
          <button
            v-if="current?.path"
            type="button"
            class="inline-flex items-center gap-8 rounded-full border border-white/25 bg-white/12 px-14 py-9 text-body text-white/85 backdrop-blur-md hover:bg-white/22"
            @click="dislikeTrack(current.path, true)"
          >
            <UiIcon name="ban" class="size-16" />
            <span>Dislike</span>
          </button>
          <button
            v-if="current?.path"
            type="button"
            :disabled="fetchingMeta"
            class="inline-flex items-center gap-8 rounded-full border border-white/25 bg-white/12 px-14 py-9 text-body text-white/85 backdrop-blur-md hover:bg-white/22 disabled:opacity-50"
            @click="fetchMissingMedia"
          >
            <UiIcon name="lyrics" class="size-16" />
            <span>{{ fetchingMeta ? 'Searching…' : 'Lyrics & cover' }}</span>
          </button>
        </div>

        <p v-if="metaNote" role="status" class="mt-12 mb-0 text-footnote text-white/80">{{ metaNote }}</p>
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
        <span class="w-44 shrink-0 text-right text-footnote text-muted tabular-nums">
          {{ formatDuration(item.durationMs) ?? '--:--' }}
        </span>
      </div>
    </div>
  </section>
</template>
