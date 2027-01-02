// @vitest-environment happy-dom
/**
 * Host media settings YouTube mirror guidance: an empty list disables YouTube
 * (including cover search), how to add and test a mirror, and the HTTP/HTTPS
 * mixed-content warning (static and for an HTTP mirror on an HTTPS page).
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { en } from '../../../src/i18n/en'
import { ru } from '../../../src/i18n/ru'
import { chooseLocale, t } from '../../../src/i18n'

const mocks = vi.hoisted(() => ({
  probeInvidiousMirror: vi.fn(() => Promise.resolve({ mirror: 'https://mirror.example', ok: true, latencyMs: 12 })),
  updateHostSettings: vi.fn(() => Promise.resolve(undefined)),
  probeLocalAi: vi.fn(() => Promise.resolve(undefined)),
  hostState: null as { loaded: boolean; settings: Record<string, unknown> } | null,
}))

vi.mock('../../../src/stores/hostState', async () => {
  const { reactive } = await import('vue')
  const state = reactive({
    loaded: true,
    settings: {
      podcastGenres: ['podcast'],
      podcastFolders: ['/Podcasts'],
      movieFolders: ['/Movies'],
      seriesFolders: ['/Series'],
      photoFolders: ['/Photos'],
      bookFolders: ['/Books'],
      musicImportFolder: '/Music',
      podcastImportFolder: '/Podcasts',
      movieImportFolder: '/Movies',
      seriesImportFolder: '/Series',
      photoImportFolder: '/Photos',
      autoSaveOnlineMedia: true,
      invidiousMirrors: [] as string[],
      invidiousQuality: 'highest-wav',
    },
  })
  mocks.hostState = state
  return {
    hostState: state,
    normalizeMirrorUrl: (raw: string) => raw.trim().replace(/\/+$/, ''),
    updateHostSettings: mocks.updateHostSettings,
  }
})
vi.mock('../../../src/lib/invidious', () => ({ probeInvidiousMirror: mocks.probeInvidiousMirror }))
vi.mock('../../../src/lib/localAi', async () => {
  const { ref } = await import('vue')
  return {
    localAiApiSource: ref(''),
    localAiAvailability: ref('unavailable'),
    localAiDetail: ref(''),
    localAiPref: ref('off'),
    localAiRawStatus: ref(''),
    probeLocalAi: mocks.probeLocalAi,
    setLocalAiPref: vi.fn(),
    triggerLocalAiDownload: vi.fn(),
  }
})
vi.mock('../../../src/stores/browser', async () => {
  const { reactive: reactiveState } = await import('vue')
  return {
    browserPlayback: reactiveState({ crossfadeEnabled: false, crossfadeSeconds: 4 }),
    setCrossfadeEnabled: vi.fn(),
    setCrossfadeSeconds: vi.fn(),
  }
})
vi.mock('../../../src/stores/generatedMixes', () => ({ generateAiTitlesForMixes: vi.fn() }))

import HostMediaSettings from '../../../src/views/HostMediaSettings.vue'

let wrapper: VueWrapper | null = null

function mountSettings(): VueWrapper {
  wrapper = mount(HostMediaSettings, {
    global: {
      stubs: { FolderPickerDialog: true, UiIcon: true, UiPillButton: true },
    },
  })
  return wrapper
}

beforeEach(() => {
  if (mocks.hostState) mocks.hostState.settings.invidiousMirrors = []
  mocks.probeInvidiousMirror.mockClear()
  mocks.updateHostSettings.mockClear()
  mocks.probeLocalAi.mockClear()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  chooseLocale('en')
  vi.unstubAllGlobals()
})

describe('Host media settings mirror guidance', () => {
  it('explains that an empty list disables YouTube, how to add and test a mirror, and HTTP on HTTPS', () => {
    const component = mountSettings()
    const text = component.text()
    expect(text).toContain(t('host_media_youtube_note'))
    expect(text).toContain(t('host_media_mirrors_help'))
    expect(text).toContain(t('host_media_mirrors_https'))
    expect(t('host_media_youtube_note')).toContain('empty list disables YouTube')
    expect(t('host_media_youtube_note')).toContain('cover search')
    expect(t('host_media_mirrors_help')).toContain('+ Add mirror')
    expect(t('host_media_mirrors_help')).toContain('Test')
    expect(t('host_media_mirrors_https')).toContain('HTTP')
    expect(t('host_media_mirrors_https')).toContain('HTTPS')
    // No conditional warning before a mirror is entered.
    expect(component.find('[role="alert"]').exists()).toBe(false)
  })

  it('warns when an HTTP mirror is entered on an HTTPS page', async () => {
    vi.stubGlobal('location', { protocol: 'https:' })
    const component = mountSettings()
    await component
      .findAll('button')
      .find((button) => button.text().includes('Add mirror'))
      ?.trigger('click')
    const input = component.find('input[placeholder="http://192.168.1.158:3000"]')
    await input.setValue('http://192.168.1.158:3000')
    await flushPromises()
    const alert = component.find('[role="alert"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toBe(t('host_media_mirrors_http_blocked'))

    // An HTTPS mirror does not trigger the mixed-content warning.
    await input.setValue('https://mirror.example')
    await flushPromises()
    expect(component.find('[role="alert"]').exists()).toBe(false)
  })

  it('keeps the new hints in both locales', () => {
    const keys = [
      'host_media_youtube_note',
      'host_media_mirrors_help',
      'host_media_mirrors_https',
      'host_media_mirrors_http_blocked',
    ] as const
    for (const key of keys) {
      expect(en[key]).toBeTruthy()
      expect(ru[key]).toBeTruthy()
      expect(ru[key]).not.toBe(en[key])
    }
  })
})
