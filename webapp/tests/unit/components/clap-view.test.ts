// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ClapView from '../../../src/views/ClapView.vue'
import * as clapStore from '../../../src/stores/clap'

const actions = vi.hoisted(() => ({
  hydrateClapIndex: vi.fn(() => Promise.resolve()),
  startClapIndexing: vi.fn(() => Promise.resolve()),
  pauseClapIndexing: vi.fn(),
  retryFailedClapTracks: vi.fn(() => Promise.resolve()),
  clearClapIndex: vi.fn(() => Promise.resolve()),
  exportClapIndexJson: vi.fn(() => '{}'),
  importClapIndexJson: vi.fn(() => Promise.resolve(0)),
  selectClapProfile: vi.fn(() => Promise.resolve()),
  setClapAutoIndexNew: vi.fn(),
  syncClapIndex: vi.fn(() => Promise.resolve()),
  t: vi.fn((key: string) => key),
  isUsbConnected: vi.fn(() => false),
  toast: vi.fn(),
}))

const view = vi.hoisted(() => ({
  state: {
    status: 'done',
    avgSecondsPerTrack: 0,
    concurrencyMode: 0,
    activeConcurrency: 1,
    concurrencyLocked: false,
    inFlightCount: 0,
    autoIndexNew: false,
    dtype: 'q8',
    windowsPerTrack: 3,
    concurrencyModeValue: 0,
    pacingMs: 0,
    backend: '',
    lastError: '',
    currentTitle: '',
    modelStatusText: '',
    modelProgress: 0,
    sessionProcessed: 0,
  },
  stats: {
    total: 3,
    indexed: 2,
    totalStored: 2,
    failed: 1,
    remaining: 0,
    percent: 67,
    waveReady: false,
    minForWave: 10,
  },
}))

vi.mock('../../../src/stores/clap', async () => {
  const { computed, reactive, ref } = await import('vue')
  const clapState = reactive(view.state)
  const clapStats = ref(view.stats)
  return {
    activeProfileLabel: ref('q8 · 3×10s'),
    clapState,
    clapStats,
    clapSyncStatus: ref({
      phase: 'local-only',
      reason: null,
      message: null,
      retryable: false,
      httpStatus: null,
      pending: false,
      persistence: 'idb',
      lossRiskOnClose: false,
      storageMessage: null,
      etag: null,
      conflicts: [],
    }),
    clearClapIndex: actions.clearClapIndex,
    exportClapIndexJson: actions.exportClapIndexJson,
    hydrateClapIndex: actions.hydrateClapIndex,
    importClapIndexJson: actions.importClapIndexJson,
    isClapBusy: computed(() => clapState.status === 'loading-model' || clapState.status === 'indexing'),
    pauseClapIndexing: actions.pauseClapIndexing,
    retryFailedClapTracks: actions.retryFailedClapTracks,
    selectClapProfile: actions.selectClapProfile,
    setClapAutoIndexNew: actions.setClapAutoIndexNew,
    startClapIndexing: actions.startClapIndexing,
    storedProfiles: ref([]),
    syncClapIndex: actions.syncClapIndex,
  }
})
vi.mock('../../../src/stores/waveIndexing', () => ({
  pauseWaveIndexing: vi.fn(),
  rescanWaveIndexing: vi.fn(),
  restoreWaveIndexing: vi.fn(() => Promise.resolve()),
  retryFailedWaveIndexing: vi.fn(),
  setWaveIndexingEnabled: vi.fn(),
  startWaveIndexing: vi.fn(),
  waveIndexingState: {
    status: 'idle',
    waitingFor: null,
    enabled: false,
    complete: 0,
    failed: 0,
    total: 0,
    remaining: 0,
    percent: 0,
    downloadBytes: 0,
    currentTitle: '',
    lastError: '',
  },
}))
vi.mock('../../../src/i18n', () => ({ t: actions.t }))
vi.mock('../../../src/stores/ui', () => ({ toast: actions.toast }))
vi.mock('../../../src/stores/usb', () => ({ isUsbConnected: actions.isUsbConnected }))

type Stats = typeof view.stats
const store = clapStore as unknown as {
  clapState: typeof view.state
  clapStats: { value: Stats }
}

function resetClapState(): void {
  Object.assign(store.clapState, {
    status: 'done',
    avgSecondsPerTrack: 0,
    concurrencyMode: 0,
    activeConcurrency: 1,
    concurrencyLocked: false,
    inFlightCount: 0,
    autoIndexNew: false,
    dtype: 'q8',
    windowsPerTrack: 3,
    pacingMs: 0,
    backend: '',
    lastError: '',
    currentTitle: '',
    modelStatusText: '',
    modelProgress: 0,
    sessionProcessed: 0,
  })
  store.clapStats.value = {
    total: 3,
    indexed: 2,
    totalStored: 2,
    failed: 1,
    remaining: 0,
    percent: 67,
    waveReady: false,
    minForWave: 10,
  }
}

function setStats(patch: Partial<Stats>): void {
  store.clapStats.value = { ...store.clapStats.value, ...patch }
}

function mountView(): VueWrapper {
  return mount(ClapView, {
    global: {
      stubs: { RouterLink: { template: '<a><slot /></a>' } },
    },
  })
}

function primaryButton(wrapper: VueWrapper) {
  const button = wrapper
    .findAll('button')
    .find((item) => item.find('svg path').exists() && !item.text().startsWith('Retry failed ('))
  if (!button) throw new Error('Missing primary run button')
  return button
}

function retryButton(wrapper: VueWrapper) {
  return wrapper.findAll('button').find((item) => item.text().startsWith('Retry failed ('))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetClapState()
})

describe('ClapView', () => {
  it('shows failed-only state on an enabled main button and continues without refresh', async () => {
    const wrapper = mountView()
    await flushPromises()
    expect(actions.syncClapIndex).toHaveBeenCalledTimes(1)

    const primary = primaryButton(wrapper)
    expect(primary.text()).toBe('Retry failed')
    expect(primary.attributes('disabled')).toBeUndefined()

    await primary.trigger('click')
    await flushPromises()
    expect(actions.startClapIndexing).toHaveBeenCalledTimes(1)
    expect(actions.startClapIndexing).toHaveBeenCalledWith('continue')
    expect(actions.startClapIndexing.mock.calls.flat()).not.toContain('refresh')
    expect(actions.pauseClapIndexing).not.toHaveBeenCalled()
  })

  it('runs the retry action from the failed button and toasts', async () => {
    const wrapper = mountView()
    await flushPromises()

    const retry = retryButton(wrapper)
    expect(retry?.text()).toBe('Retry failed (1)')
    expect(retry?.attributes('disabled')).toBeUndefined()

    await retry?.trigger('click')
    await flushPromises()
    expect(actions.retryFailedClapTracks).toHaveBeenCalledTimes(1)
    expect(actions.startClapIndexing).not.toHaveBeenCalled()
    expect(actions.toast).toHaveBeenCalledWith('clap_retry_reset')
  })

  it('shows Start indexing and Resume labels when failed tracks are not the only work', async () => {
    setStats({ total: 3, indexed: 0, failed: 0, remaining: 3 })
    const start = mountView()
    await flushPromises()
    expect(primaryButton(start).text()).toBe('Start indexing')
    expect(retryButton(start)).toBeUndefined()

    setStats({ total: 3, indexed: 1, failed: 0, remaining: 2 })
    const resume = mountView()
    await flushPromises()
    expect(primaryButton(resume).text()).toBe('Resume')
    expect(retryButton(resume)).toBeUndefined()
  })

  it('pauses while busy and disables retrying failed tracks', async () => {
    store.clapState.status = 'indexing'
    const wrapper = mountView()
    await flushPromises()

    const primary = primaryButton(wrapper)
    expect(primary.text()).toBe('Pause')
    const retry = retryButton(wrapper)
    expect(retry?.attributes('disabled')).toBeDefined()

    await primary.trigger('click')
    await flushPromises()
    expect(actions.pauseClapIndexing).toHaveBeenCalledTimes(1)
    expect(actions.startClapIndexing).not.toHaveBeenCalled()
  })

  it('hides the retry button when there are no failed tracks', async () => {
    setStats({ total: 2, indexed: 2, totalStored: 2, failed: 0, remaining: 0 })
    const wrapper = mountView()
    await flushPromises()
    expect(retryButton(wrapper)).toBeUndefined()
    expect(primaryButton(wrapper).text()).toBe('Start indexing')
  })
})
