import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { neutralWaveFeatures, type WaveFeatures } from '../../src/domain/waveFeatures'
import type { LibraryTrack } from '../../src/domain/track'
import type { WavePreferences } from '../../src/domain/wavePreferences'

type Provider = (tail: { path?: string | null } | null, existingPaths: ReadonlySet<string>) => LibraryTrack | null

interface PlaybackFixture {
  queue: { path: string | null }[]
  index: number
  lengthMs: number
  position: number
  playing: boolean
}

interface HostFixture {
  hostState: {
    likes: string[]
    playlists: { name: string; paths: string[] }[]
    listeningStats: { byPath: Record<string, { plays?: number; lastPlayedAt?: number }> } | null
  }
}

interface FixtureCtl {
  provider: Provider | null
  feedback: ((feedback: { path: string; outcome: string; ratio: number }) => void) | null
  wave: boolean
  played: (string | null)[][]
  playback: PlaybackFixture | null
  similarity: (path: string, seed: string | null) => number
  rebuilds: number
  indexFeatures: Map<string, { sig: string; features: WaveFeatures }>
  indexRevision: { value: number } | null
  indexListeners: Set<() => void>
}

const ctl = vi.hoisted<FixtureCtl>(() => ({
  provider: null,
  feedback: null,
  wave: false,
  played: [],
  playback: null,
  similarity: () => 0,
  rebuilds: 0,
  indexFeatures: new Map(),
  indexRevision: null,
  indexListeners: new Set(),
}))

vi.mock('../../src/stores/library', async () => {
  const { ref } = await import('vue')
  return { tracks: ref([]) }
})

vi.mock('../../src/stores/hostState', async () => {
  const { computed, reactive } = await import('vue')
  const state = reactive({
    likes: [] as string[],
    playlists: [] as { name: string; paths: string[] }[],
    listeningStats: null as HostFixture['hostState']['listeningStats'],
  })
  return {
    hostState: state,
    likedSet: computed(() => new Set(state.likes)),
    dislikedSet: computed(() => {
      const playlist = state.playlists.find((item) => item.name.toLowerCase() === 'disliked')
      return new Set(playlist?.paths ?? [])
    }),
    toggleDislike: vi.fn(),
  }
})

vi.mock('../../src/stores/browser', async () => {
  const { computed, reactive } = await import('vue')
  const playback = reactive({
    queue: [] as { path: string | null }[],
    index: -1,
    lengthMs: 0,
    position: 0,
    playing: false,
  })
  ctl.playback = playback
  const browserTrack = computed(() => playback.queue[playback.index] ?? null)
  let waveTimer: ReturnType<typeof setTimeout> | undefined
  const row = (track: { path?: string | null } | null) => ({ path: track?.path ?? null })
  const topUp = () => {
    clearTimeout(waveTimer)
    if (!ctl.provider || playback.index < 0 || playback.queue.length - playback.index > 8) return
    waveTimer = setTimeout(() => {
      if (!ctl.provider) return
      const existing = new Set(playback.queue.map((item) => item.path).filter((path): path is string => Boolean(path)))
      const next = ctl.provider(playback.queue.at(-1) ?? null, existing)
      if (!next) return
      playback.queue.push(row(next))
      topUp()
    }, 0)
  }
  return {
    browserCanPlay: (path: string | null) => Boolean(path && /\.(mp3|flac|wav|m4a|aac|ogg)$/i.test(path)),
    browserIsWave: () => ctl.wave,
    browserPlayback: playback,
    browserTrack,
    playInBrowser: vi.fn(
      (queue: { path: string | null }[], index: number, _context?: unknown, options?: { keepWave?: boolean }) => {
        clearTimeout(waveTimer)
        ctl.wave = options?.keepWave === true
        if (!options?.keepWave) ctl.provider = null
        playback.queue = [...queue]
        playback.index = index
        ctl.played.push(queue.map((item) => item.path))
      },
    ),
    rebuildWaveAhead: vi.fn(() => {
      if (!ctl.wave || playback.index < 0 || !ctl.provider) return
      ctl.rebuilds += 1
      playback.queue.splice(playback.index + 1)
      const existing = new Set(playback.queue.map((item) => item.path).filter((path): path is string => Boolean(path)))
      const immediate = ctl.provider(playback.queue.at(-1) ?? null, existing)
      if (immediate) playback.queue.push(row(immediate))
      topUp()
    }),
    setBrowserWaveFeedback: vi.fn((listener: typeof ctl.feedback) => {
      ctl.feedback = listener
    }),
    setBrowserWaveProvider: vi.fn((provider: typeof ctl.provider) => {
      ctl.provider = provider
    }),
  }
})

vi.mock('../../src/stores/clap', async () => {
  const { ref } = await import('vue')
  return {
    clapStats: ref({ waveReady: false }),
    hydrateClapIndex: vi.fn(),
    ensureClapIndexLoaded: vi.fn(async () => {}),
    createWaveScorer: () => (path: string, seed: string | null) => ctl.similarity(path, seed),
  }
})

vi.mock('../../src/stores/waveIndexing', async () => {
  const { ref } = await import('vue')
  const revision = ref(0)
  ctl.indexRevision = revision
  ctl.indexFeatures = new Map()
  return {
    waveIndexRevision: revision,
    indexedWaveFeatures: (path: string, sig: string) => {
      const item = ctl.indexFeatures.get(path)
      return item && item.sig === sig ? item.features : null
    },
    onWaveIndexUpdate: (listener: () => void) => {
      ctl.indexListeners.add(listener)
      return () => ctl.indexListeners.delete(listener)
    },
    __resetWaveIndexMock: () => ctl.indexListeners.clear(),
  }
})

const KEY = 'fiio-disc-host.wave-preferences.v2'
const LEGACY_KEY = 'fiio-disc-host.wave-preferences.v1'
const NOW = 1_800_000_000_000

const track = (id: number, overrides: Partial<LibraryTrack> = {}): LibraryTrack => ({
  id,
  fileName: `${id}.mp3`,
  title: `Track ${id}`,
  artist: `Artist ${id}`,
  album: `Album ${id}`,
  albumArtist: null,
  genre: 'Neutral',
  path: `/music/${id}.mp3`,
  queuePosition: null,
  durationMs: 180_000,
  discNumber: null,
  trackNumber: id,
  addedAt: id,
  ...overrides,
})

const bumpIndex = (): void => {
  if (ctl.indexRevision) ctl.indexRevision.value++
  for (const listener of [...ctl.indexListeners]) listener()
}
const sigOf = (item: LibraryTrack): string => `${Math.round(item.durationMs ?? 0)}:${Math.round(item.addedAt ?? 0)}`
const featuresWith = (patch: (features: WaveFeatures) => void): WaveFeatures => {
  const features = neutralWaveFeatures()
  patch(features)
  return features
}
const moodFeatures = (mood: keyof WaveFeatures['moods'], strength = 0.6): WaveFeatures =>
  featuresWith((features) => {
    features.moods[mood] = { strength, confidence: 'high', evidence: [] }
  })
const activityFeatures = (activity: keyof WaveFeatures['activities'], strength = 0.6): WaveFeatures =>
  featuresWith((features) => {
    features.activities[activity] = { strength, confidence: 'high', evidence: [] }
  })
const languageFeatures = (value: WaveFeatures['language']['value']): WaveFeatures =>
  featuresWith((features) => {
    features.language = {
      value,
      confidence: 'high',
      source: value === 'ru' || value === 'foreign' ? 'text' : value === 'instrumental' ? 'instrumental' : 'none',
    }
    features.instrumental = value === 'instrumental'
  })
const indexTrack = (item: LibraryTrack, features: WaveFeatures): void => {
  if (!item.path) throw new Error('track has no path')
  ctl.indexFeatures.set(item.path, { sig: sigOf(item), features })
}
const seedMixedMoods = (items: readonly LibraryTrack[]): void => {
  for (const [index, item] of items.entries()) indexTrack(item, moodFeatures(index % 2 === 0 ? 'energetic' : 'calm'))
}

interface RestoredSession {
  queue: { path: string | null }[]
  index: number
  position?: number
  playing?: boolean
}

interface SetupOptions {
  prefs?: Partial<WavePreferences>
  savedPrefs?: WavePreferences
  restored?: RestoredSession
  likes?: string[]
  disliked?: string[]
  listeningStats?: HostFixture['hostState']['listeningStats']
  clapReady?: boolean
  similarity?: (path: string, seed: string | null) => number
}

const createdWaves: { disposeWavePlayback: () => void }[] = []

async function setup(libTracks: LibraryTrack[], options: SetupOptions = {}) {
  vi.resetModules()
  ctl.indexFeatures = new Map()
  ctl.indexListeners.clear()
  if (ctl.indexRevision) ctl.indexRevision.value = 0
  ctl.provider = null
  ctl.feedback = null
  ctl.wave = false
  ctl.played = []
  ctl.rebuilds = 0
  ctl.similarity = options.similarity ?? (() => 0)
  localStorage.removeItem(KEY)
  localStorage.removeItem(LEGACY_KEY)
  if (options.savedPrefs) localStorage.setItem(KEY, JSON.stringify(options.savedPrefs))

  const library = (await import('../../src/stores/library')) as unknown as { tracks: { value: LibraryTrack[] } }
  library.tracks.value = libTracks
  const host = (await import('../../src/stores/hostState')) as unknown as HostFixture
  host.hostState.likes.splice(0)
  host.hostState.playlists.splice(0)
  host.hostState.listeningStats = null
  if (options.likes) host.hostState.likes.push(...options.likes)
  if (options.disliked) host.hostState.playlists.push({ name: 'Disliked', paths: [...options.disliked] })
  if (options.listeningStats) host.hostState.listeningStats = options.listeningStats
  const browser = (await import('../../src/stores/browser')) as unknown as {
    browserPlayback: PlaybackFixture
  }
  browser.browserPlayback.queue = []
  browser.browserPlayback.index = -1
  browser.browserPlayback.lengthMs = 0
  browser.browserPlayback.position = 0
  browser.browserPlayback.playing = false
  ctl.playback = browser.browserPlayback
  const clap = (await import('../../src/stores/clap')) as unknown as { clapStats: { value: { waveReady: boolean } } }
  clap.clapStats.value = { waveReady: options.clapReady === true }
  const preferences = await import('../../src/stores/wavePreferences')
  if (!options.savedPrefs) {
    preferences.resetWavePreferences()
    const prefs = options.prefs
    if (prefs?.mood) preferences.setWavePreference('mood', prefs.mood)
    if (prefs?.language) preferences.setWavePreference('language', prefs.language)
    if (prefs?.familiarity) preferences.setWavePreference('familiarity', prefs.familiarity)
    if (prefs?.activity) preferences.setWavePreference('activity', prefs.activity)
  }
  if (options.restored) {
    browser.browserPlayback.queue = options.restored.queue.map((item) => ({ path: item.path }))
    browser.browserPlayback.index = options.restored.index
    browser.browserPlayback.position = options.restored.position ?? 0
    browser.browserPlayback.playing = options.restored.playing ?? false
    ctl.wave = true
  }
  const wave = await import('../../src/stores/wavePlayback')
  createdWaves.push(wave)
  return { wave, library, host, preferences }
}

function randomSequence(values: number[]) {
  const spy = vi.spyOn(Math, 'random')
  spy.mockClear()
  let index = 0
  spy.mockImplementation(() => {
    const value = values[index]
    if (value === undefined) throw new Error('Math.random called more times than expected')
    index += 1
    return value
  })
  return spy
}

const previewRandom = (picks: number[], roll = 0): number[] =>
  picks.flatMap((candidates) => [...Array.from({ length: candidates }, () => 0.5), roll])

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
})

afterEach(() => {
  while (createdWaves.length) createdWaves.pop()?.disposeWavePlayback()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.removeItem(KEY)
  localStorage.removeItem(LEGACY_KEY)
})

describe('wave pickNext with a neutral profile', () => {
  it('keeps the original draw and the same number of random calls', async () => {
    const tracks = [track(1), track(2), track(3), track(4)]
    const { wave } = await setup(tracks)
    // Four candidate jitters and one roulette roll; the original draws the second track.
    const random = randomSequence([0, 0.5, 1, 0.25, 0.5])
    wave.startWave()
    expect(ctl.played).toEqual([['/music/2.mp3']])
    expect(random).toHaveBeenCalledTimes(5)
  })

  it('builds the preview in the original order with the same random calls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tracks = [track(1), track(2), track(3), track(4)]
    const { wave } = await setup(tracks)
    const random = randomSequence(previewRandom([4, 3, 2]))
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual([
      '/music/1.mp3',
      '/music/2.mp3',
      '/music/3.mp3',
      '/music/4.mp3',
    ])
    expect(random).toHaveBeenCalledTimes(12)
  })
})

describe('wave pickNext with a tuned profile', () => {
  it('applies the preference before the top-12 cutoff with 13+ candidates', async () => {
    const tracks = [...Array.from({ length: 12 }, (_, index) => track(index + 1)), track(13)]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
    indexTrack(tracks[12] as LibraryTrack, moodFeatures('energetic'))
    const random = randomSequence([...Array.from({ length: 13 }, () => 0.5), 0])
    wave.startWave()
    expect(ctl.played).toEqual([['/music/13.mp3']])
    expect(random).toHaveBeenCalledTimes(14)
  })

  it('gives the same direction at equal CLAP similarity and without CLAP', async () => {
    const tracks = [...Array.from({ length: 12 }, (_, index) => track(index + 1)), track(13)]
    const similarity = vi.fn(() => 0.5)
    const withClap = await setup(tracks, {
      prefs: { mood: 'energetic' },
      clapReady: true,
      similarity,
    })
    indexTrack(tracks[12] as LibraryTrack, moodFeatures('energetic'))
    randomSequence([...Array.from({ length: 13 }, () => 0.5), 0])
    withClap.wave.startWave()
    expect(similarity).toHaveBeenCalledTimes(13)
    const clapChoice = ctl.played.at(-1)?.[0]

    const withoutClap = await setup(tracks, { prefs: { mood: 'energetic' } })
    indexTrack(tracks[12] as LibraryTrack, moodFeatures('energetic'))
    randomSequence([...Array.from({ length: 13 }, () => 0.5), 0])
    withoutClap.wave.startWave()
    const plainChoice = ctl.played.at(-1)?.[0]

    expect(clapChoice).toBe('/music/13.mp3')
    expect(plainChoice).toBe(clapChoice)
  })

  it('handles an empty library and a single-track collection', async () => {
    const empty = await setup([])
    const noCalls = randomSequence([])
    empty.wave.startWave()
    expect(ctl.played).toEqual([])
    expect(noCalls).not.toHaveBeenCalled()

    const single = await setup([track(1, { title: 'Calm' })], { prefs: { mood: 'energetic' } })
    const singleNoCalls = randomSequence([])
    single.wave.startWave()
    expect(ctl.played).toEqual([['/music/1.mp3']])
    expect(singleNoCalls).not.toHaveBeenCalled()
  })

  it('still chooses among tracks that only mismatch the profile', async () => {
    const tracks = [track(1), track(2), track(3)]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
    for (const item of tracks) indexTrack(item, moodFeatures('calm'))
    randomSequence([0.5, 0.5, 0.5, 0])
    wave.startWave()
    expect(ctl.played).toEqual([['/music/1.mp3']])
  })

  it('filters dislikes and unsupported formats before weighing', async () => {
    const good = track(1)
    const disliked = track(2)
    const unsupported = track(3, { path: '/music/3.ape' })
    const noPath = track(4, { path: null })
    const other = track(5)
    const { wave } = await setup([good, disliked, unsupported, noPath, other], {
      prefs: { mood: 'energetic' },
      disliked: ['/music/2.mp3'],
    })
    indexTrack(good, moodFeatures('energetic'))
    expect(wave.playableMusic.value.map((item) => item.path)).toEqual(['/music/1.mp3', '/music/5.mp3'])
    randomSequence([0.5, 0.5, 0])
    wave.startWave()
    expect(ctl.played).toEqual([['/music/1.mp3']])

    const onlyFiltered = await setup([unsupported, disliked], {
      prefs: { mood: 'energetic' },
      disliked: ['/music/2.mp3'],
    })
    const noCalls = randomSequence([])
    onlyFiltered.wave.startWave()
    expect(ctl.played).toEqual([])
    expect(noCalls).not.toHaveBeenCalled()
  })

  it('reaches language and activity axes through pickNext', async () => {
    const plain = track(1)
    const instrumentalTrack = track(2)
    const instrumental = await setup([plain, instrumentalTrack], {
      prefs: { language: 'instrumental' },
    })
    indexTrack(instrumentalTrack, languageFeatures('instrumental'))
    randomSequence([0.5, 0.5, 0])
    instrumental.wave.startWave()
    expect(ctl.played.at(-1)?.[0]).toBe('/music/2.mp3')

    const neutral = track(1)
    const workoutTrack = track(2)
    const workout = await setup([neutral, workoutTrack], {
      prefs: { activity: 'workout' },
    })
    indexTrack(workoutTrack, activityFeatures('workout'))
    randomSequence([0.5, 0.5, 0])
    workout.wave.startWave()
    expect(ctl.played.at(-1)?.[0]).toBe('/music/2.mp3')
  })
})

describe('wave playback entry points', () => {
  it('uses the current profile through prepareWave and refreshPreview', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tracks = [track(1), track(2), track(3), track(4)]
    const { wave, preferences } = await setup(tracks)
    indexTrack(tracks[3] as LibraryTrack, moodFeatures('energetic'))
    randomSequence([...previewRandom([4, 3, 2]), ...previewRandom([4, 3, 2])])
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')

    preferences.setWavePreference('mood', 'energetic')
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual([
      '/music/4.mp3',
      '/music/1.mp3',
      '/music/2.mp3',
      '/music/3.mp3',
    ])
  })

  it('uses the profile in nextInWave and excludes already queued tracks', async () => {
    const seed = track(1)
    const neutral = track(2)
    const preferred = track(3)
    const { wave } = await setup([seed, neutral, preferred], { prefs: { mood: 'energetic' } })
    indexTrack(seed, moodFeatures('calm'))
    indexTrack(preferred, moodFeatures('energetic'))
    wave.playTrack(seed)
    const provider = ctl.provider
    expect(provider).not.toBeNull()
    if (!provider) throw new Error('provider was not installed')
    randomSequence([0.5, 0.5, 0])
    const next = provider({ path: seed.path }, new Set(['/music/1.mp3']))
    expect(next?.path).toBe('/music/3.mp3')
  })

  it('uses the profile in skipNext and moves off the skipped track', async () => {
    const current = track(1)
    const neutral = track(2)
    const preferred = track(3)
    const { wave } = await setup([current, neutral, preferred], { prefs: { mood: 'energetic' } })
    indexTrack(current, moodFeatures('calm'))
    indexTrack(preferred, moodFeatures('energetic'))
    wave.playTrack(current)
    const playback = ctl.playback
    if (!playback) throw new Error('playback fixture missing')
    playback.lengthMs = 200_000
    playback.position = 1_000
    const random = randomSequence([0.5, 0.5, 0])
    wave.skipNext()
    expect(ctl.played.at(-1)?.[0]).toBe('/music/3.mp3')
    expect(random).toHaveBeenCalledTimes(3)
  })

  it('keeps the song chosen by an explicit playTrack', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tracks = [track(1), track(2), track(3), track(4)]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
    indexTrack(tracks[3] as LibraryTrack, moodFeatures('energetic'))
    randomSequence(previewRandom([4, 3, 2]))
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual([
      '/music/4.mp3',
      '/music/1.mp3',
      '/music/2.mp3',
      '/music/3.mp3',
    ])

    wave.playTrack(tracks[1] as LibraryTrack)
    expect(ctl.played.at(-1)).toEqual(['/music/2.mp3', '/music/3.mp3'])

    wave.playTrack(tracks[0] as LibraryTrack)
    expect(ctl.played.at(-1)).toEqual(['/music/1.mp3'])
  })
})

describe('live wave retune on profile changes', () => {
  const mixedLibrary = (): LibraryTrack[] => Array.from({ length: 20 }, (_, index) => track(index + 1))
  const pathOf = (id: number) => `/music/${id}.mp3`
  const syncPaths = (playback: PlaybackFixture) => playback.queue.map((item) => item.path)

  function deterministicTaste() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
  }

  it('replaces the requested preview immediately and cancels timers from rapid changes', async () => {
    deterministicTaste()
    const all = mixedLibrary()
    const { wave, preferences } = await setup(all)
    seedMixedMoods(all)
    wave.prepareWave()
    expect(wave.upcomingTracks.value[0]?.path).toBe(pathOf(1))

    preferences.setWavePreference('mood', 'calm')
    expect(wave.upcomingTracks.value[0]?.path).toBe(pathOf(2))
    preferences.setWavePreference('mood', 'energetic')
    expect(wave.upcomingTracks.value[0]?.path).toBe(pathOf(1))

    vi.runAllTimers()
    const paths = wave.upcomingTracks.value.map((item) => item.path)
    expect(paths).toHaveLength(8)
    expect(paths).toEqual([1, 3, 5, 7, 9, 11, 13, 15].map(pathOf))
  })

  it('starts immediately with the profile chosen just before start', async () => {
    deterministicTaste()
    const tracks = [track(1), track(2), track(3)]
    const { wave, preferences } = await setup(tracks)
    indexTrack(tracks[0] as LibraryTrack, moodFeatures('calm'))
    indexTrack(tracks[1] as LibraryTrack, moodFeatures('energetic'))
    indexTrack(tracks[2] as LibraryTrack, moodFeatures('calm'))
    wave.prepareWave()
    expect(wave.upcomingTracks.value[0]?.path).toBe(pathOf(1))

    preferences.setWavePreference('mood', 'energetic')
    wave.startWave()
    expect(ctl.played.at(-1)?.[0]).toBe(pathOf(2))
  })

  it('replaces a reset preview with the neutral order', async () => {
    deterministicTaste()
    const tracks = [track(1), track(2)]
    const { wave, preferences } = await setup(tracks)
    indexTrack(tracks[0] as LibraryTrack, moodFeatures('energetic'))
    indexTrack(tracks[1] as LibraryTrack, moodFeatures('calm'))
    wave.prepareWave()
    vi.runAllTimers()
    preferences.setWavePreference('mood', 'calm')
    expect(wave.upcomingTracks.value[0]?.path).toBe(pathOf(2))

    preferences.resetWavePreferences()
    expect(wave.upcomingTracks.value[0]?.path).toBe(pathOf(1))
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual([pathOf(1), pathOf(2)])
  })

  it('rebuilds an active paused wave synchronously without restarting audio or touching history', async () => {
    deterministicTaste()
    const all = mixedLibrary()
    const { wave, preferences } = await setup(all, { prefs: { mood: 'calm' } })
    seedMixedMoods(all)
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual([2, 4, 6, 8, 10, 12, 14, 16].map(pathOf))
    wave.playTrack(track(2))
    expect(ctl.playback?.queue.map((item) => item.path)).toEqual([2, 4, 6, 8, 10, 12, 14, 16].map(pathOf))
    if (!ctl.playback) throw new Error('playback fixture missing')
    ctl.playback.position = 42_000
    ctl.playback.lengthMs = 180_000
    ctl.playback.playing = false
    const playedBefore = ctl.played.length

    preferences.setWavePreference('mood', 'energetic')

    // Synchronous replacement: the old calm tail is gone and the first new successor is already queued.
    expect(ctl.rebuilds).toBe(1)
    expect(ctl.played.length).toBe(playedBefore)
    expect(ctl.playback.index).toBe(0)
    expect(ctl.playback.queue[0]?.path).toBe(pathOf(2))
    expect(ctl.playback.queue[1]?.path).toBe(pathOf(1))
    expect(ctl.playback.queue.slice(2)).toEqual([])
    expect(ctl.playback.position).toBe(42_000)
    expect(ctl.playback.lengthMs).toBe(180_000)
    expect(ctl.playback.playing).toBe(false)
    expect(wave.current.value?.path).toBe(pathOf(2))

    vi.runAllTimers()
    const ahead = ctl.playback.queue.slice(1).map((item) => item.path)
    expect(ahead).toHaveLength(8)
    expect(ahead.every((path) => path && Number(path.slice(7, -4)) % 2 === 1)).toBe(true)
    expect(ctl.playback.queue.slice(1)).not.toContainEqual({ path: pathOf(4) })
    expect(ctl.playback.index).toBe(0)
    expect(ctl.playback.position).toBe(42_000)
    expect(ctl.playback.playing).toBe(false)
    expect(ctl.played.length).toBe(playedBefore)
    expect(ctl.rebuilds).toBe(1)

    // A second timer flush and queue mutations do not start a refill loop or another rebuild.
    vi.runAllTimers()
    ctl.playback.queue.push({ path: pathOf(19) })
    await nextTick()
    expect(ctl.rebuilds).toBe(1)
    expect(ctl.played.length).toBe(playedBefore)
  })

  it('removes recent-path penalties for dropped unplayed tail while keeping the current path', async () => {
    deterministicTaste()
    const tracks = [track(1), track(2), track(3), track(4), track(5)]
    const { wave, preferences } = await setup(tracks)
    wave.playTrack(tracks[0] as LibraryTrack)
    const provider = ctl.provider
    const playback = ctl.playback
    if (!provider || !playback) throw new Error('wave provider was not installed')

    // The provider queues two future tracks, which adds them to recentPaths.
    const second = provider({ path: pathOf(1) }, new Set([pathOf(1)]))
    if (!second?.path) throw new Error('second track was not picked')
    playback.queue.push({ path: second.path })
    const third = provider({ path: second.path }, new Set([pathOf(1), second.path]))
    if (!third?.path) throw new Error('third track was not picked')
    playback.queue.push({ path: third.path })
    expect(syncPaths(playback)).toEqual([pathOf(1), pathOf(2), pathOf(3)])

    preferences.setWavePreference('activity', 'workout')

    // With the dropped paths unpenalized, the first neutral draw is track 2 again,
    // not track 4 (which would win if paths 2 and 3 kept their 0.08 recent penalty).
    expect(ctl.rebuilds).toBe(1)
    expect(playback.queue[1]?.path).toBe(pathOf(2))
    vi.runAllTimers()
  })

  it('handles Next and auto-transition feedback after a retune with early_skip and finished', async () => {
    deterministicTaste()
    const tracks = mixedLibrary()
    const { wave, preferences } = await setup(tracks, { clapReady: true })
    seedMixedMoods(tracks)
    wave.playTrack(tracks[1] as LibraryTrack)
    preferences.setWavePreference('mood', 'energetic')
    vi.runAllTimers()
    expect(ctl.rebuilds).toBe(1)

    const playback = ctl.playback
    const provider = ctl.provider
    if (!playback || !provider) throw new Error('playback fixture missing')

    // Auto-transition: the browser advances to the already queued next row, then reports finished.
    const previousPath = playback.queue[playback.index]?.path
    if (!previousPath) throw new Error('no current track')
    const nextRow = playback.queue[playback.index + 1]
    if (!nextRow?.path) throw new Error('no queued next track')
    playback.index += 1
    playback.position = 0
    playback.playing = true
    ctl.feedback?.({ path: previousPath, outcome: 'finished', ratio: 1 })

    expect(playback.index).toBe(1)
    expect(playback.queue[playback.index]?.path).toBe(nextRow.path)
    expect(playback.position).toBe(0)
    expect(playback.playing).toBe(true)
    expect(ctl.rebuilds).toBe(2)
    expect(playback.queue[playback.index + 1]?.path).toBeTruthy()
    vi.runAllTimers()
    expect(playback.queue[playback.index]?.path).toBe(nextRow.path)
    expect(playback.queue.slice(playback.index + 1)).toHaveLength(8)

    // Next pressed early: browser advances first, then reports early_skip for the left track.
    const skippedPath = playback.queue[playback.index]?.path
    const afterSkipRow = playback.queue[playback.index + 1]
    if (!skippedPath || !afterSkipRow?.path) throw new Error('no next track to skip to')
    playback.index += 1
    playback.position = 15_000
    playback.playing = true
    ctl.feedback?.({ path: skippedPath, outcome: 'early_skip', ratio: 0.1 })

    expect(playback.index).toBe(2)
    expect(playback.queue[playback.index]?.path).toBe(afterSkipRow.path)
    expect(playback.position).toBe(15_000)
    expect(playback.playing).toBe(true)
    expect(ctl.rebuilds).toBe(3)
    const immediate = playback.queue[playback.index + 1]?.path
    expect(immediate).toBeTruthy()
    expect(immediate).not.toBe(skippedPath)
    vi.runAllTimers()
    expect(playback.queue[playback.index]?.path).toBe(afterSkipRow.path)
  })

  it('moves on Next after a profile change using the new profile', async () => {
    deterministicTaste()
    const tracks = [track(1), track(2), track(3), track(4)]
    const { wave, preferences } = await setup(tracks)
    indexTrack(tracks[0] as LibraryTrack, moodFeatures('calm'))
    indexTrack(tracks[1] as LibraryTrack, moodFeatures('energetic'))
    indexTrack(tracks[2] as LibraryTrack, moodFeatures('energetic'))
    indexTrack(tracks[3] as LibraryTrack, moodFeatures('calm'))
    wave.playTrack(tracks[0] as LibraryTrack)
    preferences.setWavePreference('mood', 'energetic')
    wave.skipNext()
    const playedPath = ctl.played.at(-1)?.[0]
    expect([pathOf(2), pathOf(3)]).toContain(playedPath)
  })

  it('restores a saved wave session with its saved profile and never rebuilds from queue mutations', async () => {
    const tracks = [track(1), track(2), track(3), track(4)]
    const { wave, preferences } = await setup(tracks, {
      savedPrefs: { mood: 'energetic', language: 'any', familiarity: 'balanced', activity: 'any' },
      restored: { queue: [{ path: pathOf(1) }], index: 0, position: 12_345, playing: false },
    })
    indexTrack(tracks[0] as LibraryTrack, moodFeatures('calm'))
    indexTrack(tracks[1] as LibraryTrack, moodFeatures('calm'))
    indexTrack(tracks[2] as LibraryTrack, moodFeatures('energetic'))
    indexTrack(tracks[3] as LibraryTrack, moodFeatures('calm'))
    const playback = ctl.playback
    if (!playback) throw new Error('playback fixture missing')
    vi.spyOn(Math, 'random').mockReturnValue(0)

    expect(preferences.wavePreferences.value.mood).toBe('energetic')
    expect(ctl.rebuilds).toBe(0)
    expect(ctl.played).toEqual([])
    expect(ctl.provider).not.toBeNull()
    expect(playback.queue.map((item) => item.path)).toEqual([pathOf(1)])
    expect(playback.index).toBe(0)
    expect(playback.position).toBe(12_345)
    expect(playback.playing).toBe(false)

    playback.queue = [...playback.queue, { path: pathOf(2) }]
    await nextTick()
    expect(ctl.rebuilds).toBe(0)

    const next = ctl.provider?.({ path: pathOf(2) }, new Set([pathOf(1), pathOf(2)]))
    expect(next?.path).toBe(pathOf(3))
    expect(wave.current.value?.path).toBe(pathOf(1))
  })
})

describe('wave skip rebuild policy', () => {
  const tracks = () => [track(1), track(2), track(3)]

  it('classic early_skip records taste signals without rebuilding or refreshing the preview', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const list = tracks()
    const { wave } = await setup(list)
    randomSequence(previewRandom([3, 2, 1]))
    wave.prepareWave()
    vi.runAllTimers()
    wave.playTrack(list[0] as LibraryTrack)

    const noRandom = randomSequence([])
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(0)
    expect(noRandom).not.toHaveBeenCalled()
    expect(ctl.playback?.queue.map((item) => item.path)).toEqual(['/music/1.mp3', '/music/2.mp3', '/music/3.mp3'])
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/3.mp3'])

    // The negative signal still steers the next pick away from the skipped track.
    const provider = ctl.provider
    if (!provider) throw new Error('wave provider was not installed')
    randomSequence([0.5, 0.5, 0.5])
    const next = provider({ path: '/music/2.mp3' }, new Set(['/music/2.mp3']))
    expect(next?.path).toBe('/music/3.mp3')
  })

  it('classic skipNext never rebuilds the wave', async () => {
    const list = tracks()
    const { wave } = await setup(list)
    wave.playTrack(list[0] as LibraryTrack)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    wave.skipNext()
    expect(ctl.rebuilds).toBe(0)
    expect(ctl.played.at(-1)?.[0]).not.toBe('/music/1.mp3')
  })

  it('algorithmic wave softens the first skip and escalates the rebuild chance cumulatively', async () => {
    const list = tracks()
    const { wave } = await setup(list, { clapReady: true })
    wave.playTrack(list[0] as LibraryTrack)
    vi.spyOn(Math, 'random').mockReturnValue(0.9)

    // p(1) = 0.75: 0.9 does not rebuild.
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(0)
    // p(2) = 0.9375: 0.9 does rebuild.
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(1)
    // After a rebuild the streak resets: p(1) = 0.75 again, so 0.9 does not rebuild.
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(1)
  })

  it('algorithmic wave rebuilds on the first early_skip when the roll is below p(1)', async () => {
    const list = tracks()
    const { wave } = await setup(list, { clapReady: true })
    wave.playTrack(list[0] as LibraryTrack)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(1)
  })

  it('finished resets the algorithmic skip streak', async () => {
    const list = tracks()
    const { wave } = await setup(list, { clapReady: true })
    wave.playTrack(list[0] as LibraryTrack)
    vi.spyOn(Math, 'random').mockReturnValue(0.9)

    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(0)
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'finished', ratio: 1 })
    expect(ctl.rebuilds).toBe(1)
    // The streak was reset, so the next skip has the p(1) = 0.75 threshold again.
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(1)
  })

  it('classic skips do not accumulate a streak for a later algorithmic wave', async () => {
    const list = tracks()
    const { wave } = await setup(list)
    wave.playTrack(list[0] as LibraryTrack)
    vi.spyOn(Math, 'random').mockReturnValue(0.9)

    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(0)
    const clap = (await import('../../src/stores/clap')) as unknown as {
      clapStats: { value: { waveReady: boolean } }
    }
    clap.clapStats.value = { waveReady: true }

    // First algorithmic skip still has p(1) = 0.75: 0.9 does not rebuild.
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(0)
    // Then the streak builds: p(2) = 0.9375: 0.9 rebuilds.
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(1)
  })

  it('skipNext resets the algorithmic skip streak', async () => {
    const list = tracks()
    const { wave } = await setup(list, { clapReady: true })
    wave.playTrack(list[0] as LibraryTrack)
    vi.spyOn(Math, 'random').mockReturnValue(0.9)

    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(0)
    wave.skipNext()
    expect(ctl.rebuilds).toBe(0)
    // Without the reset this skip would have p(2) = 0.9375 and rebuild at 0.9.
    ctl.feedback?.({ path: '/music/1.mp3', outcome: 'early_skip', ratio: 0.1 })
    expect(ctl.rebuilds).toBe(0)
  })
})

describe('wave index features and lazy refresh', () => {
  it('reads features synchronously by path and signature, ignoring title and genre changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = track(1)
    const second = track(2)
    const { wave, library } = await setup([first, second], { prefs: { mood: 'energetic' } })
    indexTrack(second, moodFeatures('energetic'))
    vi.spyOn(Math, 'random').mockReturnValue(0)
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/2.mp3')

    // Same classifier results, different title and genre: the ranking does not change.
    library.tracks.value = [first, track(2, { title: 'Renamed', genre: 'Techno' })]
    await nextTick()
    wave.refreshPreview()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/1.mp3'])

    // A changed file signature makes the stored result stale and every axis neutral again.
    library.tracks.value = [first, track(2, { addedAt: 999 })]
    await nextTick()
    wave.refreshPreview()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/1.mp3', '/music/2.mp3'])
  })

  it('changes ranking between tracks with the same title when classifier results differ', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = track(1, { title: 'Same Title' })
    const second = track(2, { title: 'Same Title' })
    const { wave } = await setup([first, second])
    indexTrack(first, moodFeatures('happy'))
    indexTrack(second, moodFeatures('sad'))
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const preferences = await import('../../src/stores/wavePreferences')
    preferences.setWavePreference('mood', 'happy')
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')

    preferences.setWavePreference('mood', 'sad')
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/2.mp3')
  })

  it('refreshes the preview with debounce after hydration and index batches', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tracks = [track(1), track(2), track(3), track(4)]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')

    // Batch one makes track 4 a confident match; several rapid updates coalesce.
    indexTrack(tracks[3] as LibraryTrack, moodFeatures('energetic'))
    bumpIndex()
    bumpIndex()
    vi.advanceTimersByTime(299)
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')
    vi.advanceTimersByTime(1)
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual([
      '/music/4.mp3',
      '/music/1.mp3',
      '/music/2.mp3',
      '/music/3.mp3',
    ])
  })

  it('rebuilds only the queued tail after late hydration and never interrupts the current song', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tracks = [track(1), track(2), track(3)]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    wave.playTrack(tracks[0] as LibraryTrack)
    const playback = ctl.playback
    if (!playback) throw new Error('playback fixture missing')
    playback.position = 42_000
    playback.lengthMs = 180_000
    playback.playing = false
    const playedBefore = ctl.played.length

    // Late hydration delivers results for track 3; the preview refresh is debounced.
    indexTrack(tracks[2] as LibraryTrack, moodFeatures('energetic'))
    bumpIndex()
    vi.advanceTimersByTime(299)
    expect(ctl.rebuilds).toBe(0)
    vi.advanceTimersByTime(1)
    expect(ctl.rebuilds).toBe(1)
    expect(playback.index).toBe(0)
    expect(playback.queue[0]?.path).toBe('/music/1.mp3')
    expect(playback.position).toBe(42_000)
    expect(playback.lengthMs).toBe(180_000)
    expect(playback.playing).toBe(false)
    expect(ctl.played.length).toBe(playedBefore)
    vi.runAllTimers()
    expect(playback.queue[0]?.path).toBe('/music/1.mp3')
    expect(playback.queue.slice(1).map((item) => item.path)).toContain('/music/3.mp3')
    expect(playback.position).toBe(42_000)
    expect(playback.playing).toBe(false)
    expect(ctl.played.length).toBe(playedBefore)
  })

  it('rebuilds artist aggregates after listening stats change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const alpha = track(1, { artist: 'Alpha', title: 'Song A' })
    const beta = track(2, { artist: 'Beta', title: 'Song B' })
    const helper = track(3, { artist: 'Beta', title: 'Song C' })
    const { wave, host } = await setup([alpha, beta, helper], {
      prefs: { familiarity: 'favorites' },
      disliked: ['/music/3.mp3'],
    })
    randomSequence([...previewRandom([2]), ...previewRandom([2])])
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')

    host.hostState.listeningStats = { byPath: { '/music/3.mp3': { plays: 3, lastPlayedAt: NOW } } }
    wave.refreshPreview()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/1.mp3'])
  })

  it('rebuilds artist aggregates after likes change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const alpha = track(1, { artist: 'Alpha', title: 'Song A' })
    const beta = track(2, { artist: 'Beta', title: 'Song B' })
    const helper = track(3, { artist: 'Beta', title: 'Song C' })
    const { wave, host } = await setup([alpha, beta, helper], {
      prefs: { familiarity: 'favorites' },
      disliked: ['/music/3.mp3'],
    })
    randomSequence([...previewRandom([2]), ...previewRandom([2])])
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')

    host.hostState.likes.push('/music/3.mp3')
    wave.refreshPreview()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/1.mp3'])
  })
})

describe('wave effective language profile', () => {
  it('follows the interface locale while automatic and retunes the preview by effective profile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    localStorage.setItem('disc-player.language', 'en')
    const russian = track(1)
    const english = track(2)
    const { wave, preferences } = await setup([russian, english])
    indexTrack(russian, languageFeatures('ru'))
    indexTrack(english, languageFeatures('foreign'))
    const i18n = await import('../../src/i18n')
    vi.spyOn(Math, 'random').mockReturnValue(0)

    expect(preferences.effectiveWavePreferences.value.language).toBe('foreign')
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/1.mp3'])

    // Switching the interface while automatic updates the preview for the new effective profile.
    i18n.chooseLocale('ru')
    vi.runAllTimers()
    expect(preferences.effectiveWavePreferences.value.language).toBe('ru')
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/1.mp3', '/music/2.mp3'])

    // Pinning a manual language stops following the interface.
    preferences.setWavePreference('language', 'foreign')
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/1.mp3'])
    i18n.chooseLocale('en')
    vi.runAllTimers()
    expect(preferences.effectiveWavePreferences.value.language).toBe('foreign')
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/1.mp3'])

    // Only an explicit `any` is neutral in tuning; automatic is never neutral.
    preferences.setWavePreference('language', 'any')
    vi.runAllTimers()
    expect(preferences.effectiveWavePreferences.value.language).toBe('any')
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/1.mp3', '/music/2.mp3'])
    localStorage.removeItem('disc-player.language')
  })

  it('rebuilds an active wave when automatic language changes with the interface', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    localStorage.setItem('disc-player.language', 'en')
    const russian = track(1)
    const english = track(2)
    const { wave } = await setup([russian, english])
    indexTrack(russian, languageFeatures('ru'))
    indexTrack(english, languageFeatures('foreign'))
    const i18n = await import('../../src/i18n')
    vi.spyOn(Math, 'random').mockReturnValue(0)
    wave.playTrack(english)
    expect(ctl.rebuilds).toBe(0)

    i18n.chooseLocale('ru')
    expect(ctl.rebuilds).toBe(1)
    expect(ctl.playback?.queue[0]?.path).toBe('/music/2.mp3')
    vi.runAllTimers()
    localStorage.removeItem('disc-player.language')
  })
})
