// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/stores/waveIndexing', async () => {
  const { reactive } = await import('vue')
  return {
    waveIndexingState: reactive({
      enabled: true,
      status: 'error',
      waitingFor: null,
      total: 10,
      complete: 0,
      failed: 10,
      remaining: 10,
      percent: 0,
      currentPath: '',
      currentTitle: '',
      lastError: '',
      lastErrorCode: '',
      lastErrorReason: '',
      lastErrorStatus: 0,
      lastErrorUrl: '',
      modelProgress: 0,
      downloadBytes: 0,
      sessionProcessed: 0,
      avgSecondsPerTrack: 0,
    }),
    pauseWaveIndexing: vi.fn(),
    rescanWaveIndexing: vi.fn(),
    restoreWaveIndexing: vi.fn(async () => {}),
    retryFailedWaveIndexing: vi.fn(async () => {}),
    setWaveIndexingEnabled: vi.fn(),
    startWaveIndexing: vi.fn(async () => {}),
  }
})

vi.mock('../../../src/stores/clap', async () => {
  const { computed, reactive, ref } = await import('vue')
  return {
    activeProfileLabel: computed(() => 'q8 · 3×10s'),
    clapState: reactive({
      status: 'idle',
      backend: null,
      dtype: 'q8',
      modelId: 'Xenova/clap-htsat-unfused',
      pacingMs: 800,
      windowsPerTrack: 3,
      concurrencyMode: 0,
      activeConcurrency: 1,
      concurrencyLocked: false,
      inFlightCount: 0,
      modelProgress: 0,
      modelStatusText: '',
      currentPath: '',
      currentTitle: '',
      lastError: '',
      sessionProcessed: 0,
      avgSecondsPerTrack: 0,
      autoIndexNew: false,
    }),
    clapStats: computed(() => ({
      total: 0,
      indexed: 0,
      totalStored: 0,
      failed: 0,
      remaining: 0,
      percent: 0,
      waveReady: false,
      minForWave: 10,
    })),
    clapSyncStatus: ref({
      phase: 'synced',
      pending: false,
      reason: null,
      persistence: 'local',
      conflicts: [],
      lossRiskOnClose: false,
      retryable: false,
      message: '',
      httpStatus: null,
    }),
    clearClapIndex: vi.fn(async () => {}),
    exportClapIndexJson: vi.fn(() => '{}'),
    importClapIndexJson: vi.fn(() => Promise.resolve(0)),
    isClapBusy: computed(() => false),
    pauseClapIndexing: vi.fn(),
    retryFailedClapTracks: vi.fn(async () => {}),
    selectClapProfile: vi.fn(async () => {}),
    setClapAutoIndexNew: vi.fn(),
    startClapIndexing: vi.fn(async () => {}),
    storedProfiles: ref([]),
    syncClapIndex: vi.fn(async () => {}),
  }
})

const MANIFEST_404_URL = 'https://player.local/models/wave-classifiers/v1/manifest.json'
const MANIFEST_500_URL = 'https://player.local/models/wave-classifiers/v1/manifest.json'

async function mountClapView(options: { dev: boolean }) {
  vi.resetModules()
  vi.stubEnv('DEV', options.dev)
  const i18n = await import('../../../src/i18n')
  i18n.chooseLocale('en')
  const wave = await import('../../../src/stores/waveIndexing')
  const ClapView = (await import('../../../src/views/ClapView.vue')).default
  const wrapper = mount(ClapView, {
    global: {
      stubs: {
        RouterLink: { template: '<a><slot /></a>' },
      },
    },
  })
  await flushPromises()
  return { wrapper, wave, i18n }
}

function setManifestError(
  wave: Awaited<ReturnType<typeof mountClapView>>['wave'],
  overrides: Partial<typeof wave.waveIndexingState>,
) {
  Object.assign(wave.waveIndexingState, {
    enabled: true,
    status: 'error',
    waitingFor: null,
    total: 10,
    complete: 0,
    failed: 10,
    remaining: 10,
    percent: 0,
    currentTitle: '',
    lastError: 'Wave error',
    lastErrorCode: 'package-missing',
    lastErrorReason: '',
    lastErrorStatus: 0,
    lastErrorUrl: '',
    ...overrides,
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('ClapView wave indexing error', () => {
  it('localizes the manifest 404 reason with the URL and shows recovery + DEV command', async () => {
    const { wrapper, wave, i18n } = await mountClapView({ dev: true })
    setManifestError(wave, {
      lastErrorReason: 'manifest-not-found',
      lastErrorStatus: 404,
      lastErrorUrl: MANIFEST_404_URL,
    })
    await flushPromises()

    const error = wrapper.get('[data-testid="wave-indexing-error"]')
    expect(error.text()).toContain(`The Wave model package manifest was not found (HTTP 404): ${MANIFEST_404_URL}`)
    const devicePath = wrapper.get('[data-testid="wave-indexing-recovery-device"]')
    expect(devicePath.text()).toContain('Updates → Wave models → Install / restore models')
    expect(devicePath.text()).toContain('current version')
    const zipFallback = wrapper.get('[data-testid="wave-indexing-recovery-zip"]')
    expect(zipFallback.text()).toContain('release ZIP')
    expect(zipFallback.text()).toContain(
      'extract fiio-disc-host/models/wave-classifiers/v1 (with licenses) into apps/fiio-disc-host/models/wave-classifiers/v1',
    )
    expect(error.text()).toContain('Restore the package from the release ZIP')
    expect(error.text()).toContain('apps/fiio-disc-host/models/wave-classifiers/v1')
    expect(error.text()).toContain('For local development, from the webapp folder:')
    expect(error.text()).toContain(
      'npm run prepare:wave-models -- --out work/wave-models/wave-classifiers/v1 --profile lite',
    )

    i18n.chooseLocale('ru')
    await vi.waitFor(async () => {
      await flushPromises()
      const russian = wrapper.get('[data-testid="wave-indexing-error"]')
      expect(russian.text()).toContain(`Манифест пакета Wave-моделей не найден (HTTP 404): ${MANIFEST_404_URL}`)
      expect(wrapper.get('[data-testid="wave-indexing-recovery-device"]').text()).toContain(
        'Обновления» → «Модели Wave» → «Установить / восстановить модели»',
      )
      expect(wrapper.get('[data-testid="wave-indexing-recovery-zip"]').text()).toContain(
        'извлеките fiio-disc-host/models/wave-classifiers/v1 (вместе с лицензиями) в apps/fiio-disc-host/models/wave-classifiers/v1',
      )
    })
    wrapper.unmount()
  })

  it('localizes the manifest HTTP 500 reason with the status and URL', async () => {
    const { wrapper, wave } = await mountClapView({ dev: true })
    setManifestError(wave, {
      lastErrorReason: 'manifest-http-error',
      lastErrorStatus: 500,
      lastErrorUrl: MANIFEST_500_URL,
    })
    await flushPromises()

    const error = wrapper.get('[data-testid="wave-indexing-error"]')
    expect(error.text()).toContain(
      `The Wave model package manifest could not be loaded (HTTP 500): ${MANIFEST_500_URL}`,
    )
    expect(error.text()).toContain('Restore the package from the release ZIP')
    wrapper.unmount()
  })

  it('hides the DEV command outside DEV but keeps the ZIP recovery hint', async () => {
    const { wrapper, wave } = await mountClapView({ dev: false })
    setManifestError(wave, {
      lastErrorReason: 'manifest-not-found',
      lastErrorStatus: 404,
      lastErrorUrl: MANIFEST_404_URL,
    })
    await flushPromises()

    const error = wrapper.get('[data-testid="wave-indexing-error"]')
    expect(error.text()).toContain(`The Wave model package manifest was not found (HTTP 404): ${MANIFEST_404_URL}`)
    expect(error.text()).toContain('Updates → Wave models → Install / restore models')
    expect(error.text()).toContain('Restore the package from the release ZIP')
    expect(error.text()).not.toContain('For local development, from the webapp folder:')
    expect(error.text()).not.toContain('npm run prepare:wave-models')
    wrapper.unmount()
  })

  it('retries the package check on click and hides the error after a successful retry', async () => {
    const { wrapper, wave } = await mountClapView({ dev: true })
    setManifestError(wave, {
      lastErrorReason: 'manifest-not-found',
      lastErrorStatus: 404,
      lastErrorUrl: MANIFEST_404_URL,
    })
    const retry = vi.mocked(wave.retryFailedWaveIndexing)
    retry.mockImplementation(() => {
      Object.assign(wave.waveIndexingState, {
        status: 'done',
        lastError: '',
        lastErrorCode: '',
        lastErrorReason: '',
        lastErrorStatus: 0,
        lastErrorUrl: '',
      })
      return Promise.resolve()
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="wave-indexing-error"]').exists()).toBe(true)

    await wrapper.get('[data-testid="wave-indexing-retry-package"]').trigger('click')
    await flushPromises()

    expect(retry).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="wave-indexing-error"]').exists()).toBe(false)
    wrapper.unmount()
  })
})
