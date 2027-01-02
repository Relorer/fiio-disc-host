import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('../../src/stores/ui', () => ({ toast }))

class AudioStub extends EventTarget {
  static instances: AudioStub[] = []
  static at(index = 0): AudioStub {
    const deck = AudioStub.instances[index]
    if (!deck) throw new Error(`missing Audio stub at ${index}`)
    return deck
  }
  static get current(): AudioStub {
    return AudioStub.at()
  }
  private source = ''
  error: { code: number } | null = null
  currentTime = 0
  paused = true
  ended = false
  duration = NaN
  volume = 1
  muted = false
  crossOrigin: string | null = null
  preload = ''
  playbackRate = 1
  defaultPlaybackRate = 1
  canPlayType = vi.fn(() => 'probably')
  play = vi.fn(() => {
    this.paused = false
    this.ended = false
    return Promise.resolve()
  })

  constructor() {
    super()
    AudioStub.instances.push(this)
  }

  get src() {
    return this.source
  }

  set src(value: string) {
    this.source = value
    this.error = null
  }

  pause() {
    this.paused = true
  }

  removeAttribute() {
    this.src = ''
  }
}

type FetchCall = { url: string; init: RequestInit }

function installFetch(handler?: (call: FetchCall, index: number) => Promise<Response> | Response): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
      const call = { url: input instanceof Request ? input.url : String(input), init }
      calls.push(call)
      if (handler) return Promise.resolve(handler(call, calls.length - 1))
      return Promise.resolve(new Response(null, { status: 204 }))
    }),
  )
  return calls
}

function installWindow(): EventTarget {
  const win = new EventTarget()
  vi.stubGlobal('window', win)
  return win
}

function tracks(titles = ['one', 'two'], durationMs = 180_000) {
  return titles.map((title) => ({
    path: `https://example.test/${title}.mp3`,
    title,
    artist: null,
    album: null,
    durationMs,
    cue: false,
  }))
}

function startPlaying(deck: AudioStub): void {
  deck.paused = false
  deck.dispatchEvent(new Event('playing'))
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  AudioStub.instances = []
  toast.mockClear()
  vi.stubGlobal('Audio', AudioStub)
  vi.stubGlobal('MediaError', { MEDIA_ERR_ABORTED: 1, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('keeps the track and position when a load fails as an unsupported source', async () => {
  installWindow()
  installFetch()
  const { browserTrack, playInBrowser, stopInBrowser, toggleBrowser } = await import('../../src/stores/browser')
  const list = tracks().map((track) => ({ ...track, durationMs: null }))

  playInBrowser(list, 0, null, { positionMs: 4000 })
  const deck = AudioStub.current
  deck.error = { code: 4 }
  deck.dispatchEvent(new Event('error'))

  expect(browserTrack.value?.title).toBe('one')
  expect(deck.paused).toBe(true)
  expect(deck.play).toHaveBeenCalledTimes(1)
  expect(toast).toHaveBeenCalledExactlyOnceWith('browser_load_failed', true)

  toggleBrowser()
  expect(deck.src).toBe(list[0]?.path)
  expect(deck.currentTime).toBe(4)
  expect(deck.error).toBeNull()
  expect(deck.play).toHaveBeenCalledTimes(2)
  stopInBrowser()
})

it('sends one POST at once and every 20 s while the active deck plays a buffered long track', async () => {
  installWindow()
  const calls = installFetch()
  const { playInBrowser, stopInBrowser } = await import('../../src/stores/browser')

  playInBrowser(tracks(), 0)
  const deck = AudioStub.current
  // Loaded but not sounding yet: no ping.
  await flush()
  expect(calls).toHaveLength(0)

  startPlaying(deck)
  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe('/api/playback/ping')
  expect(calls[0]?.init.method).toBe('POST')
  expect(calls[0]?.init.body).toBeUndefined()

  await vi.advanceTimersByTimeAsync(19_999)
  expect(calls).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(calls).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(calls).toHaveLength(3)
  stopInBrowser()
})

it('checks the same 20 s window on timeupdate when the background timer is throttled', async () => {
  installWindow()
  const calls = installFetch()
  const { playInBrowser, stopInBrowser } = await import('../../src/stores/browser')

  playInBrowser(tracks(), 0)
  const deck = AudioStub.current
  startPlaying(deck)
  expect(calls).toHaveLength(1)
  await flush()

  // The interval has not fired, but wall time passed while hidden.
  vi.setSystemTime(Date.now() + 10_000)
  deck.currentTime = 10
  deck.dispatchEvent(new Event('timeupdate'))
  expect(calls).toHaveLength(1)

  vi.setSystemTime(Date.now() + 10_000)
  deck.currentTime = 20
  deck.dispatchEvent(new Event('timeupdate'))
  expect(calls).toHaveLength(2)
  // A second timeupdate right away is rate-limited.
  deck.dispatchEvent(new Event('timeupdate'))
  expect(calls).toHaveLength(2)
  stopInBrowser()
})

it('does not ping for a prefetched next track', async () => {
  installWindow()
  const calls = installFetch()
  const { playInBrowser, setCrossfadeEnabled, stopInBrowser } = await import('../../src/stores/browser')
  setCrossfadeEnabled(false)

  playInBrowser(tracks(), 0)
  const deck = AudioStub.current
  startPlaying(deck)
  expect(calls).toHaveLength(1)

  // Near the end the next track is prefetched on another element.
  deck.duration = 180
  deck.dispatchEvent(new Event('durationchange'))
  deck.currentTime = 178
  deck.dispatchEvent(new Event('timeupdate'))
  expect(AudioStub.instances).toHaveLength(2)
  const prefetched = AudioStub.at(1)
  expect(prefetched.src).toBe('https://example.test/two.mp3')
  prefetched.paused = false
  prefetched.dispatchEvent(new Event('playing'))
  prefetched.dispatchEvent(new Event('timeupdate'))

  await vi.advanceTimersByTimeAsync(1_000)
  expect(calls).toHaveLength(1)
  stopInBrowser()
})

it('keeps one ping stream through a dual-deck crossfade and ignores late events of the old deck', async () => {
  installWindow()
  const calls = installFetch()
  const { browserPlayback, playInBrowser, setCrossfadeEnabled, setCrossfadeSeconds, stopInBrowser } =
    await import('../../src/stores/browser')
  setCrossfadeEnabled(true)
  setCrossfadeSeconds(2)

  playInBrowser(tracks(['one', 'two'], 30_000), 0)
  const outgoing = AudioStub.current
  startPlaying(outgoing)
  expect(calls).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(5_000)
  outgoing.duration = 30
  outgoing.dispatchEvent(new Event('durationchange'))
  outgoing.currentTime = 28.5
  outgoing.dispatchEvent(new Event('timeupdate'))
  const incoming = AudioStub.at(1)
  expect(incoming.src).toBe('https://example.test/two.mp3')
  await flush()

  // Finish the fade: the incoming deck becomes the primary one.
  await vi.advanceTimersByTimeAsync(1_600)
  expect(browserPlayback.index).toBe(1)
  expect(calls).toHaveLength(1)

  // Late events from the old primary deck are ignored.
  outgoing.dispatchEvent(new Event('pause'))
  outgoing.dispatchEvent(new Event('ended'))
  await vi.advanceTimersByTimeAsync(20_000 - 5_000 - 1_600)
  expect(calls).toHaveLength(2)

  await vi.advanceTimersByTimeAsync(20_000)
  expect(calls).toHaveLength(3)
  stopInBrowser()
})

it('stops on pause and resumes immediately on play', async () => {
  installWindow()
  const calls = installFetch()
  const { playInBrowser, stopInBrowser, toggleBrowser } = await import('../../src/stores/browser')

  playInBrowser(tracks(), 0)
  const deck = AudioStub.current
  startPlaying(deck)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(calls).toHaveLength(2)

  deck.paused = true
  deck.dispatchEvent(new Event('pause'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(calls).toHaveLength(2)

  toggleBrowser()
  deck.dispatchEvent(new Event('playing'))
  expect(calls).toHaveLength(3)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(calls).toHaveLength(4)
  stopInBrowser()
})

it('retries on the next tick after a failed ping', async () => {
  installWindow()
  const calls = installFetch((call, index) => {
    if (index === 0) return Promise.reject(new Error('offline'))
    return new Response(null, { status: 204 })
  })
  const { playInBrowser, stopInBrowser } = await import('../../src/stores/browser')

  playInBrowser(tracks(), 0)
  const deck = AudioStub.current
  startPlaying(deck)
  await flush()
  expect(calls).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(19_999)
  expect(calls).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(calls).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(calls).toHaveLength(3)
  stopInBrowser()
})

it('aborts a hung ping after a timeout shorter than the interval and retries on the next tick', async () => {
  installWindow()
  let aborted = 0
  const calls = installFetch((call, index) => {
    if (index === 0)
      return new Promise<Response>((_resolve, reject) => {
        call.init.signal?.addEventListener('abort', () => {
          aborted++
          reject(new Error('aborted'))
        })
      })
    return new Response(null, { status: 204 })
  })
  const { playInBrowser, stopInBrowser } = await import('../../src/stores/browser')

  playInBrowser(tracks(), 0)
  const deck = AudioStub.current
  startPlaying(deck)
  expect(calls).toHaveLength(1)
  expect(aborted).toBe(0)

  await vi.advanceTimersByTimeAsync(8_000)
  expect(aborted).toBe(1)
  expect(calls).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(11_999)
  expect(calls).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(calls).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(calls).toHaveLength(3)
  stopInBrowser()
})

it('clears the timer and aborts the request on pagehide without stopping on hidden', async () => {
  const win = installWindow()
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'hidden',
    hidden: true,
    documentElement: { lang: '' },
  })
  vi.stubGlobal('document', doc)
  const calls = installFetch((call) => {
    return new Promise<Response>((_resolve, reject) => {
      call.init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  })
  const { playInBrowser, stopInBrowser } = await import('../../src/stores/browser')

  playInBrowser(tracks(), 0)
  const deck = AudioStub.current
  startPlaying(deck)
  expect(calls).toHaveLength(1)
  const signal = calls[0]?.init.signal
  expect(signal?.aborted).toBe(false)

  doc.dispatchEvent(new Event('visibilitychange'))
  expect(signal?.aborted).toBe(false)
  win.dispatchEvent(new Event('pagehide'))
  expect(signal?.aborted).toBe(true)

  await vi.advanceTimersByTimeAsync(60_000)
  expect(calls).toHaveLength(1)

  // pageshow resumes only when the deck is actually playing.
  deck.paused = false
  win.dispatchEvent(new Event('pageshow'))
  expect(calls).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(calls).toHaveLength(3)

  deck.paused = true
  win.dispatchEvent(new Event('pageshow'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(calls).toHaveLength(3)
  stopInBrowser()
})

it('stops on pause, final ended, stopInBrowser, output change and final load error', async () => {
  installWindow()
  const calls = installFetch((call) => {
    return new Promise<Response>((_resolve, reject) => {
      call.init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  })
  const browser = await import('../../src/stores/browser')
  const { setSide } = await import('../../src/stores/output')
  const single = tracks(['one'])

  const scenarios: [string, (deck: AudioStub) => void][] = [
    [
      'pause',
      (deck) => {
        deck.paused = true
        deck.dispatchEvent(new Event('pause'))
      },
    ],
    [
      'final ended',
      (deck) => {
        deck.paused = true
        deck.dispatchEvent(new Event('ended'))
      },
    ],
    ['stopInBrowser', () => browser.stopInBrowser()],
    [
      'output change',
      () => {
        setSide('browser')
        setSide('disc')
      },
    ],
    [
      'final error',
      (deck) => {
        deck.error = { code: 4 }
        deck.dispatchEvent(new Event('error'))
      },
    ],
  ]

  for (const [name, stop] of scenarios) {
    const before = calls.length
    browser.playInBrowser(single, 0)
    const deck = AudioStub.current
    startPlaying(deck)
    expect(calls.length, name).toBe(before + 1)
    const signal = calls[before]?.init.signal
    expect(signal?.aborted, name).toBe(false)

    stop(deck)
    expect(signal?.aborted, name).toBe(true)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(calls.length, name).toBe(before + 1)
    browser.stopInBrowser()
  }
})

it('keeps an ordinary track tag duration for lookup while playback follows media metadata', async () => {
  installWindow()
  installFetch()
  const {
    browserLookupDurationMs,
    browserLookupSnapshot,
    browserPlayback,
    browserTrack,
    playInBrowser,
    stopInBrowser,
  } = await import('../../src/stores/browser')
  const snapshot = () => {
    const current = browserTrack.value
    if (!current) throw new Error('missing track')
    return browserLookupSnapshot(current)
  }
  const ordinary = tracks(['tagged'], 180_000)[0]
  if (!ordinary) throw new Error('missing track')
  playInBrowser([{ ...ordinary, artist: 'Northline', album: 'Night Drive' }], 0)
  const deck = AudioStub.current

  expect(browserTrack.value).toMatchObject({
    title: 'tagged',
    artist: 'Northline',
    album: 'Night Drive',
    durationMs: null,
    tagDurationMs: 180_000,
  })
  expect(browserLookupDurationMs(browserTrack.value)).toBe(180_000)
  expect(snapshot()).toEqual({
    path: ordinary.path,
    title: 'tagged',
    artist: 'Northline',
    album: 'Night Drive',
    durationMs: 180_000,
  })
  expect(browserPlayback.lengthMs).toBeNull()

  deck.duration = 175
  deck.dispatchEvent(new Event('durationchange'))
  expect(browserPlayback.lengthMs).toBe(175_000)
  expect(browserLookupDurationMs(browserTrack.value)).toBe(180_000)
  expect(snapshot().durationMs).toBe(180_000)
  stopInBrowser()
})

it('omits unknown or invalid tag lengths and never borrows the previous track length', async () => {
  installWindow()
  installFetch()
  const {
    browserLookupDurationMs,
    browserLookupSnapshot,
    browserPlayback,
    browserTrack,
    nextInBrowser,
    playInBrowser,
    setCrossfadeEnabled,
    stopInBrowser,
  } = await import('../../src/stores/browser')
  const snapshot = () => {
    const current = browserTrack.value
    if (!current) throw new Error('missing track')
    return browserLookupSnapshot(current)
  }
  setCrossfadeEnabled(false)
  const [known, unknown] = tracks(['known', 'unknown'], 180_000)
  if (!known || !unknown) throw new Error('missing tracks')
  playInBrowser([known, { ...unknown, durationMs: null }], 0)
  const deck = AudioStub.current
  deck.duration = 200
  deck.dispatchEvent(new Event('durationchange'))
  expect(browserPlayback.lengthMs).toBe(200_000)

  nextInBrowser()
  expect(browserTrack.value?.title).toBe('unknown')
  expect(browserTrack.value?.tagDurationMs).toBeUndefined()
  expect(browserLookupDurationMs(browserTrack.value)).toBeNull()
  expect(browserLookupDurationMs(null)).toBeNull()
  expect(browserLookupDurationMs(undefined)).toBeNull()
  expect(snapshot().durationMs).toBeNull()
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(browserLookupDurationMs({ cueTitle: null, durationMs: null, tagDurationMs: invalid })).toBeNull()
  }

  deck.duration = 190
  deck.dispatchEvent(new Event('durationchange'))
  expect(browserPlayback.lengthMs).toBe(190_000)
  expect(browserLookupDurationMs(browserTrack.value)).toBeNull()
  stopInBrowser()
})

it('keeps CUE playback duration, lookup duration and end-of-track advance unchanged', async () => {
  installWindow()
  installFetch()
  const {
    browserLookupDurationMs,
    browserLookupSnapshot,
    browserPlayback,
    browserTrack,
    playInBrowser,
    setCrossfadeEnabled,
    stopInBrowser,
  } = await import('../../src/stores/browser')
  const snapshot = () => {
    const current = browserTrack.value
    if (!current) throw new Error('missing track')
    return browserLookupSnapshot(current)
  }
  setCrossfadeEnabled(false)
  const cue = (title: string, offsetMs: number, durationMs: number) => ({
    path: 'https://example.test/image.flac',
    title,
    artist: 'Artist',
    album: 'Album',
    durationMs,
    cue: true,
    cueOffsetMs: offsetMs,
  })
  playInBrowser([cue('First', 10_000, 45_000), cue('Second', 55_000, 60_000)], 0)
  const deck = AudioStub.current

  expect(browserTrack.value).toMatchObject({
    title: 'First',
    artist: 'Artist',
    album: 'Album',
    offsetMs: 10_000,
    durationMs: 45_000,
    cueTitle: 'First',
  })
  expect(browserTrack.value?.tagDurationMs).toBeUndefined()
  expect(browserLookupDurationMs(browserTrack.value)).toBe(45_000)
  expect(snapshot().durationMs).toBe(45_000)
  expect(browserLookupDurationMs({ cueTitle: 'First', durationMs: 45_000, tagDurationMs: 180_000 })).toBe(45_000)
  expect(browserPlayback.lengthMs).toBe(45_000)

  deck.duration = 600
  deck.dispatchEvent(new Event('durationchange'))
  expect(browserPlayback.lengthMs).toBe(45_000)

  deck.currentTime = 55
  deck.dispatchEvent(new Event('timeupdate'))
  expect(browserTrack.value?.title).toBe('Second')
  expect(browserTrack.value?.durationMs).toBe(60_000)
  expect(browserLookupDurationMs(browserTrack.value)).toBe(60_000)
  expect(snapshot().durationMs).toBe(60_000)
  expect(browserPlayback.lengthMs).toBe(60_000)
  expect(deck.currentTime).toBe(55)
  stopInBrowser()
})
