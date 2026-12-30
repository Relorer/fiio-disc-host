import { afterEach, expect, it, vi } from 'vitest'

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('../../src/stores/ui', () => ({ toast }))

class AudioStub extends EventTarget {
  static current: AudioStub
  private source = ''
  error: { code: number } | null = null
  currentTime = 0
  paused = true
  duration = NaN
  play = vi.fn(() => {
    this.paused = false
    return Promise.resolve()
  })

  constructor() {
    super()
    AudioStub.current = this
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

afterEach(() => {
  vi.unstubAllGlobals()
})

it('keeps the track and position when a load fails as an unsupported source', async () => {
  vi.stubGlobal('Audio', AudioStub)
  vi.stubGlobal('MediaError', { MEDIA_ERR_ABORTED: 1, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 })
  const { browserTrack, playInBrowser, stopInBrowser, toggleBrowser } = await import('../../src/stores/browser')
  const tracks = ['one', 'two'].map((title) => ({
    path: `https://example.test/${title}.mp3`,
    title,
    artist: null,
    album: null,
    durationMs: null,
    cue: false,
  }))

  playInBrowser(tracks, 0, null, { positionMs: 4000 })
  const deck = AudioStub.current
  deck.error = { code: 4 }
  deck.dispatchEvent(new Event('error'))

  expect(browserTrack.value?.title).toBe('one')
  expect(deck.paused).toBe(true)
  expect(deck.play).toHaveBeenCalledTimes(1)
  expect(toast).toHaveBeenCalledExactlyOnceWith('browser_load_failed', true)

  toggleBrowser()
  expect(deck.src).toBe(tracks[0]?.path)
  expect(deck.currentTime).toBe(4)
  expect(deck.error).toBeNull()
  expect(deck.play).toHaveBeenCalledTimes(2)
  stopInBrowser()
})
