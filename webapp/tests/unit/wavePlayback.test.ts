import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import type { LibraryTrack } from '../../src/domain/track'
import type { WavePreferences } from '../../src/domain/wavePreferences'

type Provider = (tail: { path?: string | null } | null, existingPaths: ReadonlySet<string>) => LibraryTrack | null

interface PlaybackFixture {
  queue: { path: string | null }[]
  index: number
  lengthMs: number
  position: number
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
}

const ctl = vi.hoisted<FixtureCtl>(() => ({
  provider: null,
  feedback: null,
  wave: false,
  played: [],
  playback: null,
  similarity: () => 0,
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
  })
  ctl.playback = playback
  const browserTrack = computed(() => playback.queue[playback.index] ?? null)
  return {
    browserCanPlay: (path: string | null) => Boolean(path && /\.(mp3|flac|wav|m4a|aac|ogg)$/i.test(path)),
    browserIsWave: () => ctl.wave,
    browserPlayback: playback,
    browserTrack,
    playInBrowser: vi.fn((queue: { path: string | null }[], index: number) => {
      playback.queue = [...queue]
      playback.index = index
      ctl.played.push(queue.map((item) => item.path))
    }),
    rebuildWaveAhead: vi.fn(),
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
    createWaveScorer: () => (path: string, seed: string | null) => ctl.similarity(path, seed),
  }
})

const KEY = 'fiio-disc-host.wave-preferences.v1'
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

interface SetupOptions {
  prefs?: Partial<WavePreferences>
  likes?: string[]
  disliked?: string[]
  listeningStats?: HostFixture['hostState']['listeningStats']
  clapReady?: boolean
  similarity?: (path: string, seed: string | null) => number
}

async function setup(libTracks: LibraryTrack[], options: SetupOptions = {}) {
  vi.resetModules()
  ctl.provider = null
  ctl.feedback = null
  ctl.wave = false
  ctl.played = []
  ctl.similarity = options.similarity ?? (() => 0)
  localStorage.removeItem(KEY)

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
  ctl.playback = browser.browserPlayback
  const clap = (await import('../../src/stores/clap')) as unknown as { clapStats: { value: { waveReady: boolean } } }
  clap.clapStats.value = { waveReady: options.clapReady === true }
  const preferences = await import('../../src/stores/wavePreferences')
  preferences.resetWavePreferences()
  const prefs = options.prefs
  if (prefs?.mood) preferences.setWavePreference('mood', prefs.mood)
  if (prefs?.language) preferences.setWavePreference('language', prefs.language)
  if (prefs?.familiarity) preferences.setWavePreference('familiarity', prefs.familiarity)
  if (prefs?.activity) preferences.setWavePreference('activity', prefs.activity)
  const wave = await import('../../src/stores/wavePlayback')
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
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.removeItem(KEY)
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
    const tracks = [...Array.from({ length: 12 }, (_, index) => track(index + 1)), track(13, { title: 'Energetic' })]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
    const random = randomSequence([...Array.from({ length: 13 }, () => 0.5), 0])
    wave.startWave()
    expect(ctl.played).toEqual([['/music/13.mp3']])
    expect(random).toHaveBeenCalledTimes(14)
  })

  it('gives the same direction at equal CLAP similarity and without CLAP', async () => {
    const tracks = [...Array.from({ length: 12 }, (_, index) => track(index + 1)), track(13, { title: 'Energetic' })]
    const similarity = vi.fn(() => 0.5)
    const withClap = await setup(tracks, {
      prefs: { mood: 'energetic' },
      clapReady: true,
      similarity,
    })
    randomSequence([...Array.from({ length: 13 }, () => 0.5), 0])
    withClap.wave.startWave()
    expect(similarity).toHaveBeenCalledTimes(13)
    const clapChoice = ctl.played.at(-1)?.[0]

    const withoutClap = await setup(tracks, { prefs: { mood: 'energetic' } })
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
    const tracks = [track(1, { title: 'Calm One' }), track(2, { title: 'Calm Two' }), track(3, { title: 'Calm Three' })]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
    randomSequence([0.5, 0.5, 0.5, 0])
    wave.startWave()
    expect(ctl.played).toEqual([['/music/1.mp3']])
  })

  it('filters dislikes and unsupported formats before weighing', async () => {
    const good = track(1, { title: 'Energetic Good' })
    const disliked = track(2, { title: 'Energetic Disliked' })
    const unsupported = track(3, { title: 'Energetic Ape', path: '/music/3.ape' })
    const noPath = track(4, { title: 'Energetic No Path', path: null })
    const other = track(5)
    const { wave } = await setup([good, disliked, unsupported, noPath, other], {
      prefs: { mood: 'energetic' },
      disliked: ['/music/2.mp3'],
    })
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
    const instrumental = await setup([track(1, { title: 'Plain Song' }), track(2, { title: 'Song (Instrumental)' })], {
      prefs: { language: 'instrumental' },
    })
    randomSequence([0.5, 0.5, 0])
    instrumental.wave.startWave()
    expect(ctl.played.at(-1)?.[0]).toBe('/music/2.mp3')

    const workout = await setup([track(1, { title: 'Dance' }), track(2, { title: 'Energetic' })], {
      prefs: { activity: 'workout' },
    })
    randomSequence([0.5, 0.5, 0])
    workout.wave.startWave()
    expect(ctl.played.at(-1)?.[0]).toBe('/music/2.mp3')
  })
})

describe('wave playback entry points', () => {
  it('uses the current profile through prepareWave and refreshPreview', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tracks = [track(1), track(2), track(3), track(4, { title: 'Energetic' })]
    const { wave, preferences } = await setup(tracks)
    randomSequence([...previewRandom([4, 3, 2]), ...previewRandom([4, 3, 2])])
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')

    preferences.setWavePreference('mood', 'energetic')
    wave.refreshPreview()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual([
      '/music/4.mp3',
      '/music/1.mp3',
      '/music/2.mp3',
      '/music/3.mp3',
    ])
  })

  it('uses the profile in nextInWave and excludes already queued tracks', async () => {
    const seed = track(1, { title: 'Calm One' })
    const neutral = track(2)
    const preferred = track(3, { title: 'Energetic' })
    const { wave } = await setup([seed, neutral, preferred], { prefs: { mood: 'energetic' } })
    wave.playTrack(seed)
    const provider = ctl.provider
    expect(provider).not.toBeNull()
    if (!provider) throw new Error('provider was not installed')
    randomSequence([0.5, 0.5, 0])
    const next = provider({ path: seed.path }, new Set(['/music/1.mp3']))
    expect(next?.path).toBe('/music/3.mp3')
  })

  it('uses the profile in skipNext and moves off the skipped track', async () => {
    const current = track(1, { title: 'Calm One' })
    const neutral = track(2)
    const preferred = track(3, { title: 'Energetic' })
    const { wave } = await setup([current, neutral, preferred], { prefs: { mood: 'energetic' } })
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
    const tracks = [track(1), track(2), track(3), track(4, { title: 'Energetic' })]
    const { wave } = await setup(tracks, { prefs: { mood: 'energetic' } })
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

describe('wave caches and invalidation', () => {
  it('recomputes features lazily after the library changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = track(1)
    const second = track(2)
    const { wave, library } = await setup([first, second], { prefs: { mood: 'energetic' } })
    // A constant roll picks the heavier top entry; every draw of equal weights keeps the first one.
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    wave.prepareWave()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value[0]?.path).toBe('/music/1.mp3')

    library.tracks.value = [first, track(2, { genre: 'Techno' })]
    await nextTick()
    wave.refreshPreview()
    vi.runAllTimers()
    expect(wave.upcomingTracks.value.map((item) => item.path)).toEqual(['/music/2.mp3', '/music/1.mp3'])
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
