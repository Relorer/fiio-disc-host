<script setup lang="ts">
/**
 * My Wave — lightweight dynamic radio stream over the music library
 * (podcasts are automatically excluded via stores/library.ts).
 *
 * Scoring algorithm for the next track:
 *  - Strongly penalises recently played tracks (last 20)
 *  - Penalises repeating the same artist or album back-to-back
 *  - Boosts liked tracks slightly
 *  - Boosts tracks matching the current track's genre (smooth mood flow)
 *  - Picks with weighted randomness among the top candidates
 */
import { computed, ref } from 'vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import type { LibraryTrack } from '../domain/track'
import { findAndSaveCover, findAndSaveLyrics } from '../cardmode/mediaSync'
import { browserTrack, playInBrowser } from '../stores/browser'
import { isDisliked, isLiked, likedSet, toggleDislike, toggleLike } from '../stores/hostState'
import { tracks } from '../stores/library'
import { toast } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'

const recentPaths = ref<string[]>([])
const lastTrack = ref<LibraryTrack | null>(null)
const fetchingMeta = ref(false)
const metaNote = ref('')

const playableMusic = computed(() => tracks.value.filter((t) => Boolean(t.path) && !isDisliked(t.path)))
const current = computed(() => {
  const path = browserTrack.value?.path
  return path ? (playableMusic.value.find((t) => t.path === path) ?? lastTrack.value) : lastTrack.value
})

function pickNext(seedTrack: LibraryTrack | null): LibraryTrack | null {
  const pool = playableMusic.value
  if (!pool.length) return null
  if (pool.length === 1) return pool[0] ?? null

  const recentSet = new Set(recentPaths.value.slice(0, Math.min(20, Math.floor(pool.length / 2))))
  const seedGenre = (seedTrack?.genre ?? '').trim().toLowerCase()
  const seedArtist = (seedTrack?.artist ?? '').trim().toLowerCase()
  const seedAlbum = (seedTrack?.album ?? '').trim().toLowerCase()

  const scored = pool.map((track) => {
    let weight = 10
    const path = track.path ?? ''
    if (recentSet.has(path)) weight *= 0.05
    const artist = (track.artist ?? '').trim().toLowerCase()
    const album = (track.album ?? '').trim().toLowerCase()
    const genre = (track.genre ?? '').trim().toLowerCase()
    if (seedArtist && artist === seedArtist) weight *= 0.25
    if (seedAlbum && album === seedAlbum) weight *= 0.2
    if (seedGenre && genre === seedGenre) weight *= 1.8
    if (path && likedSet.value.has(path)) weight *= 1.6
    // Slight jitter keeps every session fresh.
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

function startWave(): void {
  const first = pickNext(current.value)
  if (!first) return
  playTrack(first)
}

function playTrack(track: LibraryTrack): void {
  if (!track.path) return
  lastTrack.value = track
  recentPaths.value = [track.path, ...recentPaths.value.filter((p) => p !== track.path)].slice(0, 40)
  // Build a dynamic mini-queue ahead so auto-advance continues smoothly.
  const queue: LibraryTrack[] = [track]
  let prev: LibraryTrack = track
  const tempRecent = new Set(recentPaths.value)
  for (let i = 0; i < 19 && i < playableMusic.value.length - 1; ++i) {
    const candidate = pickNext(prev)
    if (!candidate?.path || tempRecent.has(candidate.path)) break
    tempRecent.add(candidate.path)
    queue.push(candidate)
    prev = candidate
  }
  playInBrowser(queue, 0)
}

function skipNext(): void {
  const next = pickNext(current.value)
  if (next) playTrack(next)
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
  <ViewHeading eyebrow="SMART STREAM" title="My Wave" :meta="`${playableMusic.length} tracks`" />

  <section class="max-w-720 rounded-18 border border-line bg-raised p-28 phone:p-18">
    <div class="flex flex-wrap items-center gap-20">
      <button
        type="button"
        :disabled="!playableMusic.length"
        class="grid size-88 shrink-0 place-items-center rounded-full bg-accent text-white shadow-lg transition-transform hover:scale-105 disabled:opacity-40"
        aria-label="Start My Wave"
        @click="startWave"
      >
        <UiIcon name="play" filled class="size-34 translate-x-2" />
      </button>
      <div class="min-w-0 flex-1">
        <p class="m-0 text-title2 font-bold tracking-heading">
          {{ current ? current.title : 'Ready to flow' }}
        </p>
        <p class="mt-6 mb-0 text-body text-muted">
          {{
            current
              ? [current.artist, current.album].filter(Boolean).join(' · ') || 'Unknown artist'
              : 'Dynamic stream that avoids repeats, favours your likes, and flows by genre.'
          }}
        </p>
      </div>
    </div>

    <div class="mt-22 flex flex-wrap items-center gap-12">
      <UiPillButton :disabled="!playableMusic.length" @click="startWave">
        <UiIcon name="shuffle" class="size-16" />
        <span>{{ current ? 'Restart wave' : 'Start My Wave' }}</span>
      </UiPillButton>
      <button
        type="button"
        :disabled="!playableMusic.length"
        class="inline-flex items-center gap-8 rounded-full border border-line bg-surface px-16 py-9 text-body text-ink hover:bg-hover disabled:opacity-40"
        @click="skipNext"
      >
        <UiIcon name="next" class="size-16" />
        <span>Next</span>
      </button>
      <button
        v-if="current?.path"
        type="button"
        class="inline-flex items-center gap-8 rounded-full border border-line bg-surface px-16 py-9 text-body hover:bg-hover"
        :class="isLiked(current.path) ? 'text-accent' : 'text-ink'"
        @click="toggleLike(current.path)"
      >
        <UiIcon name="heart" :filled="isLiked(current.path)" class="size-16" />
        <span>{{ isLiked(current.path) ? 'Liked' : 'Like' }}</span>
      </button>
      <button
        v-if="current?.path"
        type="button"
        class="inline-flex items-center gap-8 rounded-full border border-line bg-surface px-16 py-9 text-body hover:bg-hover"
        :class="isDisliked(current.path) ? 'text-accent' : 'text-secondary'"
        @click="
          async () => {
            const added = await toggleDislike(current?.path)
            if (added) skipNext()
          }
        "
      >
        <UiIcon name="ban" class="size-16" />
        <span>Dislike</span>
      </button>
      <button
        v-if="current?.path"
        type="button"
        :disabled="fetchingMeta"
        class="inline-flex items-center gap-8 rounded-full border border-line bg-surface px-16 py-9 text-body text-secondary hover:bg-hover hover:text-ink disabled:opacity-50"
        @click="fetchMissingMedia"
      >
        <UiIcon name="lyrics" class="size-16" />
        <span>{{ fetchingMeta ? 'Searching…' : 'Find & save lyrics / cover' }}</span>
      </button>
    </div>

    <p v-if="metaNote" role="status" class="mt-14 mb-0 text-footnote text-muted">{{ metaNote }}</p>
  </section>
</template>
