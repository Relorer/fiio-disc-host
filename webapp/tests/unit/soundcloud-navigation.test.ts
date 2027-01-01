// @vitest-environment happy-dom
/**
 * SoundCloud in the shell (S14): the Music tab, the sidebar Music badge, the
 * search palette and the phone search page, independent of Invidious mirrors.
 */
import { mount, flushPromises } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

interface NavState {
  soundcloudActive: number
  youtubeActive: number
  youtubeConfigured: boolean
}

const nav = vi.hoisted(() => ({ state: undefined as NavState | undefined }))

vi.mock('../../src/stores/soundcloud', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/stores/soundcloud')>()
  const { computed, reactive } = await import('vue')
  const state = (nav.state ??= reactive({ soundcloudActive: 0, youtubeActive: 0, youtubeConfigured: false }))
  return { ...actual, activeSoundCloudCount: computed(() => state.soundcloudActive) }
})

vi.mock('../../src/stores/youtube', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/stores/youtube')>()
  const { computed, reactive } = await import('vue')
  const state = (nav.state ??= reactive({ soundcloudActive: 0, youtubeActive: 0, youtubeConfigured: false }))
  return {
    ...actual,
    activeYouTubeCount: computed(() => state.youtubeActive),
    youtubeConfigured: computed(() => state.youtubeConfigured),
  }
})

const navState = () => nav.state as NavState

import { chooseLocale, t } from '../../src/i18n'
import AppSidebar from '../../src/layout/AppSidebar.vue'
import CollectionTabs from '../../src/layout/CollectionTabs.vue'
import SearchPalette from '../../src/layout/SearchPalette.vue'
import {
  SECTIONS,
  musicSections,
  navigationSection,
  router as appRouter,
  sectionOf,
  visibleSections,
} from '../../src/router'
import { connection, probeGateway } from '../../src/stores/connection'
import { closePalette, openPalette } from '../../src/stores/ui'
import { ICON_PATHS } from '../../src/ui/icons'
import SearchView from '../../src/views/SearchView.vue'
import SoundCloudView from '../../src/views/SoundCloudView.vue'

const Dummy = { template: '<div />' }
const scan = { phase: 'idle' as const, done: 0, total: 0, deviceId: '', cardId: '', revision: '' }

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      ...SECTIONS.map((section) => ({ path: section.path, name: section.name, component: Dummy })),
      { path: '/search', name: 'search', component: Dummy },
      { path: '/album/:name/:artist?', name: 'album', component: Dummy },
      { path: '/artist/:name', name: 'artist', component: Dummy },
      { path: '/playlist/:id(\\d+)', name: 'playlist', component: Dummy },
      { path: '/list/:name', name: 'list', component: Dummy },
      { path: '/:pathMatch(.*)*', component: Dummy },
    ],
  })
}

async function mountAt(component: Parameters<typeof mount>[0], path: string, props?: Record<string, unknown>) {
  const router = makeRouter()
  await router.push(path)
  await router.isReady()
  const wrapper = mount(component, {
    ...(props ? { props } : {}),
    global: { plugins: [router] },
  })
  return { wrapper, router }
}

const musicLink = (wrapper: ReturnType<typeof mount>) =>
  wrapper.findAll('aside nav a').find((link) => link.text().includes(t('space_music')))

const badgeNumber = (link: ReturnType<typeof musicLink>) =>
  link
    ?.findAll('span')
    .map((span) => span.text().trim())
    .find((text) => /^\d+$/.test(text))

const fetchStub = (body: Record<string, unknown>) => (input: RequestInfo | URL) =>
  Promise.resolve(
    (input instanceof Request ? input.url : String(input)).includes('/api/health')
      ? new Response(JSON.stringify(body), { status: 200 })
      : new Response('not found', { status: 404 }),
  )

beforeEach(async () => {
  chooseLocale('en')
  navState().soundcloudActive = 0
  navState().youtubeActive = 0
  navState().youtubeConfigured = false
  globalThis.fetch = fetchStub({
    api: 1,
    controlActive: false,
    readOnly: false,
    media: true,
    mediaServer: true,
  })
  await probeGateway()
  const dialog = window.HTMLDialogElement.prototype
  vi.spyOn(dialog, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  vi.spyOn(dialog, 'close').mockImplementation(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
})

afterEach(() => {
  closePalette()
  vi.restoreAllMocks()
})

describe('SoundCloud navigation registration', () => {
  it('registers the section in Music, the Host navigation and the icon set', () => {
    const soundcloud = SECTIONS.find((section) => section.name === 'soundcloud')
    expect(soundcloud).toEqual({
      name: 'soundcloud',
      path: '/soundcloud',
      icon: 'soundcloud',
      title: 'soundcloud',
      phone: false,
    })
    expect(musicSections.map((section) => section.name)).toContain('soundcloud')
    expect(navigationSection('soundcloud')).toBe('music')
    expect(sectionOf('soundcloud')).toBe('soundcloud')
    expect(visibleSections(true).map((section) => section.name)).toContain('soundcloud')
    expect(connection.mediaServer).toBe(true)
    expect(ICON_PATHS.soundcloud).toBeTruthy()
  })

  it('resolves /soundcloud lazily with its query and keeps the YouTube route', async () => {
    const resolved = appRouter.resolve('/soundcloud?q=daylight')
    expect(resolved.name).toBe('soundcloud')
    expect(resolved.query.q).toBe('daylight')
    expect(resolved.matched).toHaveLength(1)
    const record = resolved.matched[0] as unknown as {
      components?: { default?: unknown }
      component?: unknown
    }
    const loader = (record.components?.default ?? record.component) as () => Promise<{ default: unknown }>
    expect(typeof loader).toBe('function')
    await expect(loader()).resolves.toMatchObject({ default: SoundCloudView })

    const youtube = appRouter.resolve('/youtube?q=daylight')
    expect(youtube.name).toBe('youtube')
    expect(youtube.query.q).toBe('daylight')
  })
})

describe('SoundCloud in Music tabs and the sidebar', () => {
  it('shows the SoundCloud tab without Invidious mirrors and keeps the YouTube gate', async () => {
    const { wrapper } = await mountAt(CollectionTabs, '/albums')
    const links = () => wrapper.findAll('nav.ui-tabs a')
    const texts = () => links().map((link) => link.text())

    expect(texts()).toContain(t('soundcloud'))
    expect(texts()).not.toContain(t('youtube'))

    navState().youtubeConfigured = true
    await nextTick()
    expect(texts()).toContain(t('youtube'))
    expect(texts()).toContain(t('soundcloud'))
    expect(
      links()
        .find((link) => link.text() === t('soundcloud'))
        ?.attributes('href'),
    ).toBe('/soundcloud')
  })

  it('puts active counts on the SoundCloud and YouTube tabs', async () => {
    const { wrapper } = await mountAt(CollectionTabs, '/soundcloud')
    navState().soundcloudActive = 2
    navState().youtubeConfigured = false
    await nextTick()
    const soundcloud = wrapper.findAll('nav.ui-tabs a').find((link) => link.text().includes(t('soundcloud')))
    expect(soundcloud?.text()).toBe(`${t('soundcloud')} · 2`)
    expect(soundcloud?.attributes('aria-current')).toBe('page')
    expect(wrapper.findAll('nav.ui-tabs a').some((link) => link.text().includes(t('youtube')))).toBe(false)

    navState().youtubeConfigured = true
    navState().youtubeActive = 1
    await nextTick()
    const youtube = wrapper.findAll('nav.ui-tabs a').find((link) => link.text().includes(t('youtube')))
    expect(youtube?.text()).toBe(`${t('youtube')} · 1`)
    expect(soundcloud?.text()).toBe(`${t('soundcloud')} · 2`)
  })

  it('shows one Music item in Host mode whose badge sums YouTube and SoundCloud', async () => {
    const { wrapper } = await mountAt(AppSidebar, '/albums', { scan })
    expect(wrapper.findAll('aside a').filter((link) => link.attributes('href') === '/soundcloud')).toHaveLength(0)
    const link = musicLink(wrapper)
    expect(link).toBeDefined()
    expect(badgeNumber(link)).toBeUndefined()

    navState().soundcloudActive = 3
    navState().youtubeActive = 2
    navState().youtubeConfigured = false
    await nextTick()
    expect(badgeNumber(link)).toBe('3')

    navState().youtubeConfigured = true
    await nextTick()
    expect(badgeNumber(link)).toBe('5')

    navState().youtubeConfigured = false
    navState().youtubeActive = 0
    navState().soundcloudActive = 0
    await nextTick()
    expect(badgeNumber(link)).toBeUndefined()
  })
})

describe('SoundCloud in the palette and global search', () => {
  it('offers one Go to SoundCloud command and one query command that carries q', async () => {
    openPalette()
    const { wrapper, router } = await mountAt(SearchPalette, '/albums')
    await flushPromises()
    const input = wrapper.get('input[type="search"]')
    const options = () => wrapper.findAll('[role=option]').map((option) => option.text())

    expect(options().filter((text) => text === t('go_to_section', { name: t('soundcloud') }))).toHaveLength(1)

    await input.setValue('daylight')
    await nextTick()
    const queryOptions = wrapper
      .findAll('[role=option]')
      .filter((option) => option.text().includes(t('search_soundcloud', { query: 'daylight' })))
    expect(queryOptions).toHaveLength(1)
    await queryOptions[0]?.trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('soundcloud')
    expect(router.currentRoute.value.query.q).toBe('daylight')
  })

  it('keeps both YouTube and SoundCloud query commands when mirrors are configured', async () => {
    navState().youtubeConfigured = true
    openPalette()
    const { wrapper } = await mountAt(SearchPalette, '/youtube')
    await flushPromises()
    await wrapper.get('input[type="search"]').setValue('ambient')
    await nextTick()
    const texts = wrapper.findAll('[role=option]').map((option) => option.text())
    expect(texts.filter((text) => text.includes(t('search_soundcloud', { query: 'ambient' })))).toHaveLength(1)
    expect(texts.filter((text) => text.includes(t('search_youtube', { query: 'ambient' })))).toHaveLength(1)
  })

  it('shows the SoundCloud link on the phone search page with and without mirrors', async () => {
    const first = await mountAt(SearchView, '/search?q=daylight')
    expect(
      first.wrapper.findAll('a').some((link) => link.text().includes(t('search_soundcloud', { query: 'daylight' }))),
    ).toBe(true)
    expect(
      first.wrapper.findAll('a').some((link) => link.text().includes(t('search_youtube', { query: 'daylight' }))),
    ).toBe(false)

    navState().youtubeConfigured = true
    const second = await mountAt(SearchView, '/search?q=daylight')
    expect(
      second.wrapper.findAll('a').some((link) => link.text().includes(t('search_youtube', { query: 'daylight' }))),
    ).toBe(true)
    expect(
      second.wrapper.findAll('a').some((link) => link.text().includes(t('search_soundcloud', { query: 'daylight' }))),
    ).toBe(true)
  })
})
