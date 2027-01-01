// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from '../../src/i18n'
import { en } from '../../src/i18n/en'
import { ru } from '../../src/i18n/ru'
import { SoundCloudError, type Page, type Track } from '../../src/lib/soundcloud'
import type { SoundCloudDownloadJob } from '../../src/stores/soundcloud'
import SoundCloudView from '../../src/views/SoundCloudView.vue'

const mocks = vi.hoisted(() => ({
  searchSoundCloud: vi.fn(),
  resolveSoundCloudTrack: vi.fn(),
  fetchCover: vi.fn(),
  enqueueSoundCloudTrack: vi.fn(),
  cancelSoundCloudJob: vi.fn(),
  retryFailedSoundCloudJobs: vi.fn(),
  retrySoundCloudJob: vi.fn(),
  removeSoundCloudJob: vi.fn(),
  clearFinishedSoundCloudJobs: vi.fn(),
  setJobs: null as ((jobs: SoundCloudDownloadJob[]) => void) | null,
}))

vi.mock('../../src/lib/soundcloud', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/soundcloud')>()
  return {
    ...actual,
    searchSoundCloud: mocks.searchSoundCloud,
    resolveSoundCloudTrack: mocks.resolveSoundCloudTrack,
    fetchCover: mocks.fetchCover,
  }
})

vi.mock('../../src/stores/soundcloud', async () => {
  const { computed, reactive, readonly } = await import('vue')
  const activeStatuses = ['queued', 'resolving', 'downloading', 'packing', 'uploading', 'waiting']
  const state = reactive({
    jobs: [] as SoundCloudDownloadJob[],
    running: false,
  })
  mocks.setJobs = (jobs) => {
    state.jobs.splice(0, state.jobs.length, ...jobs)
  }
  return {
    soundcloudJobs: readonly(state),
    activeSoundCloudCount: computed(() => state.jobs.filter((job) => activeStatuses.includes(job.status)).length),
    failedSoundCloudCount: computed(() => state.jobs.filter((job) => job.status === 'error').length),
    enqueueSoundCloudTrack: mocks.enqueueSoundCloudTrack,
    cancelSoundCloudJob: mocks.cancelSoundCloudJob,
    retryFailedSoundCloudJobs: mocks.retryFailedSoundCloudJobs,
    retrySoundCloudJob: mocks.retrySoundCloudJob,
    removeSoundCloudJob: mocks.removeSoundCloudJob,
    clearFinishedSoundCloudJobs: mocks.clearFinishedSoundCloudJobs,
  }
})

function track(overrides: Partial<Track> = {}): Track {
  return {
    id: '1000001',
    title: 'Daylight Test Tone',
    artist: 'Synthetic Artist',
    permalink: 'https://soundcloud.com/synthetic-artist/daylight-test-tone',
    durationMs: 25000,
    hasCover: false,
    unavailableReason: null,
    ...overrides,
  }
}

function page(items: Track[], nextOffset: number | null = null): Page {
  return { items, nextOffset }
}

function makeJob(overrides: Partial<SoundCloudDownloadJob> = {}): SoundCloudDownloadJob {
  return {
    id: 'sc-1',
    input: track(),
    trackId: '1000001',
    sourceUrl: '',
    title: 'Daylight Test Tone',
    artist: 'Synthetic Artist',
    permalink: 'https://soundcloud.com/synthetic-artist/daylight-test-tone',
    durationMs: 25000,
    hasCover: false,
    status: 'queued',
    attempt: 0,
    maxAttempts: 3,
    retryInSec: 0,
    partIndex: 0,
    partCount: 0,
    partLoadedBytes: 0,
    partTotalBytes: null,
    loadedBytes: 0,
    uploadPercent: 0,
    folder: '',
    fileName: '',
    savedPath: '',
    error: '',
    errorCode: '',
    uploadStarted: false,
    writeUncertain: false,
    sessionRestarts: 0,
    addedAt: 1,
    finishedAt: 0,
    ...overrides,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mounted: ReturnType<typeof mount>[] = []

async function mountView(path = '/soundcloud') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/soundcloud', name: 'soundcloud', component: { template: '<div />' } }],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(SoundCloudView, { global: { plugins: [router] } })
  mounted.push(wrapper)
  await flushPromises()
  return { wrapper, router }
}

async function submitSearch(wrapper: ReturnType<typeof mount>, text: string): Promise<void> {
  await wrapper.get('input[type="search"]').setValue(text)
  await wrapper.get('[data-testid="sc-search-form"]').trigger('submit')
  await flushPromises()
}

function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((button) => button.text().includes(text))
}

beforeEach(() => {
  vi.clearAllMocks()
  chooseLocale('en')
  mocks.setJobs?.([])
  mocks.searchSoundCloud.mockResolvedValue(page([]))
  mocks.resolveSoundCloudTrack.mockResolvedValue(track())
  mocks.fetchCover.mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png' })
})

afterEach(() => {
  for (const wrapper of mounted.splice(0)) {
    try {
      wrapper.unmount()
    } catch {
      // already unmounted by the test
    }
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  chooseLocale('en')
})

describe('SoundCloudView search', () => {
  it('searches on submit, shows the track details and enqueues a download', async () => {
    const first = track()
    const second = track({
      id: '1000002',
      title: 'Night Drive',
      artist: 'Other Artist',
      permalink: 'https://soundcloud.com/other-artist/night-drive',
      durationMs: 125000,
    })
    mocks.searchSoundCloud.mockResolvedValueOnce(page([first, second]))
    const { wrapper } = await mountView()
    expect(wrapper.text()).toContain('Find music on SoundCloud')

    await submitSearch(wrapper, 'daylight')
    expect(mocks.searchSoundCloud).toHaveBeenCalledTimes(1)
    const [query, offset, options] = mocks.searchSoundCloud.mock.calls[0] as [string, number, { signal: AbortSignal }]
    expect(query).toBe('daylight')
    expect(offset).toBe(0)
    expect(options.signal).toBeInstanceOf(AbortSignal)

    const rows = wrapper.findAll('[data-track-id]')
    expect(rows).toHaveLength(2)
    const row = wrapper.get('[data-track-id="1000001"]')
    expect(row.text()).toContain('Daylight Test Tone')
    expect(row.text()).toContain('Synthetic Artist')
    expect(row.text()).toContain('0:25')
    expect(wrapper.get('[data-track-id="1000002"]').text()).toContain('2:05')

    await row.get('button[aria-label="Download to player · Daylight Test Tone"]').trigger('click')
    expect(mocks.enqueueSoundCloudTrack).toHaveBeenCalledWith(first)
  })

  it('resolves a pasted SoundCloud link instead of searching text', async () => {
    const resolved = track({ title: 'Resolved Track' })
    mocks.resolveSoundCloudTrack.mockResolvedValueOnce(resolved)
    const { wrapper } = await mountView()

    await submitSearch(wrapper, 'https://soundcloud.com/synthetic-artist/daylight-test-tone')
    expect(mocks.searchSoundCloud).not.toHaveBeenCalled()
    const [url, options] = mocks.resolveSoundCloudTrack.mock.calls[0] as [string, { signal: AbortSignal }]
    expect(url).toBe('https://soundcloud.com/synthetic-artist/daylight-test-tone')
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(wrapper.get('[data-track-id="1000001"]').text()).toContain('Resolved Track')
  })

  it('ignores a stale response that arrives after a newer search', async () => {
    const first = deferred<Page>()
    const second = deferred<Page>()
    mocks.searchSoundCloud.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
    const { wrapper } = await mountView()

    await submitSearch(wrapper, 'first')
    await submitSearch(wrapper, 'second')
    const firstCall = mocks.searchSoundCloud.mock.calls[0] as [string, number, { signal: AbortSignal }]
    expect(firstCall[2].signal.aborted).toBe(true)

    const newer = track({ id: '1000002', title: 'New Result' })
    second.resolve(page([newer]))
    await flushPromises()
    expect(wrapper.get('[data-track-id="1000002"]').text()).toContain('New Result')

    first.resolve(page([track({ id: '1000001', title: 'Old Result' })]))
    await flushPromises()
    expect(wrapper.findAll('[data-track-id]')).toHaveLength(1)
    expect(wrapper.text()).toContain('New Result')
    expect(wrapper.text()).not.toContain('Old Result')
  })

  it('shows an empty result message for the submitted query', async () => {
    mocks.searchSoundCloud.mockResolvedValueOnce(page([]))
    const { wrapper } = await mountView()

    await submitSearch(wrapper, 'zzz')
    expect(wrapper.text()).toContain('Nothing found for “zzz”')
    expect(wrapper.findAll('[data-track-id]')).toHaveLength(0)
  })

  it('loads the next page and deduplicates tracks by id', async () => {
    const one = track({ id: '1000001', title: 'One' })
    const two = track({ id: '1000002', title: 'Two' })
    const three = track({ id: '1000003', title: 'Three' })
    mocks.searchSoundCloud.mockResolvedValueOnce(page([one, two], 2)).mockResolvedValueOnce(page([two, three], null))
    const { wrapper } = await mountView()

    await submitSearch(wrapper, 'tracks')
    expect(wrapper.findAll('[data-track-id]')).toHaveLength(2)
    await wrapper.get('[data-testid="sc-load-more"]').trigger('click')
    await flushPromises()

    expect(mocks.searchSoundCloud).toHaveBeenCalledTimes(2)
    const [query, offset] = mocks.searchSoundCloud.mock.calls[1] as [string, number]
    expect(query).toBe('tracks')
    expect(offset).toBe(2)
    expect(wrapper.findAll('[data-track-id]').map((row) => row.attributes('data-track-id'))).toEqual([
      '1000001',
      '1000002',
      '1000003',
    ])
    expect(wrapper.find('[data-testid="sc-load-more"]').exists()).toBe(false)
  })

  it('disables unavailable tracks and explains why', async () => {
    const items = [
      track({ id: '1000011', title: 'Preview', unavailableReason: 'preview_only' }),
      track({ id: '1000012', title: 'Protected', unavailableReason: 'drm' }),
      track({ id: '1000013', title: 'Blocked', unavailableReason: 'blocked' }),
      track({ id: '1000014', title: 'Silent', unavailableReason: 'no_audio' }),
      track({ id: '1000015', title: 'Future', unavailableReason: 'something_new' }),
      track({ id: '1000016', title: 'Playable' }),
    ]
    mocks.searchSoundCloud.mockResolvedValueOnce(page(items))
    const { wrapper } = await mountView()
    await submitSearch(wrapper, 'mix')

    const expected: Array<[string, string]> = [
      ['1000011', 'Preview only · full track is not downloadable'],
      ['1000012', 'DRM-protected · cannot be downloaded'],
      ['1000013', 'Blocked or not streamable'],
      ['1000014', 'No downloadable audio'],
      ['1000015', 'Unavailable for download'],
    ]
    for (const [id, message] of expected) {
      const row = wrapper.get(`[data-track-id="${id}"]`)
      expect(row.text()).toContain(message)
      const button = row.get('button[aria-label^="Download to player"]')
      expect((button.element as HTMLButtonElement).disabled).toBe(true)
      await button.trigger('click')
    }
    expect(mocks.enqueueSoundCloudTrack).not.toHaveBeenCalled()

    const playable = wrapper.get('[data-track-id="1000016"]')
    const download = playable.get('button[aria-label="Download to player · Playable"]')
    expect((download.element as HTMLButtonElement).disabled).toBe(false)
    await download.trigger('click')
    expect(mocks.enqueueSoundCloudTrack).toHaveBeenCalledWith(items[5])
  })
})

describe('SoundCloudView errors', () => {
  it('explains an unsupported Host and retries the search', async () => {
    mocks.searchSoundCloud.mockRejectedValueOnce(
      new SoundCloudError('host_unsupported', 'GET /api/soundcloud/search failed: host_unsupported (HTTP 404)', {
        status: 404,
      }),
    )
    const { wrapper } = await mountView()
    await submitSearch(wrapper, 'retry me')

    const error = wrapper.get('[data-testid="sc-error"]')
    expect(error.text()).toContain('Could not load SoundCloud results')
    expect(error.text()).toContain(
      'This Host does not support SoundCloud yet. Update the Host to search and download from SoundCloud.',
    )
    expect(wrapper.findAll('[data-track-id]')).toHaveLength(0)

    mocks.searchSoundCloud.mockResolvedValueOnce(page([track({ title: 'After Retry' })]))
    await error.get('button').trigger('click')
    await flushPromises()
    expect(mocks.searchSoundCloud).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[data-track-id="1000001"]').text()).toContain('After Retry')
  })

  it('shows a network error', async () => {
    mocks.searchSoundCloud.mockRejectedValueOnce(
      new SoundCloudError('network_error', 'GET /api/soundcloud/search failed: network error'),
    )
    const { wrapper } = await mountView()
    await submitSearch(wrapper, 'offline')
    expect(wrapper.get('[data-testid="sc-error"]').text()).toContain(
      'Could not reach the Host. Check the connection and try again.',
    )
  })

  it('shows the rate limit wait from retryAfterSec', async () => {
    mocks.searchSoundCloud.mockRejectedValueOnce(
      new SoundCloudError('rate_limited', 'GET /api/soundcloud/search failed: rate_limited (HTTP 429)', {
        status: 429,
        retryAfterSec: 7,
      }),
    )
    const { wrapper } = await mountView()
    await submitSearch(wrapper, 'busy')
    expect(wrapper.get('[data-testid="sc-error"]').text()).toContain(
      'SoundCloud is rate limiting requests. Try again in 7s.',
    )
  })

  it('lets the user cancel a search and retry it', async () => {
    const pending = deferred<Page>()
    mocks.searchSoundCloud.mockImplementationOnce(() => pending.promise)
    const { wrapper } = await mountView()

    await submitSearch(wrapper, 'slow')
    const call = mocks.searchSoundCloud.mock.calls[0] as [string, number, { signal: AbortSignal }]
    expect(wrapper.find('[data-testid="sc-cancel-search"]').exists()).toBe(true)
    await wrapper.get('[data-testid="sc-cancel-search"]').trigger('click')
    expect(call[2].signal.aborted).toBe(true)
    await nextTick()
    expect(wrapper.text()).toContain('Search cancelled')
    expect(wrapper.text()).toContain('Retry search')

    mocks.searchSoundCloud.mockResolvedValueOnce(page([track({ title: 'Retried' })]))
    const retry = buttonByText(wrapper, 'Retry search')
    expect(retry).toBeDefined()
    await retry?.trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-track-id="1000001"]').text()).toContain('Retried')

    // The cancelled request finishing later must not replace the retried result.
    pending.resolve(page([track({ title: 'Stale Cancelled' })]))
    await flushPromises()
    expect(wrapper.text()).not.toContain('Stale Cancelled')
  })
})

describe('SoundCloudView route query', () => {
  it('searches query.q on open and when it changes, and clears it on a manual search', async () => {
    const first = track({ title: 'From Query' })
    const second = track({ id: '1000002', title: 'From Watch' })
    const third = track({ id: '1000003', title: 'Manual' })
    mocks.searchSoundCloud
      .mockResolvedValueOnce(page([first]))
      .mockResolvedValueOnce(page([second]))
      .mockResolvedValueOnce(page([third]))
    const { wrapper, router } = await mountView('/soundcloud?q=daylight')

    const input = wrapper.get('input[type="search"]')
    expect((input.element as HTMLInputElement).value).toBe('daylight')
    expect(mocks.searchSoundCloud).toHaveBeenNthCalledWith(1, 'daylight', 0, expect.anything())
    expect(wrapper.get('[data-track-id="1000001"]').text()).toContain('From Query')

    await router.push('/soundcloud?q=night')
    await nextTick()
    await flushPromises()
    expect((input.element as HTMLInputElement).value).toBe('night')
    expect(mocks.searchSoundCloud).toHaveBeenNthCalledWith(2, 'night', 0, expect.anything())
    expect(wrapper.get('[data-track-id="1000002"]').text()).toContain('From Watch')

    await submitSearch(wrapper, 'manual')
    expect(router.currentRoute.value.query.q).toBeUndefined()
    expect(mocks.searchSoundCloud).toHaveBeenNthCalledWith(3, 'manual', 0, expect.anything())
    expect(wrapper.get('[data-track-id="1000003"]').text()).toContain('Manual')
  })
})

describe('SoundCloudView covers', () => {
  it('loads covers lazily through fetchCover and revokes the object URL on unmount', async () => {
    const withCover = track({ hasCover: true })
    const withoutCover = track({ id: '1000002', title: 'No Cover', hasCover: false })
    mocks.searchSoundCloud.mockResolvedValueOnce(page([withCover, withoutCover]))
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover-1')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const observers: Array<() => void> = []
    class TestIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element): void {
        observers.push(() => {
          this.callback(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          )
        })
      }
      disconnect(): void {}
      unobserve(): void {}
    }
    vi.stubGlobal('IntersectionObserver', TestIntersectionObserver)
    const { wrapper } = await mountView()

    await submitSearch(wrapper, 'daylight')
    // Only the row with hasCover observes; nothing is fetched before it is visible.
    expect(observers).toHaveLength(1)
    expect(mocks.fetchCover).not.toHaveBeenCalled()
    observers[0]?.()
    await flushPromises()

    expect(mocks.fetchCover).toHaveBeenCalledTimes(1)
    const [id, options] = mocks.fetchCover.mock.calls[0] as [string, { signal: AbortSignal }]
    expect(id).toBe('1000001')
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(create).toHaveBeenCalled()
    expect(wrapper.get('[data-track-id="1000001"] img').attributes('src')).toBe('blob:cover-1')
    expect(wrapper.find('[data-track-id="1000002"] img').exists()).toBe(false)

    wrapper.unmount()
    expect(revoke).toHaveBeenCalledWith('blob:cover-1')
  })
})

describe('SoundCloudView queue', () => {
  it('shows progress and lets the user cancel, retry, remove and clear jobs', async () => {
    const jobs = [
      makeJob({
        id: 'job-download',
        title: 'Downloading Track',
        status: 'downloading',
        partIndex: 1,
        partCount: 4,
        partLoadedBytes: 5,
        partTotalBytes: 10,
        loadedBytes: 1_500_000,
      }),
      makeJob({ id: 'job-upload', title: 'Uploading Track', status: 'uploading', uploadPercent: 40 }),
      makeJob({
        id: 'job-wait',
        title: 'Waiting Track',
        status: 'waiting',
        attempt: 1,
        maxAttempts: 3,
        retryInSec: 5,
        error: 'timeout',
      }),
      makeJob({
        id: 'job-done',
        title: 'Done Track',
        status: 'done',
        savedPath: '/Music/SoundCloud/A - B [1].m4a',
      }),
      makeJob({
        id: 'job-error',
        title: 'Error Track',
        status: 'error',
        error: 'Upload failed',
        errorCode: 'upload_failed',
      }),
      makeJob({
        id: 'job-uncertain',
        title: 'Uncertain Track',
        status: 'error',
        error: 'Partial',
        errorCode: 'upload_failed',
        writeUncertain: true,
      }),
      makeJob({ id: 'job-cancelled', title: 'Cancelled Track', status: 'cancelled' }),
    ]
    mocks.setJobs?.(jobs)
    const { wrapper } = await mountView()

    expect(wrapper.get('[data-testid="sc-queue"] summary').text()).toContain('3 / 7')
    expect(wrapper.get('[data-testid="sc-queue"] summary').text()).toContain('Download failed · 2')

    const job = (id: string) => wrapper.get(`[data-job-id="${id}"]`)
    expect(job('job-download').text()).toContain('Downloading')
    expect(job('job-download').text()).toContain('part 2 / 4')
    expect((job('job-download').get('progress').element as HTMLProgressElement).value).toBeCloseTo(37.5)
    expect(job('job-upload').text()).toContain('Saving to player · 40%')
    expect((job('job-upload').get('progress').element as HTMLProgressElement).value).toBe(40)
    expect(job('job-wait').text()).toContain('Retry in 5s · Attempt 2/3')
    expect(job('job-wait').text()).toContain('timeout')
    expect(job('job-done').text()).toContain('Saved · /Music/SoundCloud/A - B [1].m4a')
    expect(job('job-cancelled').text()).toContain('Cancelled')
    expect(job('job-error').text()).toContain('Upload failed')
    expect(job('job-uncertain').text()).toContain('Partial')

    await job('job-download').get('button[aria-label="Cancel · Downloading Track"]').trigger('click')
    expect(mocks.cancelSoundCloudJob).toHaveBeenCalledWith('job-download')

    await job('job-error').get('button[aria-label="Retry download · Error Track"]').trigger('click')
    expect(mocks.retrySoundCloudJob).toHaveBeenCalledWith('job-error')

    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    vi.stubGlobal('confirm', confirm)
    const uncertainRetry = job('job-uncertain').get('button[aria-label="Retry download · Uncertain Track"]')
    await uncertainRetry.trigger('click')
    expect(confirm).toHaveBeenCalledWith(
      'The upload may have partly written the file to the player. Retry and overwrite the same file?',
    )
    expect(mocks.retrySoundCloudJob).not.toHaveBeenCalledWith('job-uncertain', expect.anything())
    await uncertainRetry.trigger('click')
    expect(mocks.retrySoundCloudJob).toHaveBeenCalledWith('job-uncertain', { confirmOverwrite: true })

    await job('job-done').get('button[aria-label="Remove from queue · Done Track"]').trigger('click')
    expect(mocks.removeSoundCloudJob).toHaveBeenCalledWith('job-done')

    const retryFailed = buttonByText(wrapper, 'Retry failed')
    await retryFailed?.trigger('click')
    expect(mocks.retryFailedSoundCloudJobs).toHaveBeenCalledTimes(1)
    const clearFinished = buttonByText(wrapper, 'Clear finished')
    await clearFinished?.trigger('click')
    expect(mocks.clearFinishedSoundCloudJobs).toHaveBeenCalledTimes(1)
  })

  it('shows the current job on the matching track row', async () => {
    mocks.searchSoundCloud.mockResolvedValueOnce(page([track()]))
    mocks.setJobs?.([
      makeJob({
        id: 'job-row',
        trackId: '1000001',
        title: 'Daylight Test Tone',
        status: 'downloading',
        partIndex: 0,
        partCount: 2,
        partLoadedBytes: 10,
        partTotalBytes: 20,
        loadedBytes: 10,
      }),
    ])
    const { wrapper } = await mountView()
    await submitSearch(wrapper, 'daylight')

    const row = wrapper.get('[data-track-id="1000001"]')
    expect(row.text()).toContain('Downloading')
    expect(row.text()).toContain('part 1 / 2')
    expect(row.find('button[aria-label^="Download to player"]').exists()).toBe(false)
    await row.get('button[aria-label="Cancel · Daylight Test Tone"]').trigger('click')
    expect(mocks.cancelSoundCloudJob).toHaveBeenCalledWith('job-row')

    mocks.setJobs?.([
      makeJob({
        id: 'job-row-error',
        trackId: '1000001',
        title: 'Daylight Test Tone',
        status: 'error',
        error: 'Upload failed',
        errorCode: 'upload_failed',
      }),
    ])
    await nextTick()
    const failedRow = wrapper.get('[data-track-id="1000001"]')
    expect(failedRow.text()).toContain('Upload failed')
    await failedRow.get('button[aria-label="Retry download · Daylight Test Tone"]').trigger('click')
    expect(mocks.retrySoundCloudJob).toHaveBeenCalledWith('job-row-error')
  })
})

describe('SoundCloudView locales', () => {
  it('has every English key in Russian and both locales carry the new keys', () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(key in ru, key).toBe(true)
    }
    const keys = [
      'soundcloud',
      'sc_start',
      'sc_search_hint',
      'sc_error_host_unsupported',
      'sc_error_rate_limited',
      'sc_unavailable_preview_only',
      'sc_unavailable_drm',
      'sc_load_more',
      'sc_retry_search',
      'sc_queued',
      'sc_retry_overwrite_confirm',
    ] as const
    for (const key of keys) {
      expect(en[key]).toBeTruthy()
      expect(ru[key]).toBeTruthy()
    }
  })

  it('switches the screen language between English and Russian', async () => {
    chooseLocale('en')
    const { wrapper } = await mountView()
    expect(wrapper.text()).toContain(en.sc_start)
    expect(wrapper.get('input[type="search"]').attributes('placeholder')).toBe(en.sc_search_hint)

    chooseLocale('ru')
    await vi.waitFor(() => {
      expect(wrapper.text()).toContain(ru.sc_start)
    })
    expect(wrapper.get('input[type="search"]').attributes('placeholder')).toBe(ru.sc_search_hint)
  })
})
