import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UploadProgress } from '../../src/stores/hostState'
import type { Track } from '../../src/lib/soundcloud'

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

function track(id: string, title = `Track ${id}`): Track {
  return {
    id,
    title,
    artist: 'Synthetic Artist',
    permalink: `https://soundcloud.com/synthetic-artist/track-${id}`,
    durationMs: 25000,
    hasCover: true,
    unavailableReason: null,
  }
}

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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function uploadItemName(call: unknown[]): string {
  const items = call[1] as Array<{ relPath: string }>
  return items[0]?.relPath ?? ''
}

let order: string[] = []

async function loadStore() {
  vi.resetModules()
  const store = await import('../../src/stores/soundcloud')
  const lib = await import('../../src/lib/soundcloud')
  await import('../../src/lib/soundcloudAudio')
  return { store, SoundCloudError: lib.SoundCloudError }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await Promise.resolve()
  }
  await vi.advanceTimersByTimeAsync(0)
}

function jobOf(store: Awaited<ReturnType<typeof loadStore>>['store'], jobId: string) {
  const job = store.soundcloudJobs.jobs.find((item) => item.id === jobId)
  if (!job) throw new Error(`job ${jobId} not found`)
  return job
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.clearAllMocks()
  order = []
  mocks.hostState.settings.musicImportFolder = '/Music'

  mocks.resolveSoundCloudTrack.mockImplementation((url: string) => {
    order.push(`resolve:${url}`)
    return Promise.resolve(track('1000001', 'Resolved Track'))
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
  mocks.tagDownload.mockImplementation(async (file: File) => {
    order.push('tagDownload')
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
  mocks.saveCoverSidecar.mockResolvedValue(true)
  mocks.refreshCardAfterChange.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('SoundCloud download queue', () => {
  it('runs one job at a time and starts the second queued job after the first finishes', async () => {
    const gate = deferred()
    mocks.prepareSoundCloud.mockImplementation((id: string) => {
      order.push(`prepare:${id}`)
      if (id === '1') return gate.promise.then(() => PREPARED)
      return Promise.resolve(PREPARED)
    })
    const { store } = await loadStore()
    const a = store.enqueueSoundCloudTrack(track('1'))
    const b = store.enqueueSoundCloudTrack(track('2'))
    await flush()

    const jobA = jobOf(store, a.id)
    const jobB = jobOf(store, b.id)
    expect(jobA.status).toBe('resolving')
    expect(jobB.status).toBe('queued')
    expect(store.activeSoundCloudCount.value).toBe(2)
    expect(order.filter((line) => line.startsWith('prepare:'))).toEqual(['prepare:1'])

    gate.resolve()
    await flush()

    expect(jobOf(store, a.id).status).toBe('done')
    expect(jobOf(store, b.id).status).toBe('done')
    expect(order.filter((line) => line.startsWith('prepare:'))).toEqual(['prepare:1', 'prepare:2'])
    expect(order.filter((line) => line.startsWith('upload:'))).toEqual([
      'upload:/Music/SoundCloud:Synthetic Artist - Track 1 [1].m4a',
      'upload:/Music/SoundCloud:Synthetic Artist - Track 2 [2].m4a',
    ])
    expect(store.activeSoundCloudCount.value).toBe(0)
    expect(store.failedSoundCloudCount.value).toBe(0)
    expect(order.indexOf('close:fixture-session-0001')).toBeLessThan(order.indexOf('prepare:2'))
  })

  it('deduplicates active tracks by id and allows re-enqueue after done', async () => {
    const gate = deferred()
    mocks.prepareSoundCloud.mockImplementation((id: string) => {
      order.push(`prepare:${id}`)
      return gate.promise.then(() => PREPARED)
    })
    const { store } = await loadStore()
    const first = store.enqueueSoundCloudTrack(track('1000001'))
    const again = store.enqueueSoundCloudTrack(track('1000001', 'Other title'))
    const byId = store.enqueueSoundCloudTrack('1000001')
    await flush()
    expect(again.id).toBe(first.id)
    expect(byId.id).toBe(first.id)
    expect(store.soundcloudJobs.jobs).toHaveLength(1)

    gate.resolve()
    await flush()
    expect(jobOf(store, first.id).status).toBe('done')
    expect(order.filter((line) => line.startsWith('prepare:'))).toEqual(['prepare:1000001'])

    // URL inputs dedupe by URL while unresolved, and by resolved track id afterwards.
    const urlGate = deferred<Track>()
    mocks.resolveSoundCloudTrack.mockImplementationOnce(() => urlGate.promise)
    const url = 'https://soundcloud.com/synthetic-artist/track-1000002'
    const fromUrl = store.enqueueSoundCloudTrack(url)
    const fromUrlAgain = store.enqueueSoundCloudTrack(`  ${url}  `)
    await flush()
    expect(fromUrlAgain.id).toBe(fromUrl.id)
    urlGate.resolve(track('1000002'))
    await flush()
    expect(jobOf(store, fromUrl.id).status).toBe('done')
    expect(jobOf(store, fromUrl.id).trackId).toBe('1000002')

    const third = store.enqueueSoundCloudTrack(track('1000001'))
    expect(third.id).not.toBe(first.id)
    await flush()
    expect(jobOf(store, third.id).status).toBe('done')
  })

  it('cancels a queued job without ever starting it', async () => {
    const gate = deferred()
    mocks.prepareSoundCloud.mockImplementation((id: string) => {
      order.push(`prepare:${id}`)
      if (id === '1') return gate.promise.then(() => PREPARED)
      return Promise.resolve(PREPARED)
    })
    const { store } = await loadStore()
    const a = store.enqueueSoundCloudTrack(track('1'))
    const b = store.enqueueSoundCloudTrack(track('2'))
    await flush()
    store.cancelSoundCloudJob(b.id)
    expect(jobOf(store, b.id).status).toBe('cancelled')
    expect(jobOf(store, b.id).error).toBe('Cancelled')
    expect(jobOf(store, b.id).retryInSec).toBe(0)

    gate.resolve()
    await flush()
    expect(jobOf(store, a.id).status).toBe('done')
    expect(jobOf(store, b.id).status).toBe('cancelled')
    expect(order).not.toContain('prepare:2')
  })

  it('cancels the active job during a part download, aborts the signal and advances the queue', async () => {
    const fetchGate = deferred<Uint8Array<ArrayBuffer>>()
    let aborted = false
    let hangNextPart = true
    mocks.fetchPart.mockImplementation(
      (
        _session: string,
        index: number,
        options?: { signal?: AbortSignal; onProgress?: (loaded: number, total: number | null) => void },
      ) => {
        order.push(`part:${index}`)
        if (index === 1 && hangNextPart) {
          hangNextPart = false
          options?.signal?.addEventListener('abort', () => {
            aborted = true
            fetchGate.reject(new DOMException('The operation was aborted', 'AbortError'))
          })
          return fetchGate.promise
        }
        options?.onProgress?.(partBytes(index).byteLength, null)
        return Promise.resolve(partBytes(index))
      },
    )
    const { store } = await loadStore()
    const a = store.enqueueSoundCloudTrack(track('1'))
    const b = store.enqueueSoundCloudTrack(track('2'))
    await flush()
    expect(jobOf(store, a.id).status).toBe('downloading')
    expect(jobOf(store, a.id).partIndex).toBe(1)

    store.cancelSoundCloudJob(a.id)
    expect(jobOf(store, a.id).status).toBe('cancelled')
    await flush()

    expect(aborted).toBe(true)
    expect(order).toContain('close:fixture-session-0001')
    expect(jobOf(store, a.id).status).toBe('cancelled')
    expect(jobOf(store, b.id).status).toBe('done')
    expect(order.filter((line) => line.startsWith('prepare:'))).toEqual(['prepare:1', 'prepare:2'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels during upload, marks the card write uncertain and never retries automatically', async () => {
    mocks.uploadFilesToCard.mockImplementation(
      (
        folder: string,
        items: Array<{ relPath: string; file: File }>,
        _onProgress?: (progress: UploadProgress) => void,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((resolve) => {
          order.push(`upload:${folder}:${items[0]?.relPath ?? ''}`)
          options?.signal?.addEventListener('abort', () => resolve({ uploaded: 0, failed: 0, cancelled: true }))
        }),
    )
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    expect(jobOf(store, job.id).status).toBe('uploading')
    expect(jobOf(store, job.id).uploadStarted).toBe(true)

    store.cancelSoundCloudJob(job.id)
    await flush()
    await vi.advanceTimersByTimeAsync(60000)
    expect(jobOf(store, job.id).status).toBe('cancelled')
    expect(jobOf(store, job.id).writeUncertain).toBe(true)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)
  })

  it('retries failed pre-upload jobs only on retryFailedSoundCloudJobs', async () => {
    mocks.prepareSoundCloud.mockRejectedValueOnce(
      new (await import('../../src/lib/soundcloud')).SoundCloudError('unavailable', 'no AAC stream', {
        status: 422,
      }),
    )
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    expect(jobOf(store, job.id).status).toBe('error')
    expect(jobOf(store, job.id).errorCode).toBe('unavailable')
    expect(jobOf(store, job.id).error).toContain('no AAC stream')
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)
    expect(store.failedSoundCloudCount.value).toBe(1)

    await vi.advanceTimersByTimeAsync(60000)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)

    expect(store.retryFailedSoundCloudJobs()).toBe(1)
    await flush()
    expect(jobOf(store, job.id).status).toBe('done')
    expect(jobOf(store, job.id).attempt).toBe(1)
    expect(jobOf(store, job.id).error).toBe('')
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(2)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
  })

  it('does not retry host_unsupported or bad request errors', async () => {
    const { store, SoundCloudError } = await loadStore()
    const errors = [
      new SoundCloudError('host_unsupported', 'GET /api/soundcloud/prepare failed: host_unsupported', {
        status: 404,
      }),
      new SoundCloudError('bad_request', 'bad id', { status: 400 }),
      new SoundCloudError('not_found', 'missing track', { status: 404 }),
    ]
    for (const error of errors) {
      mocks.prepareSoundCloud.mockRejectedValueOnce(error)
      const job = store.enqueueSoundCloudTrack(track(String(100 + errors.indexOf(error))))
      await flush()
      const current = jobOf(store, job.id)
      expect(current.status).toBe('error')
      expect(current.errorCode).toBe(error.code)
      expect(current.attempt).toBe(1)
      await vi.advanceTimersByTimeAsync(60000)
      expect(current.status).toBe('error')
    }
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honours 429 Retry-After with backoff timers before retrying', async () => {
    const { SoundCloudError } = await import('../../src/lib/soundcloud')
    mocks.prepareSoundCloud.mockRejectedValueOnce(
      new SoundCloudError('rate_limited', 'too many requests', { status: 429, retryAfterSec: 3 }),
    )
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    expect(jobOf(store, job.id).status).toBe('waiting')
    expect(jobOf(store, job.id).attempt).toBe(1)
    expect(jobOf(store, job.id).retryInSec).toBe(3)
    expect(jobOf(store, job.id).errorCode).toBe('rate_limited')
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(2999)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)
    expect(jobOf(store, job.id).status).toBe('waiting')

    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(jobOf(store, job.id).status).toBe('done')
    expect(jobOf(store, job.id).retryInSec).toBe(0)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('backoffs network errors exponentially with a capped schedule and attempt limit', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { SoundCloudError } = await import('../../src/lib/soundcloud')
    mocks.prepareSoundCloud.mockRejectedValue(new SoundCloudError('network_error', 'network down'))
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    expect(jobOf(store, job.id).status).toBe('waiting')
    expect(jobOf(store, job.id).retryInSec).toBe(2)
    expect(jobOf(store, job.id).attempt).toBe(1)

    await vi.advanceTimersByTimeAsync(1999)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(2)
    expect(jobOf(store, job.id).status).toBe('waiting')
    expect(jobOf(store, job.id).attempt).toBe(2)
    expect(jobOf(store, job.id).retryInSec).toBe(4)

    await vi.advanceTimersByTimeAsync(3999)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(3)
    const failed = jobOf(store, job.id)
    expect(failed.status).toBe('error')
    expect(failed.attempt).toBe(3)
    expect(failed.errorCode).toBe('network_error')
    expect(failed.retryInSec).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    expect(store.computeSoundCloudBackoffMs(1, undefined, 0)).toBe(2000)
    expect(store.computeSoundCloudBackoffMs(2, undefined, 0)).toBe(4000)
    expect(store.computeSoundCloudBackoffMs(10, undefined, 0)).toBe(30000)
    expect(store.computeSoundCloudBackoffMs(1, 12, 0)).toBe(12000)
  })

  it('restarts prepare once from scratch on 410 session_expired', async () => {
    const { SoundCloudError } = await import('../../src/lib/soundcloud')
    let expireOnce = true
    mocks.fetchPart.mockImplementation(
      (_session: string, index: number, options?: { onProgress?: (l: number, t: number | null) => void }) => {
        order.push(`part:${index}`)
        if (expireOnce && index === 1) {
          expireOnce = false
          return Promise.reject(new SoundCloudError('session_expired', 'session expired', { status: 410 }))
        }
        options?.onProgress?.(partBytes(index).byteLength, null)
        return Promise.resolve(partBytes(index))
      },
    )
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    const done = jobOf(store, job.id)
    expect(done.status).toBe('done')
    expect(done.sessionRestarts).toBe(1)
    expect(done.attempt).toBe(1)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(2)
    expect(mocks.fetchPart).toHaveBeenCalledTimes(6) // 2 parts before expiry + 4 parts on restart
    expect(mocks.closeSession).toHaveBeenCalledTimes(2)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails after the single session restart instead of looping on repeated 410', async () => {
    const { SoundCloudError } = await import('../../src/lib/soundcloud')
    mocks.fetchPart.mockRejectedValue(new SoundCloudError('session_expired', 'session expired', { status: 410 }))
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    await vi.advanceTimersByTimeAsync(60000)
    const failed = jobOf(store, job.id)
    expect(failed.status).toBe('error')
    expect(failed.errorCode).toBe('session_expired')
    expect(failed.sessionRestarts).toBe(1)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(2)
    expect(mocks.closeSession).toHaveBeenCalledTimes(2)
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never auto-retries after upload started even for retryable-looking errors', async () => {
    mocks.uploadFilesToCard.mockRejectedValueOnce(new Error('network down during upload'))
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    const failed = jobOf(store, job.id)
    expect(failed.status).toBe('error')
    expect(failed.errorCode).toBe('upload_failed')
    expect(failed.writeUncertain).toBe(true)
    expect(failed.uploadStarted).toBe(true)
    expect(failed.attempt).toBe(1)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(120000)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)
    expect(jobOf(store, job.id).status).toBe('error')
    expect(vi.getTimerCount()).toBe(0)

    // retryFailed skips uncertain writes; explicit confirmed retry reuses the same file name.
    mocks.uploadFilesToCard.mockImplementation((folder: string, items: Array<{ relPath: string; file: File }>) => {
      order.push(`upload:${folder}:${items[0]?.relPath ?? ''}`)
      return Promise.resolve({ uploaded: 1, failed: 0, cancelled: false })
    })
    expect(store.retryFailedSoundCloudJobs()).toBe(0)
    await flush()
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
    expect(jobOf(store, job.id).status).toBe('error')

    expect(store.retrySoundCloudJob(job.id)).toBe(false)
    expect(store.retrySoundCloudJob(job.id, { confirmOverwrite: true })).toBe(true)
    await flush()
    expect(jobOf(store, job.id).status).toBe('done')
    expect(jobOf(store, job.id).writeUncertain).toBe(false)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(2)
    expect(uploadItemName(mocks.uploadFilesToCard.mock.calls[0] as unknown[])).toBe(
      'Synthetic Artist - Track 1 [1].m4a',
    )
    expect(uploadItemName(mocks.uploadFilesToCard.mock.calls[1] as unknown[])).toBe(
      'Synthetic Artist - Track 1 [1].m4a',
    )
    expect(jobOf(store, job.id).savedPath).toBe('/Music/SoundCloud/Synthetic Artist - Track 1 [1].m4a')
  })

  it('retries a tag failure manually without double card writes', async () => {
    mocks.tagDownload.mockRejectedValueOnce(new Error('Missing MP4 movie header'))
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    const failed = jobOf(store, job.id)
    expect(failed.status).toBe('error')
    expect(failed.errorCode).toBe('tag_failed')
    expect(failed.writeUncertain).toBe(false)
    expect(mocks.uploadFilesToCard).not.toHaveBeenCalled()

    expect(store.retryFailedSoundCloudJobs()).toBe(1)
    await flush()
    expect(jobOf(store, job.id).status).toBe('done')
    expect(mocks.tagDownload).toHaveBeenCalledTimes(2)
    expect(mocks.uploadFilesToCard).toHaveBeenCalledTimes(1)
  })

  it('reports part progress and upload progress separately', async () => {
    const uploadGate = deferred()
    mocks.uploadFilesToCard.mockImplementation(
      async (
        folder: string,
        items: Array<{ relPath: string; file: File }>,
        onProgress?: (progress: UploadProgress) => void,
      ) => {
        order.push(`upload:${folder}:${items[0]?.relPath ?? ''}`)
        onProgress?.(uploadProgress(5, 10))
        await uploadGate.promise
        onProgress?.(uploadProgress(10, 10))
        return { uploaded: 1, failed: 0, cancelled: false }
      },
    )
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    let current = jobOf(store, job.id)
    expect(current.status).toBe('uploading')
    expect(current.partCount).toBe(4)
    expect(current.partIndex).toBe(3)
    expect(current.partLoadedBytes).toBe(3)
    expect(current.partTotalBytes).toBeNull()
    expect(current.loadedBytes).toBe(12) // 4 parts × 3 bytes cumulative
    expect(current.uploadPercent).toBe(50)
    expect(current.uploadStarted).toBe(true)

    uploadGate.resolve()
    await flush()
    current = jobOf(store, job.id)
    expect(current.status).toBe('done')
    expect(current.uploadPercent).toBe(100)
    expect(current.loadedBytes).toBe(12)
    expect(current.savedPath).toBe('/Music/SoundCloud/Synthetic Artist - Track 1 [1].m4a')
  })

  it('clearFinished removes done/error/cancelled jobs but keeps active ones', async () => {
    const gate = deferred()
    mocks.prepareSoundCloud.mockImplementation((id: string) => {
      order.push(`prepare:${id}`)
      if (id === '3') return gate.promise.then(() => PREPARED)
      if (id === '2') {
        return Promise.reject(new Error('unexpected'))
      }
      return Promise.resolve(PREPARED)
    })
    const { store, SoundCloudError } = await loadStore()
    const done = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    expect(jobOf(store, done.id).status).toBe('done')

    mocks.prepareSoundCloud.mockImplementationOnce(() =>
      Promise.reject(new SoundCloudError('unavailable', 'no stream', { status: 422 })),
    )
    const failed = store.enqueueSoundCloudTrack(track('2'))
    await flush()
    expect(jobOf(store, failed.id).status).toBe('error')

    mocks.prepareSoundCloud.mockImplementation((id: string) => {
      order.push(`prepare:${id}`)
      return gate.promise.then(() => PREPARED)
    })
    const active = store.enqueueSoundCloudTrack(track('3'))
    const cancelled = store.enqueueSoundCloudTrack(track('4'))
    await flush()
    store.cancelSoundCloudJob(cancelled.id)
    expect(store.soundcloudJobs.jobs).toHaveLength(4)

    store.clearFinishedSoundCloudJobs()
    expect(store.soundcloudJobs.jobs.map((item) => item.id)).toEqual([active.id])
    expect(jobOf(store, active.id).status).toBe('resolving')

    gate.resolve()
    await flush()
    expect(jobOf(store, active.id).status).toBe('done')
    store.clearFinishedSoundCloudJobs()
    expect(store.soundcloudJobs.jobs).toHaveLength(0)
  })

  it('cancels waiting backoff timers on cancel and clearSoundCloudJobs without leaving timers', async () => {
    const { SoundCloudError } = await import('../../src/lib/soundcloud')
    mocks.prepareSoundCloud.mockRejectedValue(
      new SoundCloudError('upstream_unavailable', 'host busy', { status: 503, retryAfterSec: 10 }),
    )
    const { store } = await loadStore()
    const first = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    expect(jobOf(store, first.id).status).toBe('waiting')
    expect(vi.getTimerCount()).toBe(1)

    store.cancelSoundCloudJob(first.id)
    expect(jobOf(store, first.id).status).toBe('cancelled')
    expect(jobOf(store, first.id).retryInSec).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await flush()
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(1)

    const second = store.enqueueSoundCloudTrack(track('2'))
    await flush()
    expect(jobOf(store, second.id).status).toBe('waiting')
    expect(vi.getTimerCount()).toBe(1)
    store.clearSoundCloudJobs()
    expect(store.soundcloudJobs.jobs).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    await flush()
    expect(mocks.prepareSoundCloud).toHaveBeenCalledTimes(2)
  })

  it('keeps queue state in the module-level store across repeated imports', async () => {
    const gate = deferred()
    mocks.prepareSoundCloud.mockImplementation((id: string) => {
      order.push(`prepare:${id}`)
      return gate.promise.then(() => PREPARED)
    })
    const { store } = await loadStore()
    const job = store.enqueueSoundCloudTrack(track('1'))
    await flush()
    // Opening/leaving a section only re-imports the same module instance; the queue lives here.
    const again = await import('../../src/stores/soundcloud')
    expect(again.soundcloudJobs.jobs.map((item) => item.id)).toEqual([job.id])
    expect(again.activeSoundCloudCount.value).toBe(1)

    gate.resolve()
    await flush()
    expect(again.soundcloudJobs.jobs[0]?.status).toBe('done')
    expect(vi.getTimerCount()).toBe(0)
  })
})
