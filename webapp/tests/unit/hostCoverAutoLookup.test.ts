/**
 * Automatic Host cover lookup orchestration: waits for mediaServer and Host
 * state, rechecks server and track after loading state, follows saved mirror
 * changes for the playing track, ignores initial state and draft changes,
 * retries after an in-flight shared attempt when mirrors change, preserves
 * hasCover, skips lyrics on settings retries, clears statuses and ignores
 * late results of another track.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHostCoverAutoLookup,
  type HostCoverAutoLookup,
  type HostCoverLookupOptions,
} from '../../src/cardmode/hostCoverAutoLookup'
import type { LookupResult, TrackLookup } from '../../src/cardmode/mediaSync'
import { markCoverRemoved, recordLookup } from '../../src/lib/mediaLookup'
import {
  clearTrackCoverFailure,
  trackCoverFailure,
  trackCoverFailureHintKey,
  trackCoverFailureOffersSettings,
} from '../../src/stores/trackCoverStatus'

const LOOKUP_KEY = 'fiio-disc-host.media-lookup.v1'

interface HarnessState {
  mediaServer: boolean
  path: string | null
  config: string
  tracks: Record<string, TrackLookup>
  covers: Record<string, boolean>
}

interface LookupCall {
  track: TrackLookup
  options: HostCoverLookupOptions
  config: string
  resolve: (result: LookupResult) => void
  reject: (error: unknown) => void
}

function makeTrack(path: string): TrackLookup {
  return { path, title: 'Night Drive', artist: 'Northline', album: 'Album', durationMs: 180_000 }
}

function failed(reason: NonNullable<LookupResult['coverReason']>, lyricsFound = false): LookupResult {
  return { coverFound: false, lyricsFound, coverSaved: false, coverReason: reason }
}

function found(coverSaved = true, lyricsFound = false): LookupResult {
  return { coverFound: true, lyricsFound, coverSaved, coverReason: 'found' }
}

function writeMiss(path: string, reason: string, mirrorConfig: string): void {
  let cache: Record<string, unknown>
  try {
    cache = JSON.parse(localStorage.getItem(LOOKUP_KEY) ?? '{}') as Record<string, unknown>
  } catch {
    cache = {}
  }
  cache[`cover:${path}`] = { status: 'miss', at: Date.now(), reason, mirrorConfig }
  localStorage.setItem(LOOKUP_KEY, JSON.stringify(cache))
}

interface Harness {
  state: HarnessState
  lookups: LookupCall[]
  controller: HostCoverAutoLookup
  loadHostState: ReturnType<typeof vi.fn>
  setLoadGate: () => { release: () => void; promise: Promise<void> }
}

function createHarness(overrides: Partial<HarnessState> = {}): Harness {
  const state: HarnessState = {
    mediaServer: true,
    path: '/Music/Track.wav',
    config: 'cfg-a',
    tracks: { '/Music/Track.wav': makeTrack('/Music/Track.wav') },
    covers: {},
    ...overrides,
  }
  const lookups: LookupCall[] = []
  let nextGate: Promise<void> | null = null
  const loadHostState = vi.fn(() => {
    if (nextGate) {
      const promise = nextGate
      nextGate = null
      return promise
    }
    return Promise.resolve()
  })
  const controller = createHostCoverAutoLookup({
    mediaServer: () => state.mediaServer,
    activePath: () => state.path,
    loadHostState,
    snapshot: (path) => state.tracks[path] ?? null,
    hasCover: (track) => Boolean(state.covers[track.path ?? '']),
    mirrorsConfig: () => state.config,
    lookup: (track, options) =>
      new Promise<LookupResult>((resolve, reject) => {
        lookups.push({ track, options, config: state.config, resolve, reject })
      }),
  })
  return {
    state,
    lookups,
    controller,
    loadHostState,
    setLoadGate() {
      let release!: () => void
      const promise = new Promise<void>((resolve) => {
        release = resolve
      })
      nextGate = promise
      return { release, promise }
    },
  }
}

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

beforeEach(() => {
  localStorage.removeItem(LOOKUP_KEY)
  clearTrackCoverFailure()
})

describe('Host cover automatic lookup', () => {
  it('waits for mediaServer readiness and then runs one initial cover and lyrics lookup', async () => {
    const h = createHarness({ mediaServer: false, path: null })
    h.controller.sync(false, null)
    h.state.path = '/Music/Track.wav'
    h.controller.sync(false, '/Music/Track.wav')
    await flush()
    expect(h.loadHostState).not.toHaveBeenCalled()
    expect(h.lookups).toHaveLength(0)

    h.state.mediaServer = true
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    expect(h.loadHostState).toHaveBeenCalledTimes(1)
    expect(h.lookups).toHaveLength(1)
    expect(h.lookups[0]?.track.path).toBe('/Music/Track.wav')
    expect(h.lookups[0]?.options).toEqual({ hasCover: false, hasLyrics: false })
  })

  it('rechecks mediaServer and the current track after loadHostState', async () => {
    const h = createHarness()
    const gate = h.setLoadGate()
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    expect(h.loadHostState).toHaveBeenCalledTimes(1)
    expect(h.lookups).toHaveLength(0)

    // The server becomes unavailable while Host state is loading.
    h.state.mediaServer = false
    h.controller.sync(false, '/Music/Track.wav')
    gate.release()
    await flush()
    expect(h.lookups).toHaveLength(0)

    // Late readiness starts a fresh attempt once the server is back.
    h.state.mediaServer = true
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    expect(h.lookups).toHaveLength(1)

    // A track change during loadHostState discards the old lookup and looks up the new track.
    h.state.tracks['/Music/Other.wav'] = makeTrack('/Music/Other.wav')
    const secondGate = h.setLoadGate()
    h.state.path = '/Music/Other.wav'
    h.controller.sync(true, '/Music/Other.wav')
    await flush()
    expect(secondGate).toBeTruthy()
    h.state.path = '/Music/Third.wav'
    h.state.tracks['/Music/Third.wav'] = makeTrack('/Music/Third.wav')
    h.controller.sync(true, '/Music/Third.wav')
    secondGate.release()
    await flush()
    expect(h.lookups.map((call) => call.track.path)).toEqual(['/Music/Track.wav', '/Music/Third.wav'])
  })

  it('ignores the initial mirror application and drafts, then retries cover only on a saved normalized change', async () => {
    const h = createHarness({ config: 'cfg-a' })
    const gate = h.setLoadGate()
    h.controller.sync(true, '/Music/Track.wav')
    await flush()

    // Host state arrives with a mirror while the first attempt has not started yet.
    h.state.config = 'cfg-b'
    h.controller.mirrorsChanged('cfg-b')
    gate.release()
    await flush()
    expect(h.lookups).toHaveLength(1)
    h.lookups[0]?.resolve(failed('no-mirrors'))
    writeMiss('/Music/Track.wav', 'no-mirrors', 'cfg-b')
    await flush()
    expect(trackCoverFailure.value).toEqual({ path: '/Music/Track.wav', reason: 'no-mirrors' })

    // Saving the same normalized configuration does nothing.
    h.controller.mirrorsChanged('cfg-b')
    await flush()
    expect(h.lookups).toHaveLength(1)

    // A saved change retries the running track with lyrics excluded and hasCover preserved.
    h.state.covers['/Music/Track.wav'] = true
    h.state.config = 'cfg-c'
    h.controller.mirrorsChanged('cfg-c')
    await flush()
    expect(h.lookups).toHaveLength(2)
    expect(h.lookups[1]?.options).toEqual({ hasCover: true, hasLyrics: true })
    h.lookups[1]?.resolve(failed('skipped'))
    await flush()
    expect(trackCoverFailure.value).toBeNull()
  })

  it('retries with the active mirrors after an in-flight attempt finishes instead of losing it to sharing', async () => {
    const h = createHarness({ config: 'cfg-a' })
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    expect(h.lookups).toHaveLength(1)

    // Mirrors change while the first attempt is still running.
    h.state.config = 'cfg-b'
    h.controller.mirrorsChanged('cfg-b')
    await flush()
    expect(h.lookups).toHaveLength(1)

    writeMiss('/Music/Track.wav', 'search-failed', 'cfg-a')
    h.lookups[0]?.resolve(failed('search-failed'))
    await flush()
    expect(h.lookups).toHaveLength(2)
    expect(h.lookups[1]?.options).toEqual({ hasCover: false, hasLyrics: true })
    expect(h.lookups[1]?.config).toBe('cfg-b')
    expect(trackCoverFailure.value).toEqual({ path: '/Music/Track.wav', reason: 'search-failed' })

    h.lookups[1]?.resolve(found())
    await flush()
    expect(trackCoverFailure.value).toBeNull()
    expect(h.lookups).toHaveLength(2)
  })

  it('checks the current configuration after a shared old attempt even without a second change event', async () => {
    const h = createHarness({ config: 'cfg-a' })
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    expect(h.lookups).toHaveLength(1)

    // The active configuration differs from the attempt that just finished.
    h.state.config = 'cfg-b'
    writeMiss('/Music/Track.wav', 'no-match', 'cfg-a')
    h.lookups[0]?.resolve(failed('no-match'))
    await flush()
    expect(h.lookups).toHaveLength(2)
    expect(h.lookups[1]?.options.hasLyrics).toBe(true)
    h.lookups[1]?.resolve(found())
    await flush()
  })

  it('sets the failure status with an applicable hint and clears it on success, removal and path change', async () => {
    const h = createHarness({ config: 'cfg-a' })
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    writeMiss('/Music/Track.wav', 'no-mirrors', 'cfg-a')
    h.lookups[0]?.resolve(failed('no-mirrors'))
    await flush()
    expect(trackCoverFailure.value).toEqual({ path: '/Music/Track.wav', reason: 'no-mirrors' })
    expect(trackCoverFailureHintKey('no-mirrors')).toBe('cover_status_no_mirrors')
    expect(trackCoverFailureOffersSettings('no-mirrors')).toBe(true)
    expect(trackCoverFailureHintKey('no-match')).toBe('cover_status_no_match')
    expect(trackCoverFailureOffersSettings('no-match')).toBe(false)
    expect(trackCoverFailureHintKey('thumbnails-failed')).toBe('cover_status_thumbnails_failed')
    expect(trackCoverFailureHintKey('unknown')).toBe('cover_status_unknown')

    // Removal clears the status.
    markCoverRemoved('/Music/Track.wav')
    expect(trackCoverFailure.value).toBeNull()

    // Success clears the status.
    h.state.covers['/Music/Track.wav'] = false
    h.state.config = 'cfg-b'
    h.controller.mirrorsChanged('cfg-b')
    await flush()
    expect(h.lookups).toHaveLength(2)
    h.lookups[1]?.resolve(found())
    await flush()
    expect(trackCoverFailure.value).toBeNull()

    // Another failure then a track change clears the status at once.
    h.state.path = null
    h.state.covers['/Music/Track.wav'] = false
    h.controller.sync(false, null)
    h.state.mediaServer = true
    h.state.path = '/Music/Track.wav'
    h.state.config = 'cfg-c'
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    const failureCall = h.lookups.at(-1)
    writeMiss('/Music/Track.wav', 'unknown', 'cfg-c')
    failureCall?.resolve(failed('unknown'))
    await flush()
    expect(trackCoverFailure.value?.reason).toBe('unknown')

    h.state.tracks['/Music/Track.wav'] = makeTrack('/Music/Track.wav')
    h.state.tracks['/Music/Next.wav'] = makeTrack('/Music/Next.wav')
    h.state.path = '/Music/Next.wav'
    h.controller.sync(true, '/Music/Next.wav')
    expect(trackCoverFailure.value).toBeNull()
    await flush()
    h.lookups.at(-1)?.resolve(found())
    await flush()
  })

  it('ignores late results of a previous track and does not overwrite the current status', async () => {
    const h = createHarness({ config: 'cfg-a' })
    h.state.tracks['/Music/Other.wav'] = makeTrack('/Music/Other.wav')
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    expect(h.lookups).toHaveLength(1)

    h.state.path = '/Music/Other.wav'
    h.controller.sync(true, '/Music/Other.wav')
    await flush()
    expect(h.lookups).toHaveLength(2)

    // The new track fails first.
    writeMiss('/Music/Other.wav', 'no-results', 'cfg-a')
    h.lookups[1]?.resolve(failed('no-results'))
    await flush()
    expect(trackCoverFailure.value).toEqual({ path: '/Music/Other.wav', reason: 'no-results' })

    // The old track's late failure must not replace it.
    h.lookups[0]?.resolve(failed('search-failed'))
    await flush()
    expect(trackCoverFailure.value).toEqual({ path: '/Music/Other.wav', reason: 'no-results' })

    // Nor does a late success of another track clear it.
    recordLookup('cover', '/Music/Track.wav', 'ok')
    expect(trackCoverFailure.value).toEqual({ path: '/Music/Other.wav', reason: 'no-results' })
  })

  it('reports a thrown lookup as the error failure status', async () => {
    const h = createHarness({ config: 'cfg-a' })
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    h.lookups[0]?.reject(new Error('network'))
    await flush()
    expect(trackCoverFailure.value).toEqual({ path: '/Music/Track.wav', reason: 'error' })
  })

  it('does not trigger another attempt for drafts or before a track attempt starts', async () => {
    const h = createHarness({ config: 'cfg-a' })
    h.controller.mirrorsChanged('cfg-draft')
    await flush()
    expect(h.lookups).toHaveLength(0)

    const gate = h.setLoadGate()
    h.controller.sync(true, '/Music/Track.wav')
    await flush()
    h.state.config = 'cfg-b'
    h.controller.mirrorsChanged('cfg-b')
    gate.release()
    await flush()
    expect(h.lookups).toHaveLength(1)

    // Once the first attempt finishes, a saved mirror change retries with the positive hint kept.
    h.state.covers['/Music/Track.wav'] = true
    writeMiss('/Music/Track.wav', 'search-failed', 'cfg-b')
    h.lookups[0]?.resolve(failed('search-failed'))
    await flush()
    h.state.config = 'cfg-c'
    h.controller.mirrorsChanged('cfg-c')
    await flush()
    expect(h.lookups).toHaveLength(2)
    expect(h.lookups[1]?.options).toEqual({ hasCover: true, hasLyrics: true })
    h.lookups[1]?.resolve(failed('skipped'))
    await flush()
  })
})

describe('track cover failure hints', () => {
  it('provides a localized hint key and settings link rule for every failure reason', () => {
    expect(trackCoverFailureHintKey('search-failed')).toBe('cover_status_search_failed')
    expect(trackCoverFailureHintKey('timeout')).toBe('cover_status_timeout')
    expect(trackCoverFailureHintKey('thumbnails-failed')).toBe('cover_status_thumbnails_failed')
    expect(trackCoverFailureHintKey('no-results')).toBe('cover_status_no_results')
    expect(trackCoverFailureHintKey('error')).toBe('cover_status_error')
    expect(trackCoverFailureOffersSettings('search-failed')).toBe(true)
    expect(trackCoverFailureOffersSettings('timeout')).toBe(true)
    expect(trackCoverFailureOffersSettings('error')).toBe(true)
    expect(trackCoverFailureOffersSettings('thumbnails-failed')).toBe(false)
    expect(trackCoverFailureOffersSettings('unknown')).toBe(false)
    expect(trackCoverFailureOffersSettings('no-results')).toBe(false)
  })
})
