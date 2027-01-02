/**
 * Automatic cover/lyrics lookup wiring for Host playback in this browser.
 *
 * The lookup waits for the media server to be ready, loads the Host state
 * before the first attempt, rechecks both the server and the track after that
 * load, and follows saved changes of the normalized Invidious mirrors for the
 * track already playing. Draft input does not touch the Host state, and the
 * initial state application is not treated as a settings change.
 *
 * If mirrors change while a lookup is still running, the old attempt finishes
 * first and the active configuration is checked again afterwards, so a shared
 * in-flight cover promise (shareCoverLookup) cannot swallow the retry. Settings
 * retries only look for a cover (lyrics are not requested again), while the
 * positive hasCover hint is kept on every attempt. Results of a track that is
 * no longer current are ignored.
 */
import { lookupRecord } from '../lib/mediaLookup'
import { clearTrackCoverFailure, isTrackCoverFailureReason, setTrackCoverFailure } from '../stores/trackCoverStatus'
import type { LookupResult, TrackLookup } from './mediaSync'

export interface HostCoverLookupOptions {
  hasCover: boolean
  hasLyrics: boolean
}

export interface HostCoverAutoLookupDeps {
  mediaServer(): boolean
  activePath(): string | null
  loadHostState(): Promise<void>
  snapshot(path: string): TrackLookup | null
  hasCover(track: TrackLookup): boolean
  mirrorsConfig(): string
  lookup(track: TrackLookup, options: HostCoverLookupOptions): Promise<LookupResult>
}

export interface HostCoverAutoLookup {
  /** The media-server readiness or current browser track changed. */
  sync(mediaServer: boolean, path: string | null): void
  /** The saved, normalized mirror configuration changed. */
  mirrorsChanged(config: string): void
  dispose(): void
}

interface RunToken {
  generation: number
  rerun: boolean
}

export function createHostCoverAutoLookup(deps: HostCoverAutoLookupDeps): HostCoverAutoLookup {
  let disposed = false
  let activePath: string | null = null
  let generation = 0
  let attemptStarted = false
  let settled = false
  let currentRun: RunToken | null = null
  let lastMirrorConfig = deps.mirrorsConfig()

  const stillActive = (gen: number, path: string): boolean =>
    !disposed && gen === generation && activePath === path && deps.mediaServer() && deps.activePath() === path

  function applyResult(path: string, result: LookupResult, hadCover: boolean): void {
    if (result.coverFound || hadCover) {
      clearTrackCoverFailure(path)
      return
    }
    const reason = result.coverReason
    if (reason === 'found' || reason === 'removed' || reason === 'local' || reason === 'cached') {
      clearTrackCoverFailure(path)
      return
    }
    if (isTrackCoverFailureReason(reason)) setTrackCoverFailure(path, reason)
  }

  function retryForConfig(path: string, result: LookupResult, hadCover: boolean): boolean {
    if (result.coverFound || hadCover) return false
    if (!isTrackCoverFailureReason(result.coverReason)) return false
    const record = lookupRecord('cover', path)
    if (!record || record.status !== 'miss' || typeof record.mirrorConfig !== 'string') return false
    return record.mirrorConfig !== deps.mirrorsConfig()
  }

  async function runLoop(gen: number, path: string, kind: 'track' | 'mirrors'): Promise<void> {
    const token: RunToken = { generation: gen, rerun: false }
    currentRun = token
    let first = true
    let needsHostState = kind === 'track'
    try {
      while (!disposed && gen === generation && activePath === path) {
        if (needsHostState) {
          needsHostState = false
          await deps.loadHostState()
          // The Host state might have changed which server or track is current.
          if (!stillActive(gen, path)) return
        }
        if (!stillActive(gen, path)) return
        const track = deps.snapshot(path)
        if (!track) return
        const hasCover = deps.hasCover(track)
        const allowLyrics = first && kind === 'track'
        attemptStarted = true
        let result: LookupResult
        try {
          result = await deps.lookup(track, { hasCover, hasLyrics: !allowLyrics })
        } catch {
          if (!stillActive(gen, path)) return
          result = { coverFound: false, lyricsFound: false, coverSaved: false, coverReason: 'error' }
        }
        if (!stillActive(gen, path)) return
        const rerun = token.rerun
        token.rerun = false
        applyResult(path, result, hasCover)
        first = false
        if (result.coverFound || hasCover) {
          settled = true
          token.rerun = false
          return
        }
        if (result.coverReason === 'removed' || result.coverReason === 'local' || result.coverReason === 'cached') {
          settled = true
          token.rerun = false
          return
        }
        if (!rerun && !retryForConfig(path, result, hasCover)) return
        // Mirrors changed while the attempt was running or since the saved
        // miss; try the active configuration, cover only.
      }
    } finally {
      if (currentRun === token) currentRun = null
      if (token.rerun && !settled && stillActive(gen, path)) {
        token.rerun = false
        void runLoop(gen, path, 'mirrors')
      }
    }
  }

  function sync(mediaServer: boolean, path: string | null): void {
    if (disposed) return
    const next = mediaServer && path ? path : null
    if (next === activePath) return
    const previous = activePath
    activePath = next
    generation++
    attemptStarted = false
    settled = false
    currentRun = null
    lastMirrorConfig = deps.mirrorsConfig()
    if (previous && previous !== next) clearTrackCoverFailure(previous)
    if (!next) {
      clearTrackCoverFailure()
      return
    }
    // A new track never inherits the previous track's status.
    clearTrackCoverFailure()
    void runLoop(generation, next, 'track')
  }

  function mirrorsChanged(config: string): void {
    if (disposed) return
    if (config === lastMirrorConfig) return
    lastMirrorConfig = config
    // Initial Host state application before the first attempt: the pending
    // attempt will use the loaded configuration, so no duplicate lookup runs.
    if (!activePath || !deps.mediaServer() || !attemptStarted || settled) return
    if (currentRun && currentRun.generation === generation) {
      currentRun.rerun = true
      return
    }
    void runLoop(generation, activePath, 'mirrors')
  }

  function dispose(): void {
    disposed = true
    generation++
    activePath = null
    currentRun = null
  }

  return { sync, mirrorsChanged, dispose }
}
