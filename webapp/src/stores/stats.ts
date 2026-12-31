/**
 * Listening statistics store persisted in localStorage.
 *
 * A track play is counted once per session when the user has listened for:
 *   - >= 30 seconds, OR
 *   - >= 80% of the track's known duration.
 *
 * Total listening time (ms) accumulates continuously while playing (seeks and
 * background jumps > 2.5s are ignored). Daily buckets power the activity chart.
 */
import { computed, reactive, readonly, watch } from 'vue'
import { t } from '../i18n'
import { browserPlayback, browserTrack } from './browser'
import { onHostStatsSynced, pushHostStats, type ListeningStatsPayload } from './hostState'
import { trackByPath } from './library'

export interface TrackStat {
  path: string
  plays: number
  totalMs: number
  lastPlayedAt: number
  title: string
  artist: string
  album: string
  genre: string
}

export interface DayStat {
  plays: number
  ms: number
}

interface StatsPayload {
  version: number
  byPath: Record<string, TrackStat>
  byDay: Record<string, DayStat>
}

const STORAGE_KEY = 'fiio-disc-host.stats.v1'
const PLAY_THRESHOLD_MS = 30_000
const PLAY_THRESHOLD_RATIO = 0.8

const state = reactive<{
  byPath: Record<string, TrackStat>
  byDay: Record<string, DayStat>
}>({
  byPath: {},
  byDay: {},
})

export const listeningStats = readonly(state)

function todayKey(ts = Date.now()): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function load(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const data = JSON.parse(raw) as Partial<StatsPayload>
    if (data.byPath && typeof data.byPath === 'object') state.byPath = data.byPath
    if (data.byDay && typeof data.byDay === 'object') state.byDay = data.byDay
  } catch {
    // Ignore corrupt localStorage data.
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
function flushStats(): void {
  if (saveTimer === null) return
  clearTimeout(saveTimer)
  saveTimer = null
  const payload: StatsPayload = { version: 1, byPath: state.byPath, byDay: state.byDay }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore quota errors.
  }
  pushHostStats({ byPath: { ...state.byPath }, byDay: { ...state.byDay } })
}

function scheduleSave(immediate = false): void {
  saveTimer ??= setTimeout(flushStats, 15_000)
  if (immediate) flushStats()
}

function mergeRemoteStats(remote: ListeningStatsPayload): void {
  let changed = false
  for (const [k, v] of Object.entries<TrackStat | null>(remote.byPath)) {
    if (!v || typeof v !== 'object') continue
    const local = state.byPath[k]
    if (!local || v.totalMs > local.totalMs || v.plays > local.plays || v.lastPlayedAt > local.lastPlayedAt) {
      state.byPath[k] = {
        ...v,
        plays: Math.max(local?.plays ?? 0, Number.isFinite(v.plays) ? v.plays : 0),
        totalMs: Math.max(local?.totalMs ?? 0, Number.isFinite(v.totalMs) ? v.totalMs : 0),
        lastPlayedAt: Math.max(local?.lastPlayedAt ?? 0, Number.isFinite(v.lastPlayedAt) ? v.lastPlayedAt : 0),
      }
      changed = true
    }
  }
  for (const [k, v] of Object.entries<DayStat | null>(remote.byDay)) {
    if (!v || typeof v !== 'object') continue
    const local = state.byDay[k]
    if (!local || v.ms > local.ms || v.plays > local.plays) {
      state.byDay[k] = {
        plays: Math.max(local?.plays ?? 0, Number.isFinite(v.plays) ? v.plays : 0),
        ms: Math.max(local?.ms ?? 0, Number.isFinite(v.ms) ? v.ms : 0),
      }
      changed = true
    }
  }
  if (changed) {
    try {
      const payload: StatsPayload = { version: 1, byPath: state.byPath, byDay: state.byDay }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
    } catch {
      // Ignore quota errors.
    }
  }
}

/* Active tracking state */
let trackerStarted = false
let trackedPath: string | null = null
let heardThisSessionMs = 0
let countedThisSession = false
let lastWallAt = 0

function tick(): void {
  const now = Date.now()
  const track = browserTrack.value
  const path = track?.path ?? null

  if (path !== trackedPath) {
    trackedPath = path
    heardThisSessionMs = 0
    countedThisSession = false
    lastWallAt = now
    return
  }

  if (!path || !track || !browserPlayback.playing) {
    lastWallAt = now
    return
  }

  const delta = lastWallAt > 0 ? now - lastWallAt : 0
  lastWallAt = now
  if (delta <= 0 || delta > 2500) return

  const full = trackByPath.value.get(path)
  const existing = state.byPath[path] ?? {
    path,
    plays: 0,
    totalMs: 0,
    lastPlayedAt: now,
    title: full?.title ?? track.title,
    artist: full?.artist ?? track.artist ?? '',
    album: full?.album ?? track.album ?? '',
    genre: full?.genre ?? '',
  }
  existing.totalMs += delta
  existing.lastPlayedAt = now
  if (full) {
    existing.title = full.title
    existing.artist = full.artist ?? existing.artist
    existing.album = full.album ?? existing.album
    existing.genre = full.genre ?? existing.genre
  }
  state.byPath[path] = existing

  const dayKey = todayKey(now)
  const day = state.byDay[dayKey] ?? { plays: 0, ms: 0 }
  day.ms += delta
  state.byDay[dayKey] = day

  heardThisSessionMs += delta
  const durMs = browserPlayback.lengthMs ?? full?.durationMs ?? track.durationMs ?? 0
  const reachedTime = heardThisSessionMs >= PLAY_THRESHOLD_MS
  const reachedRatio = durMs > 0 && heardThisSessionMs >= durMs * PLAY_THRESHOLD_RATIO

  if (!countedThisSession && (reachedTime || reachedRatio)) {
    countedThisSession = true
    existing.plays += 1
    day.plays += 1
    scheduleSave(true)
  } else {
    scheduleSave(false)
  }
}

export function startStatsTracker(): void {
  if (trackerStarted || typeof window === 'undefined') return
  trackerStarted = true
  load()
  onHostStatsSynced(mergeRemoteStats)
  let clock: ReturnType<typeof setInterval> | undefined
  watch(
    () => browserPlayback.playing,
    (playing) => {
      if (playing) {
        lastWallAt = Date.now()
        clock = setInterval(tick, 1000)
      } else {
        clearInterval(clock)
        clock = undefined
        flushStats()
      }
    },
    { immediate: true },
  )
  window.addEventListener('pagehide', flushStats)
  window.addEventListener('beforeunload', flushStats)
}

export function resetListeningStats(): void {
  state.byPath = {}
  state.byDay = {}
  scheduleSave(true)
}

export const totalListeningMs = computed(() => Object.values(state.byPath).reduce((sum, item) => sum + item.totalMs, 0))
export const totalPlays = computed(() => Object.values(state.byPath).reduce((sum, item) => sum + item.plays, 0))
export const uniqueTracksPlayed = computed(() => Object.keys(state.byPath).length)
export const activeDaysCount = computed(() => Object.values(state.byDay).filter((d) => d.ms > 0 || d.plays > 0).length)

export function formatListenTime(ms: number): string {
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return t('stats_seconds', { count: totalSec })
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return t('stats_minutes', { count: totalMin })
  const hrs = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  const hours = t('stats_hours', { count: hrs })
  return mins > 0 ? `${hours} ${t('stats_minutes', { count: mins })}` : hours
}
