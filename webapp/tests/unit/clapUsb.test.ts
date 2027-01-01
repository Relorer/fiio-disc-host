import { afterEach, expect, it, vi } from 'vitest'
import { ClapAudioReader } from '../../src/stores/clapAudio'
import { clapState, clapStats, createWaveScorer, startClapIndexing } from '../../src/stores/clap'

const usb = vi.hoisted(() => ({ isUsbConnected: vi.fn(() => true), readUSB: vi.fn() }))
vi.mock('../../src/stores/usb', () => usb)
vi.mock('../../src/cardmode/client', () => ({ cardAudioUrl: (path: string) => '/files' + path }))
vi.mock('../../src/stores/hostState', () => ({ dislikedSet: { value: new Set() } }))
vi.mock('../../src/stores/library', () => ({
  tracks: {
    value: [
      { path: '/Music/a.mp3', title: 'a' },
      { path: '/Music/b.mp3', title: 'b' },
    ],
  },
}))
vi.mock('../../src/lib/idb', () => ({
  cacheGet: vi.fn(() => Promise.resolve(undefined)),
  cacheSet: vi.fn(() => Promise.resolve()),
  cacheSetChecked: vi.fn(() => Promise.resolve(true)),
  cacheDeleteChecked: vi.fn(() => Promise.resolve(true)),
  cacheDelete: vi.fn(() => Promise.resolve()),
}))
vi.mock('../../src/i18n', () => ({ t: (key: string) => key }))
vi.mock('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2', () => ({
  env: {},
  AutoProcessor: { from_pretrained: () => () => ({}) },
  ClapAudioModelWithProjection: {
    from_pretrained: () => () => ({ audio_embeds: { data: new Float32Array(512).fill(1) } }),
  },
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  usb.isUsbConnected.mockReturnValue(true)
  usb.readUSB.mockReset()
})

it('serializes entire cable reads while CLAP workers run concurrently', async () => {
  const reader = new ClapAudioReader()
  let finish!: () => void
  const response = new Response(
    new ReadableStream({
      start(controller) {
        finish = () => controller.close()
      },
    }),
  )
  usb.readUSB.mockResolvedValueOnce(response).mockResolvedValueOnce(new Response('second'))
  const tasks = [reader.read('/a'), reader.read('/b')]
  await vi.waitFor(() => expect(response.bodyUsed).toBe(true))
  expect(usb.readUSB).toHaveBeenCalledTimes(1)
  finish()
  const [, second] = await Promise.all(tasks)
  expect(new TextDecoder().decode(second)).toBe('second')
})

it('restarts only the interrupted read when the cable session recovers', async () => {
  vi.useFakeTimers()
  usb.readUSB
    .mockImplementationOnce(() => {
      usb.isUsbConnected.mockReturnValue(false)
      setTimeout(() => usb.isUsbConnected.mockReturnValue(true), 500)
      return null
    })
    .mockResolvedValueOnce(new Response('recovered'))
  const task = new ClapAudioReader().read('/Music/test.mp3')
  await vi.advanceTimersByTimeAsync(600)
  expect(new TextDecoder().decode(await task)).toBe('recovered')
  expect(usb.readUSB).toHaveBeenCalledTimes(2)
})

it('keeps network reads for runs without a cable', async () => {
  usb.isUsbConnected.mockReturnValue(false)
  const fetch = vi.fn().mockResolvedValue(new Response('audio'))
  vi.stubGlobal('fetch', fetch)
  await new ClapAudioReader().read('/a')
  expect(fetch).toHaveBeenCalledWith('/files/a', expect.anything())
  expect(usb.readUSB).not.toHaveBeenCalled()
})

it('pauses without blacklisting on disconnect, then resumes indexing entirely over USB', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn().mockRejectedValue(Error('Wi-Fi disabled'))
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('window', {
    AudioContext: class {
      decodeAudioData() {
        return {
          duration: 1,
          sampleRate: 48000,
          numberOfChannels: 1,
          length: 48000,
          getChannelData: () => new Float32Array(48000),
        }
      }
      close() {
        return Promise.resolve()
      }
    },
  })
  clapState.concurrencyMode = 2
  clapState.pacingMs = 0
  usb.readUSB.mockImplementationOnce(() => {
    usb.isUsbConnected.mockReturnValue(false)
    return null
  })
  const run = startClapIndexing()
  await vi.advanceTimersByTimeAsync(6500)
  await run
  expect(clapState.lastError).toBe('clap_usb_paused')
  expect(clapState.status).toBe('paused')
  expect(clapStats.value.failed).toBe(0)
  usb.isUsbConnected.mockReturnValue(true)
  usb.readUSB.mockImplementation(() => new Response('audio'))
  await startClapIndexing()
  expect(clapState.status).toBe('done')
  expect(clapStats.value.indexed).toBe(2)
  const liked = new Set(['/Music/a.mp3'])
  const iterations = vi.spyOn(liked, Symbol.iterator)
  const score = createWaveScorer(liked)
  for (let i = 0; i < 1000; i++) expect(score('/Music/b.mp3', '/Music/a.mp3')).toBeCloseTo(1)
  expect(iterations).toHaveBeenCalledTimes(1)
  expect(score('/missing', null)).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})
