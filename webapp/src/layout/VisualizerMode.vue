<script setup lang="ts">
/**
 * Full-screen Apple Music–style Now Playing view:
 *  - Keeps the exact blurred ambient cover backdrop.
 *  - Left column: large square album art, Apple Music–style inline timeline
 *    (elapsed [bar] remaining), clean minimal transport controls with Like,
 *    Dislike (adds to "Disliked" playlist), and lyrics toggle.
 *  - Right column (when lyrics exist and shown): wide-spaced, large bold
 *    left-aligned lyrics with progressive fade/blur and smooth auto-scroll.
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
  setBrowserVolume,
  toggleBrowser,
} from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import { isDisliked, isLiked, toggleDislike, toggleLike } from '../stores/hostState'
import { trackByPath } from '../stores/library'
import { lyrics } from '../stores/lyrics'
import { nowColourStyle } from '../stores/nowColours'
import { openTrackMenu } from '../stores/ui'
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
const showLyrics = ref(true)
const track = browserTrack
const playing = computed(() => browserPlayback.playing)
const hasNext = browserHasNext
const cover = computed(() => (track.value ? coverFor(track.value) : null))
const durationMs = computed(() => browserPlayback.lengthMs ?? track.value?.durationMs ?? 0)
const lines = computed<readonly LyricLine[]>(() => (lyrics.lyrics?.lines ?? []) as readonly LyricLine[])
const synced = computed(() => Boolean(lyrics.lyrics?.synced))
const hasLyrics = computed(() => lines.value.length > 0)
const lyricsVisible = computed(() => hasLyrics.value && showLyrics.value)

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
  if (playing.value && hasLyrics.value && isPageVisible()) frame = requestAnimationFrame(tick)
}
watch(() => playing.value && hasLyrics.value, syncClock, { immediate: true })
const stopVisibility = onPageVisibilityChange(syncClock)

const position = computed(
  () => livePosition(browserPlayback.position, browserPlayback.positionAt, now.value, playing.value) ?? browserPlayback.position,
)
const progressPercent = computed(() => {
  if (!durationMs.value) return 0
  return Math.max(0, Math.min(100, (position.value / durationMs.value) * 100))
})
const remainingLabel = computed(() => {
  if (!durationMs.value) return '--:--'
  const left = Math.max(0, durationMs.value - position.value)
  return `-${timeLabel(left)}`
})
const active = computed(() => (lyrics.lyrics ? activeLine(lyrics.lyrics as Lyrics, position.value) : -1))

function lineStyle(index: number): { opacity: number; filter?: string } {
  if (!synced.value) return { opacity: 0.9 }
  if (index === active.value) return { opacity: 1 }
  const dist = Math.abs(index - active.value)
  if (dist === 1) return { opacity: index < active.value ? 0.3 : 0.42, filter: 'blur(0.4px)' }
  if (dist === 2) return { opacity: index < active.value ? 0.18 : 0.28, filter: 'blur(0.8px)' }
  if (dist === 3) return { opacity: index < active.value ? 0.1 : 0.18, filter: 'blur(1.2px)' }
  return { opacity: 0.12, filter: 'blur(1.5px)' }
}

async function scrollToActive(smooth = true): Promise<void> {
  await nextTick()
  const box = lyricsBox.value
  if (!box) return
  if (!synced.value) {
    if (!durationMs.value || !lines.value.length) return
    const ratio = Math.max(0, Math.min(1, position.value / durationMs.value))
    const maxScroll = Math.max(0, box.scrollHeight - box.clientHeight)
    // Continuous linear scroll updated directly every frame (no restart stutter).
    box.scrollTop = maxScroll * ratio
    return
  }
  if (active.value < 0) return
  const el = box.querySelector<HTMLElement>(`[data-fs-line="${String(active.value)}"]`)
  if (!el) return
  const target = el.offsetTop - box.clientHeight * 0.32
  box.scrollTo({ top: Math.max(0, target), behavior: smooth ? 'smooth' : 'auto' })
}
watch(active, () => void scrollToActive(true))
// Continuous per-frame scroll for unsynced lyrics (butter smooth, zero stepping).
watch(position, () => {
  if (!synced.value && playing.value && lyricsBox.value && durationMs.value > 0 && lines.value.length) {
    const box = lyricsBox.value
    const ratio = Math.max(0, Math.min(1, position.value / durationMs.value))
    const maxScroll = Math.max(0, box.scrollHeight - box.clientHeight)
    box.scrollTop = maxScroll * ratio
  }
})
watch([lines, showLyrics], () => void scrollToActive(false))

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

const lastNonZeroVolume = ref(browserPlayback.volume > 0 ? browserPlayback.volume : 100)
const volume = computed(() => browserPlayback.volume)
const volumeIcon = computed(() => (volume.value === 0 ? 'muted' : 'volume'))

function onVolumeInput(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  if (value > 0) lastNonZeroVolume.value = value
  setBrowserVolume(value)
}

function toggleMute(): void {
  if (volume.value > 0) {
    lastNonZeroVolume.value = volume.value
    setBrowserVolume(0)
  } else {
    setBrowserVolume(lastNonZeroVolume.value || 100)
  }
}

function onMenu(event: MouseEvent): void {
  const path = track.value?.path
  const full = path ? trackByPath.value.get(path) : undefined
  if (full) openTrackMenu(full, null, event.currentTarget as HTMLElement)
}

async function onDislike(): Promise<void> {
  if (!track.value?.path) return
  const dislikedNow = await toggleDislike(track.value.path)
  if (dislikedNow && hasNext.value) nextInBrowser()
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
    <!-- Ambient blurred cover palette backdrop (kept unchanged). -->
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
      class="absolute top-18 right-22 z-20 flex items-center gap-8 transition-opacity duration-500"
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

    <!-- Apple Music two-column stage with generous gap and larger artwork. -->
    <div
      class="mx-auto grid h-full w-full max-w-1480 items-center gap-96 px-72 py-40 wide:gap-112 wide:px-84 compact:gap-48 compact:px-36 phone:grid-cols-1 phone:gap-24 phone:overflow-y-auto phone:px-20 phone:py-64"
      :class="lyricsVisible ? 'grid-cols-[minmax(320px,500px)_minmax(0,1fr)]' : 'grid-cols-1 justify-items-center'"
    >
      <!-- Left column: larger square cover, inline timeline, clean Apple Music controls. -->
      <div class="flex w-full max-w-500 flex-col items-stretch">
        <div
          class="aspect-square w-full overflow-hidden rounded-14 bg-white/5 shadow-[0_32px_80px_rgba(0,0,0,0.6)] transition-transform duration-500 ease-out"
          :class="playing ? 'scale-100' : 'scale-[0.94]'"
        >
          <Artwork :title="track?.title ?? ''" :cover="cover" class="size-full" />
        </div>

        <!-- Inline Apple Music timeline: elapsed  [========●----]  -remaining -->
        <div class="mt-24 flex items-center gap-12">
          <span class="w-36 text-left text-caption font-medium text-white/65 tabular-nums">{{
            timeLabel(position)
          }}</span>
          <div
            class="group relative h-5 flex-1 cursor-pointer rounded-full bg-white/25"
            role="slider"
            :aria-label="t('seek_position')"
            aria-valuemin="0"
            :aria-valuemax="durationMs"
            :aria-valuenow="Math.round(position)"
            @click="onSeekBar"
          >
            <div
              class="h-full rounded-full bg-white/95 transition-[width] duration-100"
              :style="{ width: `${progressPercent}%` }"
            />
          </div>
          <span class="w-40 text-right text-caption font-medium text-white/65 tabular-nums">{{ remainingLabel }}</span>
        </div>

        <!-- Title & Artist — Album -->
        <div class="mt-10 text-center">
          <p class="m-0 truncate text-callout font-bold text-white">{{ track?.title ?? '' }}</p>
          <p class="m-0 mt-2 truncate text-footnote text-white/60">
            {{ [track?.artist, track?.album].filter(Boolean).join(' — ') }}
          </p>
        </div>

        <!-- Minimal Apple Music transport bar: Like/Dislike | Prev Play/Pause Next | Lyrics toggle -->
        <div
          class="mt-12 grid grid-cols-[1fr_auto_1fr] items-center transition-opacity duration-500"
          :class="idle ? 'opacity-55' : 'opacity-100'"
        >
          <div class="flex items-center gap-4">
            <button
              v-if="track?.path"
              type="button"
              class="grid size-34 place-items-center rounded-full hover:bg-white/12"
              :class="isLiked(track.path) ? 'text-white' : 'text-white/60 hover:text-white'"
              :aria-label="isLiked(track.path) ? 'Unlike' : 'Like'"
              @click="toggleLike(track.path)"
            >
              <UiIcon name="heart" :filled="isLiked(track.path)" class="size-17" />
            </button>
            <button
              v-if="track?.path"
              type="button"
              class="grid size-34 place-items-center rounded-full hover:bg-white/12"
              :class="isDisliked(track.path) ? 'text-accent' : 'text-white/60 hover:text-white'"
              aria-label="Dislike"
              title="Add to Disliked playlist"
              @click="onDislike"
            >
              <UiIcon name="ban" class="size-17" />
            </button>
            <button
              v-if="track?.path"
              type="button"
              class="grid size-34 place-items-center rounded-full text-white/60 hover:bg-white/12 hover:text-white"
              aria-label="Track actions"
              @click="onMenu"
            >
              <UiIcon name="more" class="size-17" />
            </button>
          </div>

          <div class="flex items-center gap-18">
            <button
              type="button"
              class="grid size-40 place-items-center rounded-full text-white/90 hover:enabled:bg-white/12 disabled:opacity-35"
              :aria-label="t('previous_track')"
              :disabled="!track"
              @click="previousInBrowser"
            >
              <UiIcon name="previous" filled class="size-24" />
            </button>
            <button
              type="button"
              class="grid size-46 place-items-center rounded-full text-white hover:scale-105 hover:bg-white/12"
              :aria-label="t(playing ? 'pause' : 'play')"
              @click="toggleBrowser"
            >
              <UiIcon :name="playing ? 'pause' : 'play'" filled class="size-30" />
            </button>
            <button
              type="button"
              class="grid size-40 place-items-center rounded-full text-white/90 hover:enabled:bg-white/12 disabled:opacity-35"
              :aria-label="t('next_track')"
              :disabled="!hasNext"
              @click="nextInBrowser"
            >
              <UiIcon name="next" filled class="size-24" />
            </button>
          </div>

          <div class="flex items-center justify-end">
            <button
              v-if="hasLyrics"
              type="button"
              class="grid size-34 place-items-center rounded-full transition-colors"
              :class="
                showLyrics ? 'bg-white/20 text-white' : 'text-white/60 hover:bg-white/12 hover:text-white'
              "
              aria-label="Toggle lyrics"
              @click="showLyrics = !showLyrics"
            >
              <UiIcon name="lyrics" class="size-17" />
            </button>
          </div>
        </div>

        <!-- Compact Apple Music–style volume slider -->
        <div
          class="mt-14 flex items-center gap-10 transition-opacity duration-500"
          :class="idle ? 'opacity-45' : 'opacity-100'"
        >
          <button
            type="button"
            class="grid size-24 shrink-0 place-items-center rounded-full text-white/65 hover:text-white"
            :aria-label="volume === 0 ? 'Unmute' : 'Mute'"
            @click="toggleMute"
          >
            <UiIcon :name="volumeIcon" class="size-16" />
          </button>
          <input
            type="range"
            min="0"
            max="100"
            :value="volume"
            aria-label="Volume"
            class="h-4 flex-1 cursor-pointer appearance-none rounded-full bg-white/25 accent-white"
            @input="onVolumeInput"
          />
          <UiIcon name="volume" class="size-16 shrink-0 text-white/65" />
        </div>
      </div>

      <!-- Right column: Apple Music–style bold auto-scrolling lyrics with subtle progressive blur. -->
      <div
        v-if="lyricsVisible"
        ref="lyricsBox"
        class="relative h-[80vh] overflow-y-auto pr-16 [mask-image:linear-gradient(to_bottom,transparent_0%,black_12%,black_84%,transparent_100%)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden phone:h-auto phone:max-h-[55vh] phone:[mask-image:none]"
        data-testid="fullscreen-lyrics"
      >
        <div class="py-[24vh] phone:py-16">
          <button
            v-for="(line, index) in lines"
            :key="index"
            type="button"
            :data-fs-line="index"
            :aria-current="synced && index === active ? 'true' : undefined"
            class="my-24 block w-full origin-left bg-transparent p-0 text-left text-[clamp(26px,3.2vw,44px)] leading-[1.2] font-bold tracking-[-0.02em] text-white transition-[opacity,transform,filter] duration-450 ease-out"
            :class="[
              synced && line.timeMs !== null ? 'cursor-pointer hover:opacity-85' : 'cursor-default',
              synced && index === active ? 'scale-100' : 'scale-[0.98]',
            ]"
            :style="lineStyle(index)"
            @click="onLineClick(line)"
          >
            {{ line.text || '• • •' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
