import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SoundCloudAudioError } from '../../src/lib/soundcloudAudio'
import { SoundCloudError, type Track } from '../../src/lib/soundcloud'
import type { UploadProgress } from '../../src/stores/hostState'
import {
  SOUNDCLOUD_FILENAME_MAX_BYTES,
  SoundCloudSaveError,
  buildSoundCloudFilename,
  sanitizeSoundCloudFilenamePart,
  saveSoundCloudTrack,
  soundCloudTargetFolder,
  type SoundCloudSaveProgress,
} from '../../src/stores/soundcloud'

const mocks = vi.hoisted(() => ({
  resolveSoundCloudTrack: vi.fn(),
  prepareSoundCloud: vi.fn(),
  fetchPart: vi.fn(),
  fetchCover: vi.fn(),
  closeSession: vi.fn(),
  assembleSoundCloudM4A: vi.fn(),
  tagDownload: vi.fn(),
  uploadFilesToCard: vi.fn(),
  saveCoverSidecar: vi.fn(),
  refreshCardAfterChange: vi.fn(),
  hostState: { settings: { musicImportFolder: '/Music' } },
}))

vi.mock('../../src/lib/soundcloud', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/soundcloud')>()
  return {
    ...actual,
    resolveSoundCloudTrack: mocks.resolveSoundCloudTrack,
    prepareSoundCloud: mocks.prepareSoundCloud,
    fetchPart: mocks.fetchPart,
    fetchCover: mocks.fetchCover,
    closeSession: mocks.closeSession,
  }
})

vi.mock('../../src/lib/soundcloudAudio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/soundcloudAudio')>()
  return { ...actual, assembleSoundCloudM4A: mocks.assembleSoundCloudM4A }
})

vi.mock('../../src/lib/downloadTags', () => ({ tagDownload: mocks.tagDownload }))

vi.mock('../../src/stores/hostState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/stores/hostState')>()
  return {
    ...actual,
    hostState: mocks.hostState,
    uploadFilesToCard: mocks.uploadFilesToCard,
    saveCoverSidecar: mocks.saveCoverSidecar,
    refreshCardAfterChange: mocks.refreshCardAfterChange,
  }
})

const TRACK: Track = {
  id: '1000001',
  title: 'Daylight Test Tone',
  artist: 'Synthetic Artist',
  permalink: 'https://soundcloud.com/synthetic-artist/daylight-test-tone',
  durationMs: 25000,
  hasCover: true,
  unavailableReason: null,
}

const PREPARED = {
  session: 'fixture-session-0001',
  quality: 'aac_160k',
  partCount: 4,
  durationMs: 25000,
  hasInit: true,
}

const ASSEMBLED = {
  blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/mp4' }),
  mimeType: 'audio/mp4',
  byteLength: 4,
  durationMs: 25000,
  sampleRate: 44100,
  channels: 2,
  sampleCount: 100,
  container: 'fmp4' as const,
  partCount: 4,
}

const COVER_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])

const order: string[] = []
let lastTags: Record<string, unknown> | null = null

function partBytes(index: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([index + 1, index + 10, index + 20])
}

function uploadProgress(loaded: number, total: number): UploadProgress {
  return {
    doneFiles: 0,
    totalFiles: 1,
    loadedBytes: loaded,
    totalBytes: total,
    fileLoadedBytes: loaded,
    fileTotalBytes: total,
    speedBps: 1,
    currentName: 'track.m4a',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  order.length = 0
  lastTags = null
  mocks.hostState.settings.musicImportFolder = '/Music'

  mocks.resolveSoundCloudTrack.mockImplementation((url: string) => {
    order.push(`resolve:${url}`)
    return Promise.resolve(TRACK)
  })
  mocks.prepareSoundCloud.mockImplementation((id: string) => {
    order.push(`prepare:${id}`)
    return Promise.resolve(PREPARED)
  })
  mocks.fetchPart.mockImplementation(
    (_session: string, index: number, options?: { onProgress?: (loaded: number, total: number | null) => void }) => {
      order.push(`part:${index}`)
      const bytes = partBytes(index)
      if (index === 0) options?.onProgress?.(1, null)
      options?.onProgress?.(bytes.byteLength, null)
      return Promise.resolve(bytes)
    },
  )
  mocks.closeSession.mockImplementation((session: string) => {
    order.push(`close:${session}`)
    return Promise.resolve()
  })
  mocks.assembleSoundCloudM4A.mockImplementation(() => {
    order.push('assemble')
    return Promise.resolve(ASSEMBLED)
  })
  mocks.fetchCover.mockImplementation((id: string) => {
    order.push(`cover:${id}`)
    return Promise.resolve({ bytes: COVER_BYTES, mimeType: 'image/jpeg' })
  })
  mocks.tagDownload.mockImplementation(async (file: File, tags: Record<string, unknown>) => {
    order.push('tagDownload')
    lastTags = tags
    return new File([await file.arrayBuffer(), new Uint8Array([9, 9])], file.name, { type: file.type })
  })
  mocks.uploadFilesToCard.mockImplementation(
    (
      folder: string,
      items: Array<{ relPath: string; file: File }>,
      onProgress?: (progress: UploadProgress) => void,
    ) => {
      order.push(`upload:${folder}:${items[0]?.relPath ?? ''}`)
      onProgress?.(uploadProgress(5, 10))
      onProgress?.(uploadProgress(10, 10))
      return Promise.resolve({ uploaded: 1, failed: 0, cancelled: false })
    },
  )
  mocks.saveCoverSidecar.mockImplementation((path: string, blob: Blob, perTrack: boolean) => {
    order.push(`sidecar:${path}:${String(perTrack)}:${blob.type}`)
    return Promise.resolve(true)
  })
  mocks.refreshCardAfterChange.mockImplementation((changed: Set<string>) => {
    order.push(`refresh:${[...changed].join(',')}`)
    return Promise.resolve()
  })
})

describe('SoundCloud filename and folder helpers', () => {
  it('sanitizes forbidden FAT/path characters, controls, repeated dots and edge spaces', () => {
    expect(sanitizeSoundCloudFilenamePart('  A/B\\C:D*E?F"G<H>I|J\u0000\u001f\t ')).toBe('A B C D E F G H I J')
    expect(sanitizeSoundCloudFilenamePart('..Hello...World..')).toBe('Hello.World')
    expect(sanitizeSoundCloudFilenamePart('  . .  ')).toBe('')
    expect(buildSoundCloudFilename({ id: '1000001', artist: 'A/B', title: 'C:D' })).toBe('A B - C D [1000001].m4a')
    expect(buildSoundCloudFilename({ id: '1000002', artist: '   ', title: '' })).toBe(
      'Unknown Artist - Unknown Title [1000002].m4a',
    )
  })

  it('keeps the id suffix and UTF-8 length limit while truncating artist/title', () => {
    const id = '12345678901234567890'
    const name = buildSoundCloudFilename({
      id,
      artist: 'Артист '.repeat(40),
      title: 'Название '.repeat(40),
    })
    expect(name.endsWith(` [${id}].m4a`)).toBe(true)
    expect(new TextEncoder().encode(name).byteLength).toBeLessThanOrEqual(SOUNDCLOUD_FILENAME_MAX_BYTES)
    expect(name).toContain(' - ')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    expect(decoder.decode(new TextEncoder().encode(name))).toBe(name)

    const emoji = buildSoundCloudFilename({ id: '7', artist: '🎵'.repeat(100), title: '🎶'.repeat(100) })
    expect(emoji.endsWith(' [7].m4a')).toBe(true)
    expect(decoder.decode(new TextEncoder().encode(emoji))).toBe(emoji)
    expect(new TextEncoder().encode(emoji).byteLength).toBeLessThanOrEqual(SOUNDCLOUD_FILENAME_MAX_BYTES)
  })

  it('gives tracks with the same title different names because of the id', () => {
    const a = buildSoundCloudFilename({ id: '1000001', artist: 'Same Artist', title: 'Same Title' })
    const b = buildSoundCloudFilename({ id: '1000002', artist: 'Same Artist', title: 'Same Title' })
    expect(a).toBe('Same Artist - Same Title [1000001].m4a')
    expect(b).toBe('Same Artist - Same Title [1000002].m4a')
    expect(a).not.toBe(b)
  })

  it('builds the target folder from the music import setting with root and blank handling', () => {
    expect(soundCloudTargetFolder('/Music')).toBe('/Music/SoundCloud')
    expect(soundCloudTargetFolder('/Music/')).toBe('/Music/SoundCloud')
    expect(soundCloudTargetFolder('//Music//')).toBe('/Music/SoundCloud')
    expect(soundCloudTargetFolder('/mnt/card/Music')).toBe('/mnt/card/Music/SoundCloud')
    expect(soundCloudTargetFolder('Custom\\Music')).toBe('/Custom/Music/SoundCloud')
    expect(soundCloudTargetFolder('/')).toBe('/SoundCloud')
    expect(soundCloudTargetFolder('')).toBe('/Music/SoundCloud')
    expect(soundCloudTargetFolder('   ')).toBe('/Music/SoundCloud')
  })
})

describe('saveSoundCloudTrack', () => {
  it('prepares, fetches parts in order, assembles, tags, uploads, writes the sidecar and refreshes', async () => {
    const controller = new AbortController()
    const result = await saveSoundCloudTrack(TRACK, { signal: controller.signal })

    const fileName = 'Synthetic Artist - Daylight Test Tone [1000001].m4a'
    const savedPath = `/Music/SoundCloud/${fileName}`
    expect(order).toEqual([
      'prepare:1000001',
      'part:0',
      'part:1',
      'part:2',
      'part:3',
      'close:fixture-session-0001',
      'assemble',
      'cover:1000001',
      'tagDownload',
      `upload:/Music/SoundCloud:${fileName}`,
      `sidecar:${savedPath}:true:image/jpeg`,
      `refresh:${savedPath},/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].jpg`,
    ])

    expect(mocks.prepareSoundCloud).toHaveBeenCalledWith('1000001', { signal: controller.signal })
    for (const [index, call] of mocks.fetchPart.mock.calls.entries()) {
      expect(call[0]).toBe('fixture-session-0001')
      expect(call[1]).toBe(index)
      const options = call[2] as { signal?: AbortSignal; onProgress?: unknown }
      expect(options.signal).toBe(controller.signal)
      expect(options.onProgress).toEqual(expect.any(Function))
    }
    expect(mocks.closeSession).toHaveBeenCalledTimes(1)
    expect(mocks.closeSession).toHaveBeenCalledWith('fixture-session-0001')

    const [partsArg, assembleOptions] = mocks.assembleSoundCloudM4A.mock.calls[0] as [
      Array<{ index: number; bytes: Uint8Array<ArrayBuffer> }>,
      { hasInit: boolean; expectedDurationMs: number; signal?: AbortSignal },
    ]
    expect(partsArg).toEqual([0, 1, 2, 3].map((index) => ({ index, bytes: partBytes(index) })))
    expect(assembleOptions).toEqual({ hasInit: true, expectedDurationMs: 25000, signal: controller.signal })

    expect(mocks.fetchCover).toHaveBeenCalledWith('1000001', { signal: controller.signal })
    const [tagFile, tags] = mocks.tagDownload.mock.calls[0] as [
      File,
      { artist: string; title: string; album: string; cover: Blob | null },
    ]
    expect(tagFile).toBeInstanceOf(File)
    expect(tagFile.name).toBe(fileName)
    expect(tagFile.type).toBe('audio/mp4')
    expect(tags.artist).toBe('Synthetic Artist')
    expect(tags.title).toBe('Daylight Test Tone')
    expect(tags.album).toBe('SoundCloud')
    const coverBlob = tags.cover
    expect(coverBlob).toBeInstanceOf(Blob)
    expect(coverBlob?.type).toBe('image/jpeg')
    if (!coverBlob) throw new Error('expected embedded cover')
    expect(new Uint8Array(await coverBlob.arrayBuffer())).toEqual(COVER_BYTES)
    expect(lastTags).toEqual(tags)

    const [folder, items, onProgress, uploadOptions] = mocks.uploadFilesToCard.mock.calls[0] as [
      string,
      Array<{ relPath: string; file: File }>,
      ((progress: UploadProgress) => void) | undefined,
      { signal?: AbortSignal } | undefined,
    ]
    expect(folder).toBe('/Music/SoundCloud')
    expect(items).toHaveLength(1)
    expect(items[0]?.relPath).toBe(fileName)
    expect(items[0]?.file).toBeInstanceOf(File)
    expect(items[0]?.file.name).toBe(fileName)
    expect(items[0]?.file.type).toBe('audio/mp4')
    expect(items[0]?.file.size).toBe(6)
    expect(typeof onProgress).toBe('function')
    expect(uploadOptions).toEqual({ signal: controller.signal })

    expect(mocks.saveCoverSidecar).toHaveBeenCalledTimes(1)
    const sidecarArgs = mocks.saveCoverSidecar.mock.calls[0] as [string, Blob, boolean]
    expect(sidecarArgs[0]).toBe(savedPath)
    expect(sidecarArgs[1]).toBeInstanceOf(Blob)
    expect(sidecarArgs[1].type).toBe('image/jpeg')
    expect(sidecarArgs[2]).toBe(true)

    const refreshSet = mocks.refreshCardAfterChange.mock.calls[0]?.[0] as Set<string>
    expect([...refreshSet].sort()).toEqual([
      '/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].jpg',
      savedPath,
    ])

    expect(result).toEqual({
      id: '1000001',
      track: TRACK,
      artist: 'Synthetic Artist',
      title: 'Daylight Test Tone',
      album: 'SoundCloud',
      folder: '/Music/SoundCloud',
      fileName,
      savedPath,
      byteLength: 6,
      durationMs: 25000,
      sampleRate: 44100,
      channels: 2,
      container: 'fmp4',
      partCount: 4,
      quality: 'aac_160k',
      coverTagged: true,
      coverSaved: true,
      coverError: null,
      uploaded: 1,
      failed: 0,
    })
  })

  it('reports progress for parts, upload and sidecar stages', async () => {
    const events: SoundCloudSaveProgress[] = []
    await saveSoundCloudTrack(TRACK, { onProgress: (progress) => events.push(progress) })

    expect(events[0]).toEqual({ stage: 'preparing' })
    expect(events.at(-1)).toEqual({ stage: 'done' })
    const stages = events.map((event) => event.stage)
    expect(stages.indexOf('downloading')).toBeLessThan(stages.indexOf('assembling'))
    expect(stages.indexOf('assembling')).toBeLessThan(stages.indexOf('tagging'))
    expect(stages.indexOf('tagging')).toBeLessThan(stages.indexOf('uploading'))
    expect(stages.indexOf('uploading')).toBeLessThan(stages.indexOf('saving-cover'))

    expect(events).toContainEqual({
      stage: 'downloading',
      partIndex: 0,
      partCount: 4,
      partLoadedBytes: 1,
      partTotalBytes: null,
      loadedBytes: 1,
    })
    expect(events).toContainEqual({
      stage: 'downloading',
      partIndex: 0,
      partCount: 4,
      partLoadedBytes: 3,
      partTotalBytes: null,
      loadedBytes: 3,
    })
    expect(events).toContainEqual({
      stage: 'downloading',
      partIndex: 3,
      partCount: 4,
      partLoadedBytes: 3,
      partTotalBytes: null,
      loadedBytes: 12,
    })
    const uploadEvents = events.filter((event) => event.stage === 'uploading')
    expect(uploadEvents.map((event) => event.uploadPercent)).toEqual([0, 50, 100, 100])
  })

  it('closes the session in finally when prepare, a part or assembly fails', async () => {
    mocks.prepareSoundCloud.mockRejectedValueOnce(new SoundCloudError('unavailable', 'unavailable', { status: 422 }))
    await expect(saveSoundCloudTrack(TRACK)).rejects.toMatchObject({ code: 'unavailable' })
    expect(mocks.closeSession).not.toHaveBeenCalled()
    expect(mocks.fetchPart).not.toHaveBeenCalled()
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()

    order.length = 0
    mocks.fetchPart.mockImplementation((_session: string, index: number) => {
      order.push(`part:${index}`)
      if (index === 1) throw new SoundCloudError('upstream_unavailable', 'part failed', { status: 503 })
      return Promise.resolve(partBytes(index))
    })
    await expect(saveSoundCloudTrack(TRACK)).rejects.toMatchObject({ code: 'upstream_unavailable' })
    expect(order).toEqual(['prepare:1000001', 'part:0', 'part:1', 'close:fixture-session-0001'])
    expect(mocks.closeSession).toHaveBeenCalledWith('fixture-session-0001')
    expect(mocks.assembleSoundCloudM4A).not.toHaveBeenCalled()
    expect(mocks.fetchCover).not.toHaveBeenCalled()
    expect(mocks.tagDownload).not.toHaveBeenCalled()
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.refreshCardAfterChange).not.toHaveBeenCalled()

    order.length = 0
    mocks.fetchPart.mockImplementation((_session: string, index: number) => {
      order.push(`part:${index}`)
      return Promise.resolve(partBytes(index))
    })
    mocks.assembleSoundCloudM4A.mockImplementationOnce(() => {
      order.push('assemble')
      throw new Error('boom')
    })
    await expect(saveSoundCloudTrack(TRACK)).rejects.toThrow('boom')
    expect(order).toEqual([
      'prepare:1000001',
      'part:0',
      'part:1',
      'part:2',
      'part:3',
      'close:fixture-session-0001',
      'assemble',
    ])
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()
  })

  it('closes the session even when cancellation aborts a part fetch', async () => {
    const controller = new AbortController()
    order.length = 0
    mocks.fetchPart.mockImplementation((_session: string, index: number) => {
      order.push(`part:${index}`)
      if (index === 1) {
        controller.abort()
        throw controller.signal.reason
      }
      return Promise.resolve(partBytes(index))
    })
    await expect(saveSoundCloudTrack(TRACK, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(order).toEqual(['prepare:1000001', 'part:0', 'part:1', 'close:fixture-session-0001'])
    expect(mocks.closeSession).toHaveBeenCalledWith('fixture-session-0001')
    expect(mocks.assembleSoundCloudM4A).not.toHaveBeenCalled()
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()
  })

  it('still reports the main error/success when closeSession fails', async () => {
    mocks.closeSession.mockRejectedValueOnce(new Error('close failed'))
    await expect(saveSoundCloudTrack(TRACK)).resolves.toMatchObject({
      savedPath: '/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a',
    })

    mocks.closeSession.mockRejectedValueOnce(new Error('close failed too'))
    mocks.fetchPart.mockImplementation((_session: string, index: number) => {
      if (index === 0) throw new SoundCloudError('session_expired', 'expired', { status: 410 })
      return Promise.resolve(partBytes(index))
    })
    await expect(saveSoundCloudTrack(TRACK)).rejects.toMatchObject({ code: 'session_expired' })
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
  })

  it('writes nothing to the card when the assembled audio is incomplete or broken', async () => {
    for (const error of [
      new SoundCloudAudioError('truncated', 'missing tail', { partIndex: 2 }),
      new SoundCloudAudioError('duration_mismatch', 'too short'),
    ]) {
      order.length = 0
      mocks.assembleSoundCloudM4A.mockImplementationOnce(() => {
        order.push('assemble')
        throw error
      })
      await expect(saveSoundCloudTrack(TRACK)).rejects.toBe(error)
      expect(order).toEqual([
        'prepare:1000001',
        'part:0',
        'part:1',
        'part:2',
        'part:3',
        'close:fixture-session-0001',
        'assemble',
      ])
      expect(mocks.fetchCover).not.toHaveBeenCalled()
      expect(mocks.tagDownload).not.toHaveBeenCalled()
      expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()
      expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
      expect(mocks.refreshCardAfterChange).not.toHaveBeenCalled()
      mocks.fetchCover.mockClear()
      mocks.tagDownload.mockClear()
      mocks.uploadFilesToCard.mockClear()
      mocks.saveCoverSidecar.mockClear()
      mocks.refreshCardAfterChange.mockClear()
    }
  })

  it('fails cleanly on upload errors without writing the sidecar or repeating the upload', async () => {
    mocks.uploadFilesToCard.mockResolvedValueOnce({ uploaded: 0, failed: 1, cancelled: false })
    const failed = await saveSoundCloudTrack(TRACK).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(SoundCloudSaveError)
    expect((failed as SoundCloudSaveError).code).toBe('upload_failed')
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.refreshCardAfterChange).not.toHaveBeenCalled()

    mocks.uploadFilesToCard.mockReset()
    mocks.uploadFilesToCard.mockResolvedValueOnce({ uploaded: 0, failed: 0, cancelled: true })
    const cancelled = await saveSoundCloudTrack(TRACK).catch((error: unknown) => error)
    expect(cancelled).toBeInstanceOf(SoundCloudSaveError)
    expect((cancelled as SoundCloudSaveError).code).toBe('cancelled')
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.refreshCardAfterChange).not.toHaveBeenCalled()

    const networkError = new Error('network down')
    mocks.uploadFilesToCard.mockReset()
    mocks.uploadFilesToCard.mockRejectedValueOnce(networkError)
    const thrown = await saveSoundCloudTrack(TRACK).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(SoundCloudSaveError)
    expect((thrown as SoundCloudSaveError).code).toBe('upload_failed')
    expect((thrown as SoundCloudSaveError).cause).toBe(networkError)
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.refreshCardAfterChange).not.toHaveBeenCalled()
  })

  it('propagates abort requests before start, during cover fetch and during upload', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(saveSoundCloudTrack(TRACK, { signal: preAborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(mocks.prepareSoundCloud).not.toHaveBeenCalled()
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()

    order.length = 0
    mocks.fetchCover.mockImplementationOnce(() => {
      order.push('cover-abort')
      throw new DOMException('aborted', 'AbortError')
    })
    await expect(saveSoundCloudTrack(TRACK)).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.tagDownload).not.toHaveBeenCalled()
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()

    const controller = new AbortController()
    const reason = new Error('user cancelled upload')
    mocks.uploadFilesToCard.mockImplementationOnce(() => {
      controller.abort(reason)
      return Promise.resolve({ uploaded: 0, failed: 0, cancelled: true })
    })
    await expect(saveSoundCloudTrack(TRACK, { signal: controller.signal })).rejects.toBe(reason)
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.refreshCardAfterChange).not.toHaveBeenCalled()
  })

  it('wraps tagDownload failures as tag_failed and does not upload', async () => {
    mocks.tagDownload.mockRejectedValueOnce(new Error('Missing MP4 movie header'))
    const error = await saveSoundCloudTrack(TRACK).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(SoundCloudSaveError)
    expect((error as SoundCloudSaveError).code).toBe('tag_failed')
    expect((error as SoundCloudSaveError).message).toContain('Missing MP4 movie header')
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.closeSession).toHaveBeenCalledTimes(1)
  })

  it('skips the cover when hasCover is false and still tags/upload/refreshes', async () => {
    const result = await saveSoundCloudTrack({ ...TRACK, hasCover: false })
    expect(mocks.fetchCover).not.toHaveBeenCalled()
    expect(lastTags?.cover).toBeNull()
    expect(result.coverTagged).toBe(false)
    expect(result.coverSaved).toBe(false)
    expect(result.coverError).toBeNull()
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(mocks.refreshCardAfterChange).toHaveBeenCalledTimes(1)
    const refreshSet = mocks.refreshCardAfterChange.mock.calls[0]?.[0] as Set<string>
    expect([...refreshSet]).toEqual(['/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a'])
  })

  it('continues without a cover when fetching it fails and never repeats the upload', async () => {
    mocks.fetchCover.mockRejectedValueOnce(new SoundCloudError('upstream_unavailable', 'cover failed', { status: 503 }))
    const result = await saveSoundCloudTrack(TRACK)
    expect(mocks.fetchCover).toHaveBeenCalledTimes(1)
    expect(lastTags?.cover).toBeNull()
    expect(mocks.tagDownload).toHaveBeenCalledTimes(1)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(mocks.saveCoverSidecar).not.toHaveBeenCalled()
    expect(mocks.refreshCardAfterChange).toHaveBeenCalledTimes(1)
    expect(result.coverTagged).toBe(false)
    expect(result.coverSaved).toBe(false)
    expect(result.coverError).toBe('cover failed')
    expect(result.savedPath).toBe('/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a')
  })

  it('keeps the audio when saving the cover sidecar fails and embeds PNG covers', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    mocks.fetchCover.mockResolvedValueOnce({ bytes: pngBytes, mimeType: 'image/png' })
    mocks.saveCoverSidecar.mockResolvedValueOnce(false)
    const result = await saveSoundCloudTrack(TRACK)
    expect((lastTags?.cover as Blob | null)?.type).toBe('image/png')
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(mocks.saveCoverSidecar).toHaveBeenCalledTimes(1)
    expect(result.coverTagged).toBe(true)
    expect(result.coverSaved).toBe(false)
    expect(result.coverError).toBe('Cover sidecar was not saved')
    expect(mocks.refreshCardAfterChange).toHaveBeenCalledTimes(1)
    const refreshSet = mocks.refreshCardAfterChange.mock.calls[0]?.[0] as Set<string>
    expect([...refreshSet]).toEqual(['/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a'])

    mocks.saveCoverSidecar.mockReset()
    mocks.saveCoverSidecar.mockRejectedValueOnce(new Error('sidecar write failed'))
    mocks.refreshCardAfterChange.mockClear()
    const thrownResult = await saveSoundCloudTrack(TRACK)
    expect(thrownResult.coverSaved).toBe(false)
    expect(thrownResult.coverError).toBe('sidecar write failed')
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(2)
    expect(mocks.refreshCardAfterChange).toHaveBeenCalledTimes(1)
  })

  it('uses the suffix path for root folders, blank settings and arbitrary folders', async () => {
    mocks.hostState.settings.musicImportFolder = '/'
    let result = await saveSoundCloudTrack(TRACK)
    expect(result.folder).toBe('/SoundCloud')
    expect(result.savedPath).toBe('/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a')
    expect(mocks.uploadFilesToCard.mock.calls.at(-1)?.[0]).toBe('/SoundCloud')
    expect(mocks.saveCoverSidecar.mock.calls.at(-1)?.[0]).toBe(
      '/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a',
    )

    mocks.hostState.settings.musicImportFolder = ''
    result = await saveSoundCloudTrack(TRACK)
    expect(result.folder).toBe('/Music/SoundCloud')
    expect(result.savedPath).toBe('/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a')

    mocks.hostState.settings.musicImportFolder = '  /Audio/Card/  '
    result = await saveSoundCloudTrack(TRACK)
    expect(result.folder).toBe('/Audio/Card/SoundCloud')
    expect(mocks.uploadFilesToCard.mock.calls.at(-1)?.[0]).toBe('/Audio/Card/SoundCloud')
  })

  it('accepts a bare track id with fallbacks and does not need resolve', async () => {
    const result = await saveSoundCloudTrack('1000002')
    expect(mocks.resolveSoundCloudTrack).not.toHaveBeenCalled()
    expect(mocks.prepareSoundCloud).toHaveBeenCalledWith('1000002', { signal: undefined })
    expect(result.track).toBeNull()
    expect(result.fileName).toBe('Unknown Artist - Unknown Title [1000002].m4a')
    expect(result.artist).toBe('Unknown Artist')
    expect(result.title).toBe('Unknown Title')
    expect(lastTags).toMatchObject({
      artist: 'Unknown Artist',
      title: 'Unknown Title',
      album: 'SoundCloud',
    })
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
  })

  it('resolves a SoundCloud URL before prepare and uses its metadata', async () => {
    const controller = new AbortController()
    const events: SoundCloudSaveProgress[] = []
    const url = '  https://soundcloud.com/synthetic-artist/daylight-test-tone  '
    const result = await saveSoundCloudTrack(url, {
      signal: controller.signal,
      onProgress: (progress) => events.push(progress),
    })
    expect(mocks.resolveSoundCloudTrack).toHaveBeenCalledWith(url.trim(), { signal: controller.signal })
    expect(order.indexOf(`resolve:${url.trim()}`)).toBeLessThan(order.indexOf('prepare:1000001'))
    expect(events[0]).toEqual({ stage: 'resolving' })
    expect(result.track).toBe(TRACK)
    expect(result.fileName).toBe('Synthetic Artist - Daylight Test Tone [1000001].m4a')
    expect(mocks.prepareSoundCloud).toHaveBeenCalledWith('1000001', { signal: controller.signal })
  })

  it('does not overwrite tracks with the same title but different ids', async () => {
    await saveSoundCloudTrack({ ...TRACK, id: '1000001' })
    await saveSoundCloudTrack({ ...TRACK, id: '1000002' })
    const uploads = mocks.uploadFilesToCard.mock.calls as Array<[string, Array<{ relPath: string }>]>
    expect(uploads[0]?.[1][0]?.relPath).toBe('Synthetic Artist - Daylight Test Tone [1000001].m4a')
    expect(uploads[1]?.[1][0]?.relPath).toBe('Synthetic Artist - Daylight Test Tone [1000002].m4a')
  })
})
