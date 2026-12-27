import { describe, expect, it } from 'vitest'
import {
  formatBitrate,
  formatDuration,
  parseYouTubeTarget,
  pickThumbnailUrl,
  sanitizeFilename,
  youtubePlaylistUrl,
  youtubeVideoUrl,
} from '../../src/lib/invidious'
import { normalizeMirrorUrl } from '../../src/stores/hostState'
import { computeBackoffMs, isRetryableYouTubeError } from '../../src/stores/youtube'

describe('invidious helpers', () => {
  it('normalizes mirror URLs and rejects invalid schemes', () => {
    expect(normalizeMirrorUrl('http://192.168.1.158:3000/')).toBe('http://192.168.1.158:3000')
    expect(normalizeMirrorUrl('https://inv.example.com///')).toBe('https://inv.example.com')
    expect(normalizeMirrorUrl('ftp://invalid')).toBe('')
    expect(normalizeMirrorUrl('   ')).toBe('')
  })

  it('parses YouTube video and playlist URLs and bare IDs', () => {
    expect(parseYouTubeTarget('https://www.youtube.com/watch?v=b9rgwin7NTM')).toEqual({
      kind: 'video',
      id: 'b9rgwin7NTM',
    })
    expect(parseYouTubeTarget('https://youtu.be/b9rgwin7NTM')).toEqual({
      kind: 'video',
      id: 'b9rgwin7NTM',
    })
    expect(parseYouTubeTarget('https://music.youtube.com/watch?v=b9rgwin7NTM&list=PL1234567890')).toEqual({
      kind: 'video',
      id: 'b9rgwin7NTM',
    })
    expect(parseYouTubeTarget('https://www.youtube.com/playlist?list=PL1234567890abcdef')).toEqual({
      kind: 'playlist',
      id: 'PL1234567890abcdef',
    })
    expect(parseYouTubeTarget('b9rgwin7NTM')).toEqual({ kind: 'video', id: 'b9rgwin7NTM' })
    expect(parseYouTubeTarget('lofi hip hop')).toBeNull()
  })

  it('resolves relative thumbnails against the active mirror', () => {
    expect(
      pickThumbnailUrl('http://192.168.1.158:3000/', [
        { quality: 'default', url: '/vi/abc/default.jpg' },
        { quality: 'maxresdefault', url: '/vi/abc/maxresdefault.jpg' },
      ]),
    ).toBe('http://192.168.1.158:3000/vi/abc/maxresdefault.jpg')
  })

  it('sanitizes filenames for exFAT and formats metadata', () => {
    expect(sanitizeFilename('Artist: Title / 2026?')).toBe('Artist Title 2026')
    expect(formatBitrate(143033)).toBe('143 kbps')
    expect(formatDuration(185)).toBe('3:05')
    expect(formatDuration(3665)).toBe('1:01:05')
    expect(youtubeVideoUrl('abc123')).toBe('https://www.youtube.com/watch?v=abc123')
    expect(youtubePlaylistUrl('PL999')).toBe('https://www.youtube.com/playlist?list=PL999')
  })

  it('classifies retryable errors and computes exponential backoff', () => {
    expect(isRetryableYouTubeError('HTTP 429')).toBe(true)
    expect(isRetryableYouTubeError('HTTP 503')).toBe(true)
    expect(isRetryableYouTubeError('Failed to fetch')).toBe(true)
    expect(isRetryableYouTubeError('HTTP 403')).toBe(true)
    expect(isRetryableYouTubeError('No audio-only streams available for this video')).toBe(false)
    expect(isRetryableYouTubeError('No Invidious mirrors configured')).toBe(false)
    expect(isRetryableYouTubeError('HTTP 404')).toBe(false)

    expect(computeBackoffMs(1, 0)).toBe(3000)
    expect(computeBackoffMs(2, 0)).toBe(8000)
    expect(computeBackoffMs(3, 0)).toBe(20000)
    expect(computeBackoffMs(1, 1)).toBeGreaterThan(3000)
  })
})
