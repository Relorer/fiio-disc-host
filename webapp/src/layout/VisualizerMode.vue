<script setup lang="ts">
/**
 * Full-screen Apple Music–style Now Playing view:
 *  - Blurred ambient cover backdrop tinted with the artwork's palette.
 *  - Left column: large square album art, seekable progress bar with elapsed
 *    and remaining time, title / artist — album, and subtle transport controls.
 *  - Right column (when lyrics exist): large bold left-aligned lyrics that
 *    auto-scroll smoothly to keep the active line in view; clicking a synced
 *    line seeks straight to its timestamp. When no lyrics are present, the
 *    artwork column centers on screen.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import Artwork from '../components/artwork/Artwork.vue'
import { activeLine, livePosition, type LyricLine, type Lyrics } from '../domain/lyrics'
import { timeLabel } from '../domain/track'
import { t } from '../i18n'
import { isPageVisible, onPageVisibilityChange } from '../lib/visibility'
import {
  browserHasNext,
  browserPlayback,
  browserTrack,
  nextInBrowser,
  previousInBrowser,
  seekInBrowser,
  toggleBrowser,
} from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import { isLiked, toggleLike } from '../stores/hostState'
import { lyrics } from '../stores/lyrics'
import { nowColourStyle } from '../stores/nowColours'
import UiIcon from '../ui/UiIcon.vue'
import { closeVisualizer, toggleVisualizerFullscreen } from './visualizer'

const IDLE_MS = 3500

const route = useRoute()
watch(
  () => route.fullPath,
  () => closeVisualizer(),
)
watch(browserTrack, (track) => {
  if (!track) closeVisualizer()
})

const root = ref<HTMLElement | null>(null)
const lyricsBox = ref<HTMLElement | null>(null)
const track = browserTrack
const playing = computed(() => browserPlayback.playing)
const hasNext = browserHasNext
const cover = computed(() => (track.value ? coverFor(track.value) : null))
const durationMs = computed(() => browserPlayback.lengthMs ?? track.value?.durationMs ?? 0)
const lines = computed<readonly LyricLine[]>(() => (lyrics.lyrics?.lines ?? []) as readonly LyricLine[])
const synced = computed(() => Boolean(lyrics.lyrics?.synced))
const hasLyrics = computed(() => lines.value.length > 0)

/* Smooth frame clock while synced lyrics play and the tab is visible. */
const now = ref(performance.now())
let frame = 0
function tick(): void {
  if (!isPageVisible()) {
    frame = 0
    return
  }
  now.value = performance.now()
  frame = requestAnimationFrame(tick)
}
function syncClock(): void {
  cancelAnimationFrame(frame)
  frame = 0
  now.value = performance.now()
  if (playing.value && synced.value && isPageVisible()) frame = requestAnimationFrame(tick)
}
watch(() => playing.value && synced.value, syncClock, { immediate: true })
const stopVisibility = onPageVisibilityChange(syncClock)

const position = computed(() =>
  livePosition(browserPlayback.position, browserPlayback.positionAt, now.value, playing.value) ??
  browserPlayback.position,
)
const progressPercent = computed(() => {
  if (!durationMs.value) return 0
  return Math.max(0, Math.min(100, (position.value / durationMs.value) * 100))
})
const remainingLabel = computed(() => {
  if (!durationMs.value) return '—:—'
  const left = Math.max(0, durationMs.value - position.value)
  return `-${timeLabel(left)}`
})
const active = computed(() => (lyrics.lyrics ? activeLine(lyrics.lyrics as Lyrics, position.value) : -1))

function lineOpacity(index: number): number {
  if (!synced.value) return 0.9
  if (index === active.value) return 1
  const dist = Math.abs(index - active.value)
  if (dist === 1) return index < active.value ? 0.28 : 0.45
  if (dist === 2) return index < active.value ? 0.16 : 0.32
  if (dist === 3) return index < active.value ? 0.1 : 0.22
  return 0.14
}

async function scrollToActive(smooth = true): Promise<void> {
  await nextTick()
  const box = lyricsBox.value
  if (!box || !synced.value || active.value < 0) return
  const el = box.querySelector<HTMLElement>(`[data-fs-line="${String(active.value)}"]`)
  if (!el) return
  const target = el.offsetTop - box.clientHeight * 0.3
  box.scrollTo({ top: Math.max(0, target), behavior: smooth ? 'smooth' : 'auto' })
}
watch(active, () => void scrollToActive(true))
watch(lines, () => void scrollToActive(false))

function onSeekBar(event: MouseEvent): void {
  if (!durationMs.value) return
  const bar = event.currentTarget as HTMLElement
  const rect = bar.getBoundingClientRect()
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
  seekInBrowser(Math.round(ratio * durationMs.value))
}

function onLineClick(line: LyricLine): void {
  if (synced.value && line.timeMs !== null) seekInBrowser(line.timeMs)
}

/* Controls gently fade after a quiet moment while playing. */
const idle = ref(false)
let idleTimer: ReturnType<typeof setTimeout> | undefined
function wake(): void {
  idle.value = false
  clearTimeout(idleTimer)
  idleTimer = setTimeout(() => (idle.value = playing.value), IDLE_MS)
}
watch(playing, wake)

const fullscreen = ref(Boolean(document.fullscreenElement))
function onFullscreen(): void {
  fullscreen.value = Boolean(document.fullscreenElement)
}
const ownButton = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && target.closest('button') !== null && root.value?.contains(target) === true

function onKey(event: KeyboardEvent): void {
  wake()
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
  if (event.key === 'Escape') {
    event.preventDefault()
    closeVisualizer()
  } else if (event.key === ' ' && !ownButton(event.target)) {
    event.preventDefault()
    toggleBrowser()
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    if (hasNext.value) nextInBrowser()
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    if (track.value) previousInBrowser()
  }
}

onMounted(() => {
  root.value?.focus({ preventScroll: true })
  window.addEventListener('keydown', onKey, { capture: true })
  document.addEventListener('fullscreenchange', onFullscreen)
  wake()
  void scrollToActive(false)
})
onBeforeUnmount(() => {
  cancelAnimationFrame(frame)
  stopVisibility()
  clearTimeout(idleTimer)
  window.removeEventListener('keydown', onKey, { capture: true })
  document.removeEventListener('fullscreenchange', onFullscreen)
})
</script>

<template>
  <div
    ref="root"
    role="dialog"
    aria-modal="true"
    :aria-label="track?.title ?? t('visualizer')"
    tabindex="-1"
    class="fixed inset-0 isolate z-90 flex flex-col overflow-hidden bg-[#0c1020] text-white outline-none"
    :class="{ 'cursor-none': idle }"
    data-testid="visualizer"
    @pointermove="wake"
    @pointerdown="wake"
  >
    <!-- Ambient blurred cover palette backdrop (Apple Music style). -->
    <div
      v-if="nowColourStyle"
      aria-hidden="true"
      class="pointer-events-none absolute -inset-[20%] -z-20 opacity-90 blur-3xl"
      :style="nowColourStyle"
    />
    <div
      v-if="cover"
      aria-hidden="true"
      class="pointer-events-none absolute -inset-[12%] -z-10 scale-115 opacity-55 blur-[72px] saturate-150"
    >
      <Artwork :title="track?.title ?? ''" :cover="cover" class="size-full" />
    </div>
    <div
      aria-hidden="true"
      class="pointer-events-none absolute inset-0 -z-10 bg-linear-to-br from-black/35 via-black/45 to-black/65"
    />

    <!-- Top-right minimal window controls. -->
    <header
      class="absolute top-16 right-20 z-20 flex items-center gap-8 transition-opacity duration-500"
      :class="idle ? 'opacity-0' : 'opacity-100'"
    >
      <button
        type="button"
        class="grid size-38 place-items-center rounded-full bg-white/10 text-white/85 backdrop-blur-md hover:bg-white/20 hover:text-white"
        :aria-label="fullscreen ? t('fullscreen_exit') : t('fullscreen_enter')"
        @click="toggleVisualizerFullscreen"
      >
        <UiIcon :name="fullscreen ? 'fullscreen-exit' : 'fullscreen'" class="size-18" />
      </button>
      <button
        type="button"
        class="grid size-38 place-items-center rounded-full bg-white/10 text-white/85 backdrop-blur-md hover:bg-white/20 hover:text-white"
        :aria-label="t('visualizer_close')"
        @click="closeVisualizer"
      >
        <UiIcon name="close" class="size-18" />
      </button>
    </header>

    <!-- Main Apple Music two-column stage (centers artwork when no lyrics exist). -->
    <div
      class="mx-auto grid h-full w-full max-w-1320 items-center gap-56 px-56 py-40 compact:gap-32 compact:px-28 phone:grid-cols-1 phone:gap-24 phone:overflow-y-auto phone:px-20 phone:py-64"
      :class="hasLyrics ? 'grid-cols-[minmax(280px,420px)_minmax(0,1fr)]' : 'grid-cols-1 justify-items-center'"
    >
      <!-- Left column: cover art, progress bar, title/artist/album, subtle controls. -->
      <div class="flex w-full max-w-420 flex-col items-center">
        <div
          class="aspect-square w-full overflow-hidden rounded-16 border border-white/10 bg-white/5 shadow-[0_28px_70px_rgba(0,0,0,0.55)] transition-transform duration-500"
          :class="playing ? 'scale-100' : 'scale-[0.94]'"
        >
          <Artwork :title="track?.title ?? ''" :cover="cover" class="size-full" />
        </div>

        <!-- Progress bar with elapsed / remaining labels. -->
        <div class="mt-26 w-full">
          <div
            class="group relative h-5 w-full cursor-pointer rounded-full bg-white/25"
            role="slider"
            :aria-label="t('seek_position')"
            aria-valuemin="0"
            :aria-valuemax="durationMs"
            :aria-valuenow="Math.round(position)"
            @click="onSeekBar"
          >
            <div
              class="h-full rounded-full bg-white transition-[width] duration-100"
              :style="{ width: `${progressPercent}%` }"
            />
          </div>
          <div class="mt-8 flex justify-between text-caption font-medium text-white/65 tabular-nums">
            <span>{{ timeLabel(position) }}</span>
            <span>{{ remainingLabel }}</span>
          </div>
        </div>

        <!-- Track title and Artist — Album. -->
        <div class="mt-10 w-full text-center">
          <p class="m-0 truncate text-title3 font-bold tracking-heading text-white">{{ track?.title ?? '' }}</p>
          <p class="m-0 mt-4 truncate text-callout text-white/65">
            {{ [track?.artist, track?.album].filter(Boolean).join(' — ') }}
          </p>
        </div>

        <!-- Subtle transport controls + like button. -->
        <div
          class="mt-18 flex items-center justify-center gap-20 transition-opacity duration-500"
          :class="idle ? 'opacity-40' : 'opacity-100'"
        >
          <button
            v-if="track?.path"
            type="button"
            class="grid size-36 place-items-center rounded-full hover:bg-white/12"
            :class="isLiked(track.path) ? 'text-accent' : 'text-white/75'"
            :aria-label="isLiked(track.path) ? 'Unlike' : 'Like'"
            @click="toggleLike(track.path)"
          >
            <UiIcon name="heart" :filled="isLiked(track.path)" class="size-18" />
          </button>
          <button
            type="button"
            class="grid size-42 place-items-center rounded-full text-white/85 hover:enabled:bg-white/12 disabled:opacity-35"
            :aria-label="t('previous_track')"
            :disabled="!track"
            @click="previousInBrowser"
          >
            <UiIcon name="previous" filled class="size-22" />
          </button>
          <button
            type="button"
            class="grid size-52 place-items-center rounded-full bg-white text-[#101218] shadow-lg hover:scale-105"
            :aria-label="t(playing ? 'pause' : 'play')"
            @click="toggleBrowser"
          >
            <UiIcon :name="playing ? 'pause' : 'play'" filled class="size-22" />
          </button>
          <button
            type="button"
            class="grid size-42 place-items-center rounded-full text-white/85 hover:enabled:bg-white/12 disabled:opacity-35"
            :aria-label="t('next_track')"
            :disabled="!hasNext"
            @click="nextInBrowser"
          >
            <UiIcon name="next" filled class="size-22" />
          </button>
        </div>
      </div>

      <!-- Right column: Apple Music–style auto-scrolling lyrics. -->
      <div
        v-if="hasLyrics"
        ref="lyricsBox"
        class="relative h-[78vh] overflow-y-auto pr-12 [mask-image:linear-gradient(to_bottom,transparent_0%,black_12%,black_84%,transparent_100%)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden phone:h-auto phone:max-h-[55vh] phone:[mask-image:none]"
        data-testid="fullscreen-lyrics"
      >
        <div class="py-[22vh] phone:py-16">
          <button
            v-for="(line, index) in lines"
            :key="index"
            type="button"
            :data-fs-line="index"
            :aria-current="synced && index === active ? 'true' : undefined"
            class="my-20 block w-full origin-left bg-transparent p-0 text-left text-[clamp(24px,3.1vw,40px)] leading-[1.22] font-bold tracking-[-0.02em] text-white transition-[opacity,transform,filter] duration-400 ease-out"
            :class="[
              synced && line.timeMs !== null ? 'cursor-pointer hover:opacity-90' : 'cursor-default',
              synced && index === active ? 'scale-100' : 'scale-[0.96]',
            ]"
            :style="{ opacity: lineOpacity(index) }"
            @click="onLineClick(line)"
          >
            {{ line.text || '• • •' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
