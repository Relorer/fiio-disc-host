// @vitest-environment happy-dom
/**
 * Automatic cover failure status: unobtrusive accessible role=status line for
 * the current Host browser track, with the reason-specific hint, a settings
 * link for mirror failures, and hidden for other tracks or the player side.
 */
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { chooseLocale, t } from '../../../src/i18n'
import { clearTrackCoverFailure, setTrackCoverFailure } from '../../../src/stores/trackCoverStatus'

const mocks = vi.hoisted(() => ({
  connection: null as { mediaServer: boolean } | null,
  output: null as { browser: boolean } | null,
}))

vi.mock('../../../src/stores/connection', async () => {
  const { reactive } = await import('vue')
  const connection = reactive({ mediaServer: true })
  mocks.connection = connection
  return { connection }
})
vi.mock('../../../src/stores/output', async () => {
  const { computed, reactive } = await import('vue')
  const state = reactive({ browser: true })
  mocks.output = state
  return { inBrowser: computed(() => state.browser) }
})

import CoverFailureStatus from '../../../src/layout/CoverFailureStatus.vue'

const RouterLinkStub = {
  props: { to: { type: [String, Object], required: true } },
  template: '<a :data-to="JSON.stringify(to)"><slot /></a>',
}

let wrapper: VueWrapper | null = null

function mountStatus(path: string | null): VueWrapper {
  wrapper = mount(CoverFailureStatus, {
    props: { path },
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
  return wrapper
}

beforeEach(() => {
  if (mocks.connection) mocks.connection.mediaServer = true
  if (mocks.output) mocks.output.browser = true
  clearTrackCoverFailure()
  chooseLocale('en')
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  clearTrackCoverFailure()
  vi.restoreAllMocks()
})

describe('cover failure status', () => {
  it('shows an accessible reason hint with a settings link for missing mirrors', () => {
    setTrackCoverFailure('/Music/Track.wav', 'no-mirrors')
    const component = mountStatus('/Music/Track.wav')
    const status = component.find('[data-testid="cover-status"]')
    expect(status.exists()).toBe(true)
    expect(status.attributes('role')).toBe('status')
    expect(status.attributes('aria-live')).toBe('polite')
    expect(status.text()).toContain(t('cover_status_no_mirrors'))
    const link = status.find('a')
    expect(link.exists()).toBe(true)
    expect(link.text()).toBe(t('cover_status_open_settings'))
    expect(link.attributes('data-to')).toContain('/settings')
    expect(link.attributes('data-to')).toContain('media')
  })

  it('shows tag guidance without a settings link for no match and retry for thumbnails', async () => {
    setTrackCoverFailure('/Music/Track.wav', 'no-match')
    const component = mountStatus('/Music/Track.wav')
    expect(component.text()).toContain(t('cover_status_no_match'))
    expect(component.find('a').exists()).toBe(false)

    setTrackCoverFailure('/Music/Track.wav', 'thumbnails-failed')
    await nextTick()
    expect(component.text()).toContain(t('cover_status_thumbnails_failed'))
    expect(component.find('a').exists()).toBe(false)
  })

  it('shows unknown as card access guidance', () => {
    setTrackCoverFailure('/Music/Track.wav', 'unknown')
    const component = mountStatus('/Music/Track.wav')
    expect(component.text()).toContain(t('cover_status_unknown'))
  })

  it('hides for another track, another output side or without mediaServer', async () => {
    setTrackCoverFailure('/Music/Track.wav', 'search-failed')
    const component = mountStatus('/Music/Other.wav')
    expect(component.find('[data-testid="cover-status"]').exists()).toBe(false)
    await component.setProps({ path: '/Music/Track.wav' })
    expect(component.find('[data-testid="cover-status"]').exists()).toBe(true)

    if (mocks.output) mocks.output.browser = false
    await nextTick()
    expect(component.find('[data-testid="cover-status"]').exists()).toBe(false)

    if (mocks.output) mocks.output.browser = true
    if (mocks.connection) mocks.connection.mediaServer = false
    await nextTick()
    expect(component.find('[data-testid="cover-status"]').exists()).toBe(false)
  })

  it('disappears when the status is cleared', async () => {
    setTrackCoverFailure('/Music/Track.wav', 'error')
    const component = mountStatus('/Music/Track.wav')
    expect(component.text()).toContain(t('cover_status_error'))
    clearTrackCoverFailure('/Music/Track.wav')
    await nextTick()
    expect(component.find('[data-testid="cover-status"]').exists()).toBe(false)
  })
})
