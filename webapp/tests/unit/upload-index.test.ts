import { afterEach, expect, it, vi } from 'vitest'
import { cardFetch, ensureScan, getCardScanState, onCardScanState } from '../../src/cardmode/client'
import { startUpload, uploadJobs, uploadLocation } from '../../src/stores/uploads'
import { uploadUSB } from '../../src/stores/usb'

vi.mock('../../src/stores/usb', () => ({
  uploadUSB: vi.fn(),
  usbFallbackReason: () => null,
  readUSB: () => null,
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('publishes the new music revision and keeps the file and nested folder after completion', async () => {
  vi.mocked(uploadUSB).mockResolvedValue(true)
  const paths: string[] = []
  const path = '/Music/Artist/Album/Track.wav'
  const manifest = {
    root: '/',
    revision: '7',
    truncated: false,
    entries: [{ name: 'Track.wav', path, size: 44, is_dir: 0, mtime: 100 }],
  }
  const fetcher: typeof fetch = (input) => {
    const url = input instanceof Request ? input.url : input.toString()
    paths.push(url)
    if (url === '/api/manifest?refresh=1') return Promise.resolve(Response.json(manifest))
    if (url === '/files' + path) return Promise.resolve(new Response(new Uint8Array(44)))
    return Promise.resolve(new Response(null, { status: 404 }))
  }
  vi.stubGlobal('fetch', fetcher)
  const ready: string[] = []
  const stop = onCardScanState((s) => {
    if (s.phase === 'ready') ready.push(s.revision)
  })
  try {
    await startUpload('/Music/', [
      { relPath: 'Artist/Album/Track.wav', file: new File([new Uint8Array(44)], 'Track.wav') },
    ])
    await ensureScan()
    expect(ready).toEqual(['7'])
    expect(getCardScanState().total).toBe(1)
    expect(paths).toEqual(['/api/manifest?refresh=1', '/files' + path])
    expect(await (await cardFetch('/api/data/tracks?limit=10&offset=0')).text()).toContain('Track.wav')
    const job = uploadJobs.jobs[0]
    if (!job) throw Error('missing upload')
    expect(uploadLocation(job)).toEqual({ name: 'Track.wav', folder: '/Music/Artist/Album' })
  } finally {
    stop()
  }
})

it('never replays a USB write after an uncertain ACK', async () => {
  vi.mocked(uploadUSB).mockResolvedValue(false)
  const http = vi.fn()
  vi.stubGlobal('XMLHttpRequest', http)
  expect(await startUpload('/Music', [{ relPath: 'song.mp3', file: new File(['test'], 'song.mp3') }])).toEqual({
    uploaded: 0,
    failed: 1,
  })
  expect(http).not.toHaveBeenCalled()
})

it('keeps the original folder when picking a file directly at card root', () => {
  expect(uploadLocation({ targetFolder: '/', currentName: 'song.mp3' })).toEqual({ name: 'song.mp3', folder: '/' })
})
