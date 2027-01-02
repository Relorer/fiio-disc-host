/**
 * Play in this browser (owner, 2026-09-28; combined-008): the audio file
 * comes from the service's read-only audio route (byte ranges), so a phone or
 * a TV plays a track or an album while the player rests. Independent of the
 * player: nothing is sent to it. FLAC, MP3, AAC and WAV play in every modern
 * browser, ALAC only in Safari, DSD and APE nowhere.
 *
 * The visualizer (2026-09-29) listens to the same element through a Web Audio
 * analyser, made on its first opening: a click, since browsers start audio
 * only from one. From then on the element plays through that graph.
 *
 * Since 2026-09-30 (owner) the bar's switch chooses where music plays, and
 * the switch (stores/handoff.ts) pauses the player before this browser starts
 * with the player's track, position and queue. The queue keeps every row, so
 * its positions stay the player's for the way back; a file this browser
 * cannot play is skipped by the format check. A media load or decoding error
 * pauses on the current track so the listener can retry.
 *
 * Plays here go into the play history (owner, 2026-09-29; combined-009): the
 * service's observer sees only the player's open files, so this page counts
 * the sound it played by the observer's rule and reports each play once, with
 * the queue it came from, the serial number and a fresh request ID. A report
 * is never sent again: its outcome may be uncertain.
 */
import { computed, reactive, readonly, ref } from 'vue'
import { nextIndex, playableIn, previousIndex, type Repeat } from '../domain/browserQueue'
import { playCounts, type PlayContext } from '../domain/history'
import type { PlaybackSource } from '../domain/playback'
import type { Track } from '../domain/track'
import { hosted } from '../gateway/address'
import { audioUrl } from '../gateway/media'
import { pingPlayback } from '../gateway/playbackPing'
import type { SelectionTarget } from '../gateway/selection'
import { readPreference, writePreference } from '../lib/storage'
import { setSchedulerPlayback } from '../cardmode/scheduler'
import { connection, http } from './connection'
import { loadHistory } from './history'
import { pairingToken } from './pairing'
import { toast } from './ui'
import { isPodcastTrack } from './hostState'
import { flushProgress, markPlayed, podcastRate, progress, recordPosition, setRate } from './podcastProgress'

export type { Repeat }

export interface BrowserTrack {
  podcast?: boolean
  /** Null for a row with no known file: it keeps its place and is skipped. */
  path: string | null
  title: string
  artist: string | null
  album: string | null
  /** A CUE track starts at its offset within the image (ms). */
  offsetMs: number
  /** A CUE track's own duration (ms); null for an ordinary file, which follows the media element. */
  durationMs: number | null
  /** An ordinary file's positive tag duration (ms); playback still follows the media element. */
  tagDurationMs?: number
  /** A CUE track's title: the history counts an image per track. */
  cueTitle: string | null
}

/** The duration to pass to tag-based lookup: a CUE track's own length, or an ordinary file's tag length. */
export function browserLookupDurationMs(
  track: Pick<BrowserTrack, 'cueTitle' | 'durationMs' | 'tagDurationMs'> | null | undefined,
): number | null {
  if (!track) return null
  const durationMs = track.cueTitle !== null ? track.durationMs : track.tagDurationMs
  return positiveDurationMs(durationMs)
}

export interface BrowserLookupSnapshot {
  path: string | null
  title: string
  artist: string | null
  album: string | null
  durationMs: number | null
}

/** The track snapshot this browser sends to cover and lyrics lookup. */
export function browserLookupSnapshot(
  track: Pick<BrowserTrack, 'path' | 'title' | 'artist' | 'album' | 'cueTitle' | 'durationMs' | 'tagDurationMs'>,
): BrowserLookupSnapshot {
  return {
    path: track.path,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: browserLookupDurationMs(track),
  }
}

/** How the queue here can be played again on the player (the way back). */
export type BrowserOrigin =
  /** The player's own queue, as it was: its rows' paths hash, to check it did not change; its source names it. */
  | { kind: 'queue'; hash: string | null; count: number; source: PlaybackSource | null; list: string | null }
  /** A source chosen in this page (album, artist, folder, list...), played again from the track. */
  | { kind: 'target'; target: SelectionTarget }

const VOLUME_KEY = 'disc-player.browser-volume'
const SESSION_KEY = 'fiio-disc-host.browser-session.v1'
const savedVolume = Number(readPreference(VOLUME_KEY) ?? 100)

interface SavedBrowserSession {
  queue: BrowserTrack[]
  index: number
  position: number
  repeat: Repeat
  isWave: boolean
  savedAt: number
}

let isWaveMode = false
let lastSavedAt = 0

function saveSession(force = false): void {
  if (!state.queue.length || state.index < 0) return
  const now = Date.now()
  if (!force && now - lastSavedAt < 1500) return
  lastSavedAt = now
  try {
    const start = Math.max(0, state.index - 5)
    const slice = state.queue.slice(start, start + 60)
    const data: SavedBrowserSession = {
      queue: slice,
      index: state.index - start,
      position: Math.max(0, Math.round(state.position)),
      repeat: state.repeat,
      isWave: isWaveMode,
      savedAt: now,
    }
    localStorage.setItem(SESSION_KEY, JSON.stringify(data))
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function clearSavedSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY)
  } catch {
    // Ignore storage failures.
  }
}

export function browserIsWave(): boolean {
  return isWaveMode
}

export function restoreBrowserSession(): boolean {
  if (state.queue.length > 0 && state.index >= 0) return false
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return false
    const data = JSON.parse(raw) as Partial<SavedBrowserSession>
    if (!Array.isArray(data.queue) || !data.queue.length) return false
    const idx = typeof data.index === 'number' ? Math.max(0, Math.min(data.index, data.queue.length - 1)) : 0
    const current = data.queue[idx]
    if (!current?.path) return false
    state.queue = data.queue
    state.repeat = data.repeat === 'one' || data.repeat === 'all' ? data.repeat : 'off'
    isWaveMode = Boolean(data.isWave)
    const position = typeof data.position === 'number' ? Math.max(0, data.position) : 0
    load(idx, current.podcast ? (progress.get(current.path)?.position ?? position) : position, false)
    return true
  } catch {
    return false
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => saveSession(true))
  window.addEventListener('pagehide', () => stopPing())
  window.addEventListener('pageshow', () => syncPingAfterShow())
}

interface BrowserState {
  queue: BrowserTrack[]
  index: number
  playing: boolean
  position: number
  /** performance.now() of the last position update (lyrics count on from it). */
  positionAt: number | null
  lengthMs: number | null
  context: PlayContext | null
  origin: BrowserOrigin | null
  repeat: Repeat
  volume: number
  crossfadeEnabled: boolean
  crossfadeSeconds: number
}

const state = reactive<BrowserState>({
  queue: [],
  index: -1,
  playing: false,
  position: 0,
  positionAt: null,
  /** The current track's length (ms): a CUE track's own, a whole file's once the browser knows it. */
  lengthMs: null,
  /** The queue the tracks came from, for the play history. */
  context: null,
  origin: null,
  repeat: 'off',
  /** 0 to 100, as the player's volume. */
  volume: Number.isInteger(savedVolume) && savedVolume >= 0 && savedVolume <= 100 ? savedVolume : 100,
  crossfadeEnabled: true,
  crossfadeSeconds: 4,
})
export const browserPlayback = readonly(state)
export const browserTrack = computed(() => state.queue[state.index] ?? null)
/** Next has somewhere to go: a later track this browser plays, or the first again with repeat. */
export const browserHasNext = computed(
  () => state.index >= 0 && nextIndex(state.queue.length, state.index, state.repeat, playable, true) !== null,
)

let audio: HTMLAudioElement | null = null

/*
 * Playback keep-alive (issue #21): while the active deck plays, one timer per
 * session pings the Host at once and then every 20 s. Background tabs have
 * throttled timers, so timeupdate also checks the same interval. One request
 * at a time, with a timeout shorter than the interval; a failed or hung ping
 * is retried on the next tick. Everything stops on pause, final ended, output
 * change, load error and pagehide, never on hidden alone.
 */
const PING_INTERVAL_MS = 20_000
const PING_TIMEOUT_MS = 8_000
let pingTimer: ReturnType<typeof setInterval> | null = null
let pingTimeout: ReturnType<typeof setTimeout> | null = null
let pingInFlight: { id: number; controller: AbortController } | null = null
let pingSeq = 0
let pingLastAttempt = -Infinity
let pingEpoch = 0

function activeDeckPlaying(): boolean {
  return Boolean(audio && !audio.paused && !audio.ended && !audio.error && browserTrack.value?.path)
}

function pingNow(): void {
  if (!activeDeckPlaying() || pingInFlight) return
  const now = Date.now()
  if (now - pingLastAttempt < PING_INTERVAL_MS) return
  pingLastAttempt = now
  const controller = new AbortController()
  const request = { id: ++pingSeq, controller }
  const epoch = pingEpoch
  pingInFlight = request
  pingTimeout = setTimeout(() => {
    if (pingEpoch !== epoch || pingInFlight !== request) return
    pingInFlight = null
    pingTimeout = null
    controller.abort()
  }, PING_TIMEOUT_MS)
  const done = (): void => {
    if (pingInFlight !== request) return
    pingInFlight = null
    if (pingTimeout !== null) {
      clearTimeout(pingTimeout)
      pingTimeout = null
    }
  }
  try {
    void pingPlayback(controller.signal)
      .catch(() => undefined)
      .finally(done)
  } catch {
    done()
  }
}

function startPing(): void {
  if (!activeDeckPlaying()) return
  if (pingTimer === null) {
    pingTimer = setInterval(() => {
      if (!activeDeckPlaying()) {
        stopPing()
        return
      }
      pingNow()
    }, PING_INTERVAL_MS)
  }
  pingNow()
}

function pingIfDue(): void {
  if (pingTimer === null) return
  if (!activeDeckPlaying()) {
    stopPing()
    return
  }
  pingNow()
}

function stopPing(): void {
  pingEpoch++
  if (pingTimer !== null) {
    clearInterval(pingTimer)
    pingTimer = null
  }
  if (pingTimeout !== null) {
    clearTimeout(pingTimeout)
    pingTimeout = null
  }
  if (pingInFlight) {
    const { controller } = pingInFlight
    pingInFlight = null
    controller.abort()
  }
}

function syncPingAfterShow(): void {
  if (!activeDeckPlaying()) {
    stopPing()
    return
  }
  startPing()
}

/** The output left this browser: no further keep-alive belongs to it. */
export function stopBrowserPing(): void {
  stopPing()
}

/** A passive copy keeps remote previews and the normal audio output independent of Web Audio. */
export function capturePlayback(): MediaStream | undefined {
  const deck: (HTMLAudioElement & { captureStream?: () => MediaStream }) | null = audio
  return deck?.captureStream?.()
}
export const sleepUntil = ref(0)
let sleepTimer: ReturnType<typeof setTimeout> | undefined
export function setPodcastTimer(minutes: number) {
  clearTimeout(sleepTimer)
  sleepUntil.value = minutes ? Date.now() + minutes * 60000 : 0
  if (minutes)
    sleepTimer = setTimeout(() => {
      sleepUntil.value = 0
      if (browserTrack.value?.podcast) pauseBrowser()
    }, minutes * 60000)
}
export function setPodcastRate(value: number) {
  setRate(value)
  if (audio && browserTrack.value?.podcast) audio.playbackRate = podcastRate.value
}
let prefetchAudio: HTMLAudioElement | null = null
let prefetchedUrl = ''
let context: AudioContext | null = null
let analyser: AnalyserNode | null = null

const CROSSFADE_KEY = 'fiio-disc-host.crossfade.v1'
interface CrossfadePrefs {
  enabled: boolean
  seconds: number
}
function loadCrossfadePrefs(): CrossfadePrefs {
  try {
    const raw = localStorage.getItem(CROSSFADE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CrossfadePrefs>
      return {
        enabled: parsed.enabled !== false,
        seconds: Number.isFinite(parsed.seconds) ? Math.min(8, Math.max(2, Math.round(Number(parsed.seconds)))) : 4,
      }
    }
  } catch {
    // Ignore storage errors.
  }
  return { enabled: true, seconds: 4 }
}
const savedCrossfade = loadCrossfadePrefs()
state.crossfadeEnabled = savedCrossfade.enabled
state.crossfadeSeconds = savedCrossfade.seconds
let fadeTimer: ReturnType<typeof setInterval> | null = null
let crossfading = false
let crossfadeDeck: HTMLAudioElement | null = null
const connectedDecks = new WeakSet<HTMLAudioElement>()

function stopFade(): void {
  if (fadeTimer) {
    clearInterval(fadeTimer)
    fadeTimer = null
  }
}

function cancelCrossfade(): void {
  stopFade()
  if (crossfadeDeck) {
    crossfadeDeck.pause()
    crossfadeDeck.volume = 0
  }
  crossfading = false
  if (audio) audio.volume = state.volume / 100
}

function fadeIn(player: HTMLAudioElement, durationMs: number): void {
  stopFade()
  const target = state.volume / 100
  if (!state.crossfadeEnabled || target <= 0.02 || durationMs < 80) {
    player.volume = target
    return
  }
  const started = performance.now()
  player.volume = Math.min(target, 0.05)
  fadeTimer = setInterval(() => {
    const progress = Math.min(1, (performance.now() - started) / durationMs)
    const eased = Math.sin((progress * Math.PI) / 2)
    player.volume = Math.min(target, 0.05 + (target - 0.05) * eased)
    if (progress >= 1) stopFade()
  }, 40)
}

function connectDeckToAnalyser(el: HTMLAudioElement): void {
  if (!context || !analyser || connectedDecks.has(el)) return
  try {
    const source = context.createMediaElementSource(el)
    source.connect(analyser)
    connectedDecks.add(el)
  } catch {
    // Deck may already be connected or CORS restricted.
  }
}

function ensureCrossfadeDeck(): HTMLAudioElement {
  if (!crossfadeDeck) {
    crossfadeDeck = createDeck()
    connectDeckToAnalyser(crossfadeDeck)
  }
  return crossfadeDeck
}

/**
 * True dual-deck equal-power crossfade (Apple Music / Metrolist style):
 * starts the incoming track on the secondary deck while the outgoing track
 * is still playing, blending both simultaneously with constant perceived loudness.
 */
function startOverlappingCrossfade(remainingSec: number): void {
  if (crossfading || !audio || !state.crossfadeEnabled || state.repeat === 'one') return
  const next = nextIndex(state.queue.length, state.index, state.repeat, playable, false)
  const nextTrack = next !== null ? state.queue[next] : null
  if (next === null || !nextTrack?.path) return

  const outgoing = audio
  const incoming = ensureCrossfadeDeck()
  const trackAudioUrl = (path: string) => (/^https?:\/\//i.test(path) ? path : audioUrl(path))

  const nextUrl = trackAudioUrl(nextTrack.path)
  if (!incoming.src.endsWith(nextUrl)) incoming.src = nextUrl
  else if (incoming.error) return
  incoming.currentTime = nextTrack.offsetMs / 1000
  incoming.volume = 0
  incoming.muted = outgoing.muted

  const target = state.volume / 100
  const durationMs = Math.max(800, Math.min(state.crossfadeSeconds * 1000, remainingSec * 1000))
  const feedback = snapshotWaveFeedback(false)
  crossfading = true

  void incoming
    .play()
    .then(() => {
      if (!crossfading || audio !== outgoing) {
        incoming.pause()
        return
      }
      // Move the UI & active deck immediately once the incoming track actually starts sounding?
      // Wait until the midpoint or end: keeping outgoing active until the end lets seek/pause behave naturally.
      const started = performance.now()
      stopFade()
      fadeTimer = setInterval(() => {
        if (!crossfading || audio !== outgoing) {
          stopFade()
          return
        }
        const t = Math.min(1, (performance.now() - started) / durationMs)
        // Equal-power crossfade curves keep loudness smooth across the overlap.
        const outGain = Math.cos((t * Math.PI) / 2)
        const inGain = Math.sin((t * Math.PI) / 2)
        const vol = state.volume / 100
        outgoing.volume = Math.max(0, vol * outGain)
        incoming.volume = Math.min(vol, vol * inGain)

        if (t >= 1) {
          stopFade()
          crossfading = false
          outgoing.pause()
          outgoing.removeAttribute('src')
          outgoing.volume = 0
          // Swap decks so the playing incoming deck becomes the active primary deck.
          audio = incoming
          crossfadeDeck = outgoing
          audio.volume = state.volume / 100
          state.index = next
          heardMs = incoming.currentTime * 1000 - nextTrack.offsetMs
          lastTime = incoming.currentTime
          reported = false
          state.position = Math.max(0, heardMs)
          state.lengthMs =
            nextTrack.durationMs ?? (Number.isFinite(incoming.duration) ? incoming.duration * 1000 : null)
          state.playing = true
          startPing()
          topUpWaveIfNeeded()
          saveSession(true)
          if (feedback && waveFeedbackListener) waveFeedbackListener(feedback)
        }
      }, 35)
    })
    .catch(() => {
      // Fallback safely if the browser refuses concurrent play.
      crossfading = false
      incoming.pause()
      incoming.volume = 0
      outgoing.volume = target
    })
}

function preloadNextTrack(): void {
  const next = nextIndex(state.queue.length, state.index, state.repeat, playable, false)
  const nextPath = next !== null ? state.queue[next]?.path : null
  if (!nextPath) return
  const url = /^https?:\/\//i.test(nextPath) ? nextPath : audioUrl(nextPath)
  if (url === prefetchedUrl) return
  prefetchedUrl = url
  if (!prefetchAudio) {
    prefetchAudio = new Audio()
    prefetchAudio.preload = 'metadata'
  }
  prefetchAudio.src = url
}

export function setCrossfadeEnabled(enabled: boolean): void {
  state.crossfadeEnabled = enabled
  try {
    localStorage.setItem(CROSSFADE_KEY, JSON.stringify({ enabled, seconds: state.crossfadeSeconds }))
  } catch {
    // Ignore storage errors.
  }
  if (!enabled) cancelCrossfade()
}

export function setCrossfadeSeconds(seconds: number): void {
  const clamped = Math.min(8, Math.max(2, Math.round(seconds)))
  state.crossfadeSeconds = clamped
  try {
    localStorage.setItem(CROSSFADE_KEY, JSON.stringify({ enabled: state.crossfadeEnabled, seconds: clamped }))
  } catch {
    // Ignore storage errors.
  }
}

/* The sound heard of the current track since it started: advances of the playing element only, not seeks. */
let heardMs = 0
let lastTime: number | null = null
let reported = false

function listen(): void {
  const current = browserTrack.value
  if (!current?.path || !audio) return
  const now = audio.currentTime
  const step = lastTime === null ? 0 : now - lastTime
  lastTime = now
  // A muted start (the switch waits for the player's pause) is not heard.
  if (audio.paused || audio.muted || step <= 0 || step > 1.5) return
  heardMs += step * 1000
  if (!reported && playCounts(heardMs, state.lengthMs)) {
    reported = true
    void report(current.path, current.cueTitle, heardMs)
  }
}

/** One play into the service's history; nothing where the image takes none or the page is not paired. */
async function report(path: string, cueTitle: string | null, heard: number): Promise<void> {
  const token = pairingToken()
  if (!connection.history || connection.historyWrites === null || !token) return
  const body = {
    path,
    seconds: Math.max(1, Math.floor(heard / 1000)),
    ...(cueTitle ? { title: cueTitle } : {}),
    ...(state.context ? { ctx: state.context } : {}),
  }
  try {
    const reply = await http.serviceChange('/api/history', { method: 'POST', token, body })
    // Recently played and the play counts follow.
    if (reply.status === 201) void loadHistory()
  } catch {
    // Uncertain: never sent again.
  }
}

function createDeck(): HTMLAudioElement {
  const el = new Audio()
  // A hosted page plays the player's files cross-origin: with CORS, so the visualizer's analyser hears them.
  if (hosted) el.crossOrigin = 'anonymous'
  el.preload = 'auto'
  el.volume = state.volume / 100
  el.addEventListener('playing', () => {
    if (el !== audio) return
    state.playing = true
    setSchedulerPlayback(true, false)
    startPing()
  })
  el.addEventListener('waiting', () => {
    if (el !== audio) return
    if (state.playing) setSchedulerPlayback(true, true)
  })
  el.addEventListener('pause', () => {
    if (el !== audio) return
    stopPing()
    if (browserTrack.value?.podcast) flushProgress()
    state.playing = false
    setSchedulerPlayback(false, false)
    saveSession(true)
  })
  el.addEventListener('timeupdate', () => {
    if (el !== audio || el.error) return
    const current = browserTrack.value
    if (!current) return
    pingIfDue()
    state.position = Math.max(0, el.currentTime * 1000 - current.offsetMs)
    if (current.podcast && current.path && !el.paused && !el.ended)
      recordPosition(current.path, state.position, state.lengthMs)
    state.positionAt = performance.now()
    listen()
    saveSession(false)
    // True overlapping dual-deck crossfade near the end of the track.
    const totalMs = current.durationMs ?? state.lengthMs
    if (!current.podcast && totalMs && totalMs > 12_000) {
      const remainingSec = (totalMs - state.position) / 1000
      if (remainingSec <= 12) preloadNextTrack()
      if (
        state.crossfadeEnabled &&
        state.repeat !== 'one' &&
        !crossfading &&
        remainingSec <= state.crossfadeSeconds &&
        remainingSec > 0.35
      ) {
        startOverlappingCrossfade(remainingSec)
      }
    }
    // A CUE track ends where the next one starts.
    if (current.durationMs !== null && state.position >= current.durationMs && !crossfading) advance(false)
  })
  el.addEventListener('durationchange', () => {
    if (el !== audio) return
    const current = browserTrack.value
    if (current && current.durationMs === null && Number.isFinite(el.duration)) state.lengthMs = el.duration * 1000
  })
  el.addEventListener('seeked', () => {
    if (el !== audio) return
    lastTime = el.currentTime
    saveSession(true)
  })
  el.addEventListener('ended', () => {
    if (el !== audio || crossfading) return
    stopPing()
    const current = browserTrack.value
    if (current?.podcast && current.path) markPlayed(current.path, true)
    advance(false)
  })
  el.addEventListener('error', () => {
    const error = el.error
    if (!error || error.code === MediaError.MEDIA_ERR_ABORTED) return
    if (el !== audio) {
      if (el === crossfadeDeck && crossfading) cancelCrossfade()
      return
    }
    if (!browserTrack.value) return
    // A failed HTTP request can also surface as MEDIA_ERR_SRC_NOT_SUPPORTED.
    stopPing()
    cancelCrossfade()
    el.pause()
    state.playing = false
    setSchedulerPlayback(false, false)
    toast('browser_load_failed', true)
  })
  return el
}

function element(): HTMLAudioElement {
  if (audio) return audio
  audio = createDeck()
  return audio
}

/** Whether this browser can play the row: by its file's name, and MIME support. */
function playable(index: number): boolean {
  const path = state.queue[index]?.path ?? null
  if (!path) return false
  if (/^https?:\/\//i.test(path)) return true
  return playableIn(path, (type) => element().canPlayType(type))
}

/** Optional infinite-stream provider used by My Wave to top up the queue ahead. */
type WaveProvider = (current: BrowserTrack | null, existingPaths: ReadonlySet<string>) => PlayableTrack | null
let waveProvider: WaveProvider | null = null

export interface WaveFeedback {
  path: string
  outcome: 'early_skip' | 'partial' | 'finished'
  ratio: number
  heardMs: number
}
type WaveFeedbackListener = (feedback: WaveFeedback) => void
let waveFeedbackListener: WaveFeedbackListener | null = null

export function setBrowserWaveProvider(provider: WaveProvider | null): void {
  waveProvider = provider
}

export function setBrowserWaveFeedback(listener: WaveFeedbackListener | null): void {
  waveFeedbackListener = listener
}

/** Drop queued tracks after the current one and refill them with the latest wave taste. */
export function rebuildWaveAhead(): void {
  if (!waveProvider || !isWaveMode || state.index < 0) return
  state.queue.splice(state.index + 1)
  // Synchronously pull the very next track so rapid skips never hit an empty queue!
  const existing = new Set(state.queue.map((t) => t.path).filter((p): p is string => Boolean(p)))
  const immediate = waveProvider(state.queue.at(-1) ?? null, existing)
  if (immediate) state.queue.push(toBrowserTrack(immediate))
  saveSession(true)
  topUpWaveIfNeeded()
}

function classifyWaveOutcome(heard: number, duration: number | null, pressed: boolean): WaveFeedback {
  const ratio = duration && duration > 0 ? Math.max(0, Math.min(1, heard / duration)) : 0
  let outcome: WaveFeedback['outcome'] = 'partial'
  if (!pressed || ratio >= 0.85) outcome = 'finished'
  else if (heard < 20_000 || (ratio < 0.3 && heard < 45_000)) outcome = 'early_skip'
  return { path: '', outcome, ratio, heardMs: heard }
}

function snapshotWaveFeedback(pressed: boolean): WaveFeedback | null {
  const current = browserTrack.value
  if (!isWaveMode || !waveFeedbackListener || !current?.path) return null
  if (heardMs < 500 && !pressed) return null
  const feedback = classifyWaveOutcome(heardMs, state.lengthMs, pressed)
  feedback.path = current.path
  return feedback
}

function positiveDurationMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function toBrowserTrack(track: PlayableTrack | null): BrowserTrack {
  const tagDurationMs = track && !track.cue ? positiveDurationMs(track.durationMs) : null
  return {
    podcast: !!track && isPodcastTrack(track),
    path: track?.path ?? null,
    title: track?.title ?? '',
    artist: track?.artist ?? null,
    album: track?.album ?? null,
    offsetMs: track?.cue ? (track.cueOffsetMs ?? 0) : 0,
    durationMs: track?.cue ? track.durationMs : null,
    ...(tagDurationMs !== null ? { tagDurationMs } : {}),
    cueTitle: track?.cue ? track.title : null,
  }
}

let waveTimer: ReturnType<typeof setTimeout> | undefined
function topUpWaveIfNeeded(): void {
  clearTimeout(waveTimer)
  const queue = state.queue
  const provider = waveProvider
  if (!provider || state.index < 0 || queue.length - state.index > 8) return
  waveTimer = setTimeout(() => {
    if (queue !== state.queue || provider !== waveProvider) return
    const existing = new Set(queue.map((t) => t.path).filter((p): p is string => Boolean(p)))
    const next = provider(queue.at(-1) ?? null, existing)
    if (!next) return
    queue.push(toBrowserTrack(next))
    saveSession(true)
    topUpWaveIfNeeded()
  }, 0)
}

/** Loads a row and plays it from a position within the track. */
function load(index: number, positionMs?: number, play = true, smoothMs = 0): void {
  const current = state.queue[index]
  if (!current?.path) return
  positionMs ??= current.podcast ? (progress.get(current.path)?.position ?? 0) : 0
  if (!current.podcast && sleepUntil.value) setPodcastTimer(0)
  cancelCrossfade()
  state.index = index
  topUpWaveIfNeeded()
  const player = element()
  const url = /^https?:\/\//i.test(current.path) ? current.path : audioUrl(current.path)
  if (player.error || !player.src.endsWith(url)) player.src = url
  player.defaultPlaybackRate = player.playbackRate = current.podcast ? podcastRate.value : 1
  player.currentTime = (current.offsetMs + Math.max(0, positionMs)) / 1000
  heardMs = 0
  lastTime = null
  reported = false
  state.position = Math.max(0, positionMs)
  state.lengthMs = current.durationMs ?? (Number.isFinite(player.duration) ? player.duration * 1000 : null)
  saveSession(true)
  if (!play) {
    stopPing()
    return
  }
  fadeIn(player, smoothMs)
  wakeGraph()
  playDeck(player)
}

function playDeck(player: HTMLAudioElement): void {
  const track = browserTrack.value
  void player.play().catch((err: unknown) => {
    // The media error event already handles load failures.
    if (player !== audio || browserTrack.value !== track || player.error) return
    if (err instanceof Error && err.name === 'AbortError') return
    toast('browser_play_unsupported', true)
  })
}

/** The track ended by itself (`pressed` false) or Next was pressed. */
function advance(pressed: boolean): void {
  // Capture feedback BEFORE advancing so rebuildWaveAhead() never empties the queue
  // before nextIndex() picks the next track!
  const feedback = snapshotWaveFeedback(pressed)
  const next = nextIndex(state.queue.length, state.index, state.repeat, playable, pressed)
  if (next === null) {
    // In Wave mode, synchronously fetch one more track rather than stalling.
    if (isWaveMode && waveProvider) {
      const existing = new Set(state.queue.map((t) => t.path).filter((p): p is string => Boolean(p)))
      const extra = waveProvider(state.queue.at(-1) ?? null, existing)
      if (extra) {
        state.queue.push(toBrowserTrack(extra))
        load(
          state.queue.length - 1,
          0,
          true,
          state.crossfadeEnabled ? (pressed ? 180 : Math.min(2400, state.crossfadeSeconds * 450)) : 0,
        )
        if (feedback && waveFeedbackListener) waveFeedbackListener(feedback)
        return
      }
    }
    // The queue ended: its last track stays, paused at its start.
    stopPing()
    audio?.pause()
    if (state.index >= 0) load(state.index, 0, false)
    return
  }
  const smoothMs = state.crossfadeEnabled ? (pressed ? 180 : Math.min(2400, state.crossfadeSeconds * 450)) : 0
  load(next, undefined, true, smoothMs)
  if (feedback && waveFeedbackListener) waveFeedbackListener(feedback)
}

/**
 * The analyser over this browser's sound, or null where the browser has no Web
 * Audio. Call it from a click or a key press: a suspended graph is silent, and
 * browsers resume one only from the user's own action.
 */
export function browserAnalyser(): AnalyserNode | null {
  if (!analyser) {
    if (typeof AudioContext === 'undefined') return null
    try {
      context = new AudioContext()
      const node = context.createAnalyser()
      node.fftSize = 4096
      node.smoothingTimeConstant = 0.72
      node.connect(context.destination)
      analyser = node
      connectDeckToAnalyser(element())
      if (crossfadeDeck) connectDeckToAnalyser(crossfadeDeck)
    } catch {
      return null
    }
  }
  wakeGraph()
  return analyser
}

/** A graph the system suspended (a phone call, the tab in the background) resumes on the next play. */
function wakeGraph(): void {
  if (context && context.state !== 'running') void context.resume().catch(() => undefined)
}

/** Whether this browser can play a file, by its name (the switch refuses what it cannot). */
export function browserCanPlay(path: string | null): boolean {
  if (!path) return false
  if (/^https?:\/\//i.test(path)) return true
  return playableIn(path, (type) => element().canPlayType(type))
}

/**
 * Starts the element muted on a file inside the listener's click, so that a
 * browser that allows sound only from a click (Safari) lets it play later,
 * once the player's pause is confirmed; `unmuteBrowser` then lets it sound.
 */
export function primeBrowser(path: string | null): void {
  const player = element()
  wakeGraph()
  if (!path) return
  player.muted = true
  player.src = /^https?:\/\//i.test(path) ? path : audioUrl(path)
  void player.play().catch(() => undefined)
}

export function unmuteBrowser(): void {
  if (audio) audio.muted = false
}

export interface PlayOptions {
  /** Where to start within the first track (ms). */
  positionMs?: number
  origin?: BrowserOrigin | null
  repeat?: Repeat
  /** Keep the active infinite My Wave provider when starting playback. */
  keepWave?: boolean
}

type PlayableTrack = Pick<Track, 'path' | 'title' | 'artist' | 'album' | 'durationMs' | 'cue' | 'cueOffsetMs'>

/**
 * Plays tracks in this browser from the given one; a CUE track from its offset
 * in the image. `context` names the queue they came from for the history.
 * False, with the reason said, when no track from there on can play here.
 */
export function playInBrowser(
  tracks: readonly (PlayableTrack | null)[],
  from = 0,
  context: PlayContext | null = null,
  options: PlayOptions = {},
): boolean {
  if (!options.keepWave) {
    waveProvider = null
    isWaveMode = false
  } else {
    isWaveMode = true
  }
  state.context = context
  state.origin = options.origin ?? null
  if (options.repeat) state.repeat = options.repeat
  state.queue = tracks.map(toBrowserTrack)
  const start = Math.max(0, Math.min(from, state.queue.length - 1))
  const first = playable(start) ? start : nextIndex(state.queue.length, start, 'off', playable, true)
  if (first === null || first < start) {
    toast('browser_play_unsupported', true)
    return false
  }
  load(first, first === start ? options.positionMs : undefined)
  unmuteBrowser()
  return true
}

export function toggleBrowser(): void {
  if (!audio || !browserTrack.value) return
  if (audio.paused) {
    wakeGraph()
    audio.muted = false
    if (audio.error) load(state.index, state.position)
    else playDeck(audio)
  } else {
    stopPing()
    audio.pause()
  }
}

export function pauseBrowser(): void {
  stopPing()
  cancelCrossfade()
  audio?.pause()
}

export function nextInBrowser(): void {
  advance(true)
}

/** Previous restarts a track played for more than three seconds, as players do; else the one before. */
export function previousInBrowser(): void {
  if (state.position > 3000) {
    seekInBrowser(0)
    return
  }
  const previous = previousIndex(state.queue.length, state.index, state.repeat, playable)
  if (previous === null) seekInBrowser(0)
  else load(previous, 0, !audio?.paused)
}

export function seekInBrowser(positionMs: number): void {
  const current = browserTrack.value
  if (!audio || !current) return
  cancelCrossfade()
  audio.currentTime = (current.offsetMs + Math.max(0, positionMs)) / 1000
  state.position = Math.max(0, positionMs)
  if (current.podcast && current.path) recordPosition(current.path, state.position, state.lengthMs)
}

/** A row of this browser's queue, from its start. */
export function selectInBrowser(index: number): void {
  if (playable(index)) load(index)
  else toast('browser_play_unsupported', true)
}

export function setBrowserVolume(value: number): void {
  state.volume = Math.max(0, Math.min(100, Math.round(value)))
  if (audio && !fadeTimer) audio.volume = state.volume / 100
  writePreference(VOLUME_KEY, state.volume === 100 ? null : String(state.volume))
}

export function setBrowserRepeat(repeat: Repeat): void {
  state.repeat = repeat
}

export function stopInBrowser(): void {
  stopPing()
  cancelCrossfade()
  audio?.pause()
  if (audio) audio.removeAttribute('src')
  waveProvider = null
  waveFeedbackListener = null
  isWaveMode = false
  clearSavedSession()
  state.queue = []
  state.index = -1
  state.playing = false
  state.position = 0
  state.lengthMs = null
  state.context = null
  state.origin = null
}
