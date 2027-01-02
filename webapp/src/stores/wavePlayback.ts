import { computed, effectScope, ref, watch } from 'vue'
import { clapSimilarityToWeight } from '../domain/clap'
import type { WaveFeatures } from '../domain/waveFeatures'
import { DEFAULT_WAVE_PREFERENCES } from '../domain/wavePreferences'
import { buildWaveArtistAggregates, waveCandidateMultiplier, type WaveArtistAggregates } from '../domain/waveTuning'
import type { LibraryTrack } from '../domain/track'
import {
  browserCanPlay,
  browserIsWave,
  browserPlayback,
  browserTrack,
  playInBrowser,
  rebuildWaveAhead,
  setBrowserWaveFeedback,
  setBrowserWaveProvider,
  type BrowserTrack,
  type WaveFeedback,
} from './browser'
import { clapStats, createWaveScorer, ensureClapIndexLoaded } from './clap'
import { dislikedSet, hostState, likedSet, toggleDislike } from './hostState'
import { tracks } from './library'
import { makeWaveFileSignature } from './waveIndex'
import { indexedWaveFeatures, onWaveIndexUpdate } from './waveIndexing'
import { effectiveWavePreferences } from './wavePreferences'

// Watchers live in a detached scope so an explicit teardown can stop them; production
// imports keep them alive for the lifetime of the module.
const storeScope = effectScope(true)

const recentPaths = ref<string[]>([])
// Paths that have actually been current in this session (unlike queued-ahead picks in recentPaths).
const playedPaths = new Set<string>()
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
// Consecutive early skips inside an algorithmic wave session; not persisted.
let earlySkipStreak = 0

const waveScore = computed(() => {
  const ready = feedbackRevision.value >= 0 && clapStats.value.waveReady
  return ready
    ? createWaveScorer(likedSet.value, { positive: positiveSignals.value, negative: negativeSignals.value })
    : null
})
export const playableMusic = computed(() => {
  const supported = new Map<string, boolean>()
  return tracks.value.filter(({ path }) => {
    if (!path || dislikedSet.value.has(path)) return false
    const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
    if (!supported.has(ext)) supported.set(ext, browserCanPlay(path))
    return supported.get(ext)
  })
})
export const current = computed(() => {
  const path = browserTrack.value?.path
  return path ? (playableMusic.value.find((t) => t.path === path) ?? lastTrack.value) : lastTrack.value
})
storeScope.run(() => {
  watch(
    () => current.value?.path,
    (path) => {
      if (path) playedPaths.add(path)
    },
    { immediate: true, flush: 'sync' },
  )
})

function isNeutralWaveProfile(preferences: typeof effectiveWavePreferences.value): boolean {
  return (
    preferences.mood === DEFAULT_WAVE_PREFERENCES.mood &&
    preferences.language === DEFAULT_WAVE_PREFERENCES.language &&
    preferences.familiarity === DEFAULT_WAVE_PREFERENCES.familiarity &&
    preferences.activity === DEFAULT_WAVE_PREFERENCES.activity
  )
}

// Classifier results come only from the hydrated Wave index, read synchronously
// by path and current file signature. A missing or stale entry stays null, so
// every content axis keeps its strictly neutral ×1 weight.
function waveFeaturesFor(track: LibraryTrack): WaveFeatures | null {
  if (!track.path) return null
  const sig = makeWaveFileSignature(track.durationMs, track.addedAt)
  return indexedWaveFeatures(track.path, sig)
}

// One lazy pass over the music library; rebuilt only when the library, likes or listening stats change.
const waveArtistAggregates = computed<WaveArtistAggregates>(() => {
  const liked = likedSet.value
  const statsByPath = hostState.listeningStats?.byPath
  return buildWaveArtistAggregates(
    tracks.value.map((track) => {
      const path = track.path ?? ''
      const stats = path ? statsByPath?.[path] : undefined
      return {
        artist: track.artist,
        liked: path ? liked.has(path) : false,
        plays: stats?.plays,
        lastPlayedAt: stats?.lastPlayedAt,
      }
    }),
  )
})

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
  const preferences = effectiveWavePreferences.value
  const tuning = !isNeutralWaveProfile(preferences)
  const aggregates =
    tuning && preferences.familiarity !== DEFAULT_WAVE_PREFERENCES.familiarity ? waveArtistAggregates.value : null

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
    if (tuning) {
      const trackStats = path ? statsByPath?.[path] : undefined
      weight *= waveCandidateMultiplier({
        preferences,
        features: waveFeaturesFor(track),
        liked: path ? liked.has(path) : false,
        plays: trackStats?.plays,
        lastPlayedAt: trackStats?.lastPlayedAt,
        artist: track.artist,
        aggregates,
      })
    }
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
let previewRequested = false
export function prepareWave(): void {
  void ensureClapIndexLoaded()
  previewRequested = true
  if (!previewWave.value.length && playableMusic.value.length) refreshPreview()
}
export function refreshPreview(): void {
  if (!previewRequested) return
  clearTimeout(previewTimer)
  previewWave.value = []
  const used = new Set<string>(current.value?.path ? [current.value.path] : [])
  function append() {
    const next = pickNext(previewWave.value.at(-1) ?? current.value, used)
    if (!next?.path) return
    used.add(next.path)
    previewWave.value.push(next)
    if (previewWave.value.length < Math.min(8, playableMusic.value.length)) previewTimer = setTimeout(append, 0)
  }
  append()
}

storeScope.run(() => {
  watch(
    playableMusic,
    (list) => {
      // Immediately prune any newly disliked track from the preview list.
      previewWave.value = previewWave.value.filter((t) => t.path && !dislikedSet.value.has(t.path))
      if (list.length && !previewWave.value.length) refreshPreview()
    },
    { immediate: true },
  )
})

// Restore the provider once both the saved wave session and its library are available.
storeScope.run(() => {
  watch(
    [playableMusic, () => browserPlayback.queue],
    ([list]) => {
      if (list.length && browserIsWave()) {
        void ensureClapIndexLoaded()
        installInfiniteProvider()
      }
    },
    { immediate: true, flush: 'sync' },
  )
})

/** Drops the queue penalties of future tracks that a rebuild is about to discard. */
function unpenalizeDroppedTail(): void {
  const queue = browserPlayback.queue
  const index = browserPlayback.index
  if (index < 0) return
  const currentPath = queue[index]?.path ?? current.value?.path ?? null
  const dropped = new Set<string>()
  for (const item of queue.slice(index + 1)) {
    if (item.path && item.path !== currentPath && !playedPaths.has(item.path)) dropped.add(item.path)
  }
  if (!dropped.size) return
  const kept = recentPaths.value.filter((path) => !dropped.has(path))
  if (kept.length !== recentPaths.value.length) recentPaths.value = kept
}

function rebuildWave(): void {
  unpenalizeDroppedTail()
  rebuildWaveAhead()
}

/** Debounce for refreshing after index hydration or a committed indexing batch. */
export const WAVE_INDEX_REFRESH_DEBOUNCE_MS = 300
let indexPreviewTimer: ReturnType<typeof setTimeout> | undefined

// Hydration and committed index batches update the preview lazily; with an
// active wave only the queued tail is rebuilt and the current song continues.
const unsubscribeWaveIndex = onWaveIndexUpdate(() => {
  clearTimeout(indexPreviewTimer)
  indexPreviewTimer = setTimeout(() => {
    indexPreviewTimer = undefined
    if (browserIsWave()) {
      clearTimeout(previewTimer)
      previewWave.value = []
      rebuildWave()
      return
    }
    if (previewRequested) refreshPreview()
  }, WAVE_INDEX_REFRESH_DEBOUNCE_MS)
})

// One subscription for the lifetime of the store: an effective profile change
// (including automatic language following the interface) retunes the preview
// before start, or the queued tail while a wave is active or paused.
storeScope.run(() => {
  watch(
    () => {
      const preferences = effectiveWavePreferences.value
      return `${preferences.mood}\u0000${preferences.language}\u0000${preferences.familiarity}\u0000${preferences.activity}`
    },
    () => {
      if (browserIsWave()) {
        clearTimeout(previewTimer)
        previewWave.value = []
        rebuildWave()
        return
      }
      refreshPreview()
    },
    { flush: 'sync' },
  )
})

export const upcomingTracks = computed<LibraryTrack[]>(() => {
  // When the browser queue is active on the wave, show the next queued items (excluding disliked).
  if (browserIsWave() && browserPlayback.queue.length && browserPlayback.index >= 0 && current.value) {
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
    // A skip only rebuilds an algorithmic wave, with a cumulative probability:
    // one skipped track does not necessarily mean the whole wave is bad.
    if (!clapStats.value.waveReady) {
      earlySkipStreak = 0
      return
    }
    earlySkipStreak += 1
    if (Math.random() < 1 - 0.25 ** earlySkipStreak) {
      earlySkipStreak = 0
      rebuildWave()
      refreshPreview()
    }
  } else if (feedback.outcome === 'finished') {
    const strength = Math.max(0.6, feedback.ratio || 1)
    positiveSignals.value.set(feedback.path, Math.min(1.5, (positiveSignals.value.get(feedback.path) ?? 0) + strength))
    if (genre) positiveGenres.value.set(genre, (positiveGenres.value.get(genre) ?? 0) + strength)
    if (artist) positiveArtists.value.set(artist, (positiveArtists.value.get(artist) ?? 0) + strength)
    feedbackRevision.value++
    earlySkipStreak = 0
    rebuildWave()
  }
}

// The queue watcher also installs the provider after a track starts. Keep its identity
// stable so the browser's pending refill still belongs to the same Wave.
function nextInWave(tail: BrowserTrack | null, existingPaths: ReadonlySet<string>) {
  const seed = playableMusic.value.find((t) => t.path === tail?.path) ?? lastTrack.value
  const next = pickNext(seed, existingPaths)
  if (next?.path) recentPaths.value = [next.path, ...recentPaths.value.filter((p) => p !== next.path)].slice(0, 50)
  return next
}

function installInfiniteProvider(): void {
  setBrowserWaveFeedback(recordWaveSignal)
  setBrowserWaveProvider(nextInWave)
}

export function startWave(): void {
  void ensureClapIndexLoaded()
  earlySkipStreak = 0
  const first = previewWave.value[0] ?? pickNext(current.value)
  if (!first) return
  playTrack(first)
}

export function playTrack(track: LibraryTrack): void {
  if (!track.path) return
  lastTrack.value = track
  playedPaths.add(track.path)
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

export function skipNext(): void {
  earlySkipStreak = 0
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

export async function dislikeTrack(path: string | null | undefined, isCurrent: boolean): Promise<void> {
  if (!path) return
  const added = await toggleDislike(path)
  if (added) {
    previewWave.value = previewWave.value.filter((t) => t.path !== path)
    if (isCurrent) skipNext()
    else if (previewWave.value.length < 6) refreshPreview()
  }
}

/** Stops watchers and pending preview work of this store instance. Explicitly test-only teardown. */
export function disposeWavePlayback(): void {
  unsubscribeWaveIndex()
  storeScope.stop()
  clearTimeout(previewTimer)
  previewTimer = undefined
  clearTimeout(indexPreviewTimer)
  indexPreviewTimer = undefined
  previewRequested = false
  previewWave.value = []
  earlySkipStreak = 0
}
