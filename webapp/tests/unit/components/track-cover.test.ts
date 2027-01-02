// @vitest-environment happy-dom
/**
 * Track menu cover management in Host mode: source-aware removal, saved
 * confirmation target, cancellation/busy/error handling, host-only visibility,
 * localized copy and truthful cover result toasts.
 */
import { readFileSync } from 'node:fs'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoverRemovalPlan } from '../../../src/cardmode/coverActions'
import { en } from '../../../src/i18n/en'
import { ru } from '../../../src/i18n/ru'
import { chooseLocale, t } from '../../../src/i18n'
import type { Track } from '../../../src/domain/track'
import { clearTrackCoverFailure, setTrackCoverFailure, trackCoverFailure } from '../../../src/stores/trackCoverStatus'

const mocks = vi.hoisted(() => ({
  planCoverRemoval: vi.fn(),
  removeTrackCover: vi.fn(),
  lookupTrackMedia: vi.fn(),
  saveCoverSidecar: vi.fn(),
  saveLyricsSidecar: vi.fn(),
  deleteCardFile: vi.fn(),
  setTrackMetaOverride: vi.fn(),
  toggleHostDislike: vi.fn(),
  downloadFromPlayer: vi.fn(),
  setCustomCover: vi.fn(),
  clearCoverRemoved: vi.fn(),
  toast: vi.fn(),
  openPlaylistDialog: vi.fn(),
}))

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('../../../src/views/playAlbum', () => ({ playFrom: vi.fn() }))
vi.mock('../../../src/cardmode/coverActions', () => ({
  planCoverRemoval: mocks.planCoverRemoval,
  removeTrackCover: mocks.removeTrackCover,
}))
vi.mock('../../../src/cardmode/mediaSync', () => ({ lookupTrackMedia: mocks.lookupTrackMedia }))
vi.mock('../../../src/lib/mediaLookup', () => ({ clearCoverRemoved: mocks.clearCoverRemoved }))
vi.mock('../../../src/stores/download', () => ({ downloadFromPlayer: mocks.downloadFromPlayer }))
vi.mock('../../../src/stores/enrichment', () => ({
  coverFor: () => null,
  setCustomCover: mocks.setCustomCover,
}))
vi.mock('../../../src/stores/hostState', () => ({
  deleteCardFile: mocks.deleteCardFile,
  isDisliked: () => false,
  saveCoverSidecar: mocks.saveCoverSidecar,
  saveLyricsSidecar: mocks.saveLyricsSidecar,
  setTrackMetaOverride: mocks.setTrackMetaOverride,
  toggleDislike: mocks.toggleHostDislike,
}))
vi.mock('../../../src/stores/library', async () => {
  const { reactive } = await import('vue')
  return {
    library: reactive({ status: 'idle' }),
    loadCollection: vi.fn(() => Promise.resolve()),
    trackByPath: { value: new Map() },
  }
})
vi.mock('../../../src/stores/disliked', async () => {
  const { reactive } = await import('vue')
  return {
    disliked: reactive({ available: false, busy: false }),
    isDisliked: () => false,
    toggleDislike: vi.fn(),
  }
})
vi.mock('../../../src/stores/connection', async () => {
  const { reactive } = await import('vue')
  return {
    connection: reactive({ mediaServer: true, media: true, store: false, gateway: true }),
  }
})
vi.mock('../../../src/stores/ui', async () => {
  const { reactive } = await import('vue')
  const ui = reactive<{ trackMenu: unknown; toast: unknown }>({ trackMenu: null, toast: null })
  return {
    ui,
    openTrackMenu(track: Track, play: unknown, anchor: HTMLElement, playlist: string | null = null) {
      const rect = anchor.getBoundingClientRect()
      ui.trackMenu = {
        track,
        play,
        playlist,
        x: Math.max(12, Math.min(innerWidth - 332, rect.right - 320)),
        y: rect.bottom + 6,
        anchor: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
      }
    },
    closeTrackMenu() {
      ui.trackMenu = null
    },
    openPlaylistDialog: mocks.openPlaylistDialog,
    toast: mocks.toast,
  }
})

import TrackMenuDialog from '../../../src/layout/TrackMenuDialog.vue'
import { closeTrackMenu, openTrackMenu, toast, ui } from '../../../src/stores/ui'
import { connection } from '../../../src/stores/connection'
import { clearCoverRemoved } from '../../../src/lib/mediaLookup'
import { lookupTrackMedia } from '../../../src/cardmode/mediaSync'
import { planCoverRemoval, removeTrackCover } from '../../../src/cardmode/coverActions'
import { saveCoverSidecar } from '../../../src/stores/hostState'
import { setCustomCover } from '../../../src/stores/enrichment'

const anchor = document.createElement('button')
anchor.getBoundingClientRect = () => ({
  right: 300,
  bottom: 100,
  left: 0,
  top: 0,
  width: 40,
  height: 20,
  x: 0,
  y: 0,
  toJSON: () => ({}),
})

function track(path: string, title = 'Song', album: string | null = 'Album'): Track {
  return { title, artist: 'Artist', album, queuePosition: null, path, durationMs: 120_000 }
}

const deletePlan: CoverRemovalPlan = {
  action: 'delete',
  source: 'sidecar',
  path: '/Music/Album/Song.jpg',
  shared: false,
  memberPath: null,
}
const sharedPlan: CoverRemovalPlan = {
  action: 'hide',
  source: 'sidecar',
  path: '/Music/Album/cover.jpg',
  shared: true,
  memberPath: null,
}
const cachePlan: CoverRemovalPlan = { action: 'forget', source: 'cached', path: null, shared: false, memberPath: null }
const embeddedPlan: CoverRemovalPlan = {
  action: 'embedded',
  source: 'embedded',
  path: null,
  shared: false,
  memberPath: null,
}
const unavailablePlan: CoverRemovalPlan = {
  action: 'unavailable',
  source: 'unknown',
  path: null,
  shared: false,
  memberPath: null,
}
const absentPlan: CoverRemovalPlan = { action: 'hide', source: 'absent', path: null, shared: false, memberPath: null }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

let wrapper: VueWrapper | null = null

async function mountMenu() {
  wrapper = mount(TrackMenuDialog, {
    global: {
      stubs: { Artwork: true, UiIcon: true, UiIconButton: true, teleport: true },
    },
  })
  await flushPromises()
  return wrapper
}

async function openMenu(component: VueWrapper, item: Track): Promise<void> {
  openTrackMenu(item, null, anchor, null)
  await flushPromises()
}

function menuItem(component: VueWrapper, label: string) {
  return component.findAll('[role="menuitem"]').find((button) => button.text().includes(label))
}

function confirmDialog(component: VueWrapper) {
  return component.find('[data-testid="host-confirm-dialog"]')
}

function dialogButton(component: VueWrapper, label: string) {
  return confirmDialog(component)
    .findAll('button')
    .find((button) => button.text() === label)
}

function resetUi(): void {
  closeTrackMenu()
  const state = ui as unknown as { trackMenu: unknown; toast: unknown }
  state.trackMenu = null
  state.toast = null
}

beforeEach(() => {
  resetUi()
  clearTrackCoverFailure()
  vi.clearAllMocks()
  ;(connection as unknown as { mediaServer: boolean }).mediaServer = true
  vi.mocked(mocks.saveCoverSidecar).mockResolvedValue(true)
  vi.mocked(mocks.setCustomCover).mockResolvedValue(undefined)
  vi.mocked(mocks.lookupTrackMedia).mockResolvedValue({ coverFound: false, lyricsFound: false, coverSaved: false })
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = null
  resetUi()
  chooseLocale('en')
  await flushPromises()
})

describe('track menu cover removal in Host', () => {
  it('leaves non-Host menus without removal actions or confirmation', async () => {
    ;(connection as unknown as { mediaServer: boolean }).mediaServer = false
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    expect(menuItem(component, 'Remove cover')).toBeUndefined()
    expect(menuItem(component, 'Hide cover for this track')).toBeUndefined()
    expect(planCoverRemoval).not.toHaveBeenCalled()
    expect(component.find('[data-testid="host-confirm-dialog"]').exists()).toBe(false)
  })

  it('shows embedded covers disabled with an explanation', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(embeddedPlan)
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    const button = menuItem(component, t('cover_remove'))
    expect(button?.attributes('disabled')).toBeDefined()
    expect(button?.text()).toContain(t('cover_embedded_readonly'))
    expect(component.find('[data-testid="host-confirm-dialog"]').exists()).toBe(false)
  })

  it('hides removal when the cover is absent, unknown or unresolved', async () => {
    for (const plan of [absentPlan, unavailablePlan]) {
      vi.mocked(planCoverRemoval).mockResolvedValueOnce(plan)
      const component = await mountMenu()
      await openMenu(component, track('/Music/Album/Song.wav'))
      expect(menuItem(component, t('cover_remove'))).toBeUndefined()
      expect(menuItem(component, t('cover_hide_track'))).toBeUndefined()
      component.unmount()
      wrapper = null
      resetUi()
    }
    vi.mocked(planCoverRemoval).mockRejectedValueOnce(new Error('unreadable'))
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    expect(menuItem(component, t('cover_remove'))).toBeUndefined()
  })

  it('confirms deletion of a private file with track, filename, irreversibility and auto-search stop', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(deletePlan)
    vi.mocked(removeTrackCover).mockResolvedValue({ outcome: 'deleted', plan: deletePlan })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav', 'Night Drive'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(ui.trackMenu).toBeNull()
    const text = confirmDialog(component).text()
    expect(text).toContain('Night Drive')
    expect(text).toContain('Song.jpg')
    expect(text).toContain('permanently deleted')
    expect(text).toContain('automatic cover search')
    expect(text).toContain('Find cover & lyrics')
    expect(text).toContain('Upload cover')
    expect(removeTrackCover).not.toHaveBeenCalled()
    await dialogButton(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(removeTrackCover).toHaveBeenCalledTimes(1)
    expect(removeTrackCover).toHaveBeenCalledWith(
      { path: '/Music/Album/Song.wav', album: 'Album', artist: 'Artist' },
      { expected: deletePlan },
    )
    expect(toast).toHaveBeenCalledWith('cover_removed')
    expect(confirmDialog(component).exists()).toBe(false)
  })

  it('clears the automatic failure status after removing the cover', async () => {
    setTrackCoverFailure('/Music/Album/Song.wav', 'no-match')
    vi.mocked(planCoverRemoval).mockResolvedValue(deletePlan)
    vi.mocked(removeTrackCover).mockResolvedValue({ outcome: 'deleted', plan: deletePlan })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    await dialogButton(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(trackCoverFailure.value).toBeNull()
  })

  it('cancels without touching the cover or showing a toast', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(deletePlan)
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(confirmDialog(component).exists()).toBe(true)
    await dialogButton(component, t('files_cancel'))?.trigger('click')
    await flushPromises()
    expect(removeTrackCover).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
    expect(confirmDialog(component).exists()).toBe(false)
  })

  it('blocks double confirms while busy and runs once', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(deletePlan)
    const pending = deferred<{ outcome: 'deleted'; plan: CoverRemovalPlan }>()
    vi.mocked(removeTrackCover).mockReturnValue(pending.promise)
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    const button = dialogButton(component, t('cover_remove'))
    expect(button).toBeDefined()
    void button?.trigger('click')
    void button?.trigger('click')
    await flushPromises()
    expect(removeTrackCover).toHaveBeenCalledTimes(1)
    expect(dialogButton(component, t('cover_remove'))?.attributes('disabled')).toBeDefined()
    expect(dialogButton(component, t('files_cancel'))?.attributes('disabled')).toBeDefined()
    pending.resolve({ outcome: 'deleted', plan: deletePlan })
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('cover_removed')
  })

  it('keeps the saved target when another track menu opens', async () => {
    const planB: CoverRemovalPlan = { ...sharedPlan, path: '/Music/Other/cover.jpg' }
    vi.mocked(planCoverRemoval).mockImplementation(({ path }) =>
      Promise.resolve(path === '/Music/Album/Song.wav' ? deletePlan : planB),
    )
    vi.mocked(removeTrackCover).mockResolvedValue({ outcome: 'deleted', plan: deletePlan })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav', 'First'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    await openMenu(component, track('/Music/Other/Other.wav', 'Second'))
    expect(confirmDialog(component).text()).toContain('First')
    expect(confirmDialog(component).text()).not.toContain('Second')
    await dialogButton(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(removeTrackCover).toHaveBeenCalledWith(
      { path: '/Music/Album/Song.wav', album: 'Album', artist: 'Artist' },
      { expected: deletePlan },
    )
  })

  it('ignores a late plan for a previous track', async () => {
    const late = deferred<CoverRemovalPlan>()
    vi.mocked(planCoverRemoval).mockImplementation(({ path }) =>
      path === '/Music/Album/First.wav' ? late.promise : Promise.resolve(sharedPlan),
    )
    const component = await mountMenu()
    openTrackMenu(track('/Music/Album/First.wav', 'First'), null, anchor, null)
    await flushPromises()
    await openMenu(component, track('/Music/Album/Second.wav', 'Second'))
    expect(menuItem(component, t('cover_hide_track'))).toBeDefined()
    late.resolve(deletePlan)
    await flushPromises()
    expect(menuItem(component, t('cover_hide_track'))).toBeDefined()
    expect(menuItem(component, t('cover_remove'))).toBeUndefined()
  })

  it('hides a shared cover for this track only and says the file stays', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(sharedPlan)
    vi.mocked(removeTrackCover).mockResolvedValue({ outcome: 'hidden', plan: sharedPlan })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav', 'Night Drive'))
    await menuItem(component, t('cover_hide_track'))?.trigger('click')
    await flushPromises()
    const text = confirmDialog(component).text()
    expect(text).toContain('Night Drive')
    expect(text).toContain('browser')
    expect(text).toContain('stays on the card')
    expect(text).toContain('Find cover & lyrics')
    await dialogButton(component, t('cover_hide_track'))?.trigger('click')
    await flushPromises()
    expect(removeTrackCover).toHaveBeenCalledWith(
      { path: '/Music/Album/Song.wav', album: 'Album', artist: 'Artist' },
      { expected: sharedPlan },
    )
    expect(toast).toHaveBeenCalledWith('cover_removed')
  })

  it('says cached cover removal deletes only the local copy', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(cachePlan)
    vi.mocked(removeTrackCover).mockResolvedValue({ outcome: 'forgotten', plan: cachePlan })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav', 'Night Drive'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    const text = confirmDialog(component).text()
    expect(text).toContain('cached cover')
    expect(text).toContain('local copy')
    expect(text).toContain('nothing on the card')
    await dialogButton(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('cover_removed')
  })

  it('reports failure and closes the confirmation', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(deletePlan)
    vi.mocked(removeTrackCover).mockRejectedValueOnce(new Error('network'))
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    await dialogButton(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('cover_remove_failed', true)
    expect(confirmDialog(component).exists()).toBe(false)
    vi.mocked(removeTrackCover).mockResolvedValueOnce({ outcome: 'failed', plan: deletePlan })
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    await dialogButton(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    expect(vi.mocked(toast)).toHaveBeenLastCalledWith('cover_remove_failed', true)
  })

  it('renders removal and confirmation in Russian too', async () => {
    chooseLocale('ru')
    await flushPromises()
    vi.mocked(planCoverRemoval).mockResolvedValue(deletePlan)
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav', 'Ночной рейс'))
    expect(menuItem(component, t('cover_remove'))).toBeDefined()
    await menuItem(component, t('cover_remove'))?.trigger('click')
    await flushPromises()
    const text = confirmDialog(component).text()
    expect(text).toContain(t('cover_remove'))
    expect(text).toContain('Ночной рейс')
    expect(text).toContain('Song.jpg')
    expect(text).toContain(t('cover_restore_find'))
    expect(text).toContain(t('cover_restore_upload'))
  })

  it('keeps the new message keys in both locales', () => {
    const keys = [
      'cover_remove',
      'cover_hide_track',
      'cover_remove_confirm',
      'cover_hide_confirm',
      'cover_cache_confirm',
      'cover_embedded_readonly',
      'cover_removed',
      'cover_remove_failed',
      'cover_lookup_found',
      'cover_cache_only',
      'cover_restore_find',
      'cover_restore_upload',
      'cover_status_no_mirrors',
      'cover_status_search_failed',
      'cover_status_timeout',
      'cover_status_no_results',
      'cover_status_no_match',
      'cover_status_thumbnails_failed',
      'cover_status_unknown',
      'cover_status_error',
      'cover_status_open_settings',
    ] as const
    for (const key of keys) {
      expect(en[key]).toBeTruthy()
      expect(ru[key]).toBeTruthy()
    }
  })
})

describe('track menu lookup and upload feedback', () => {
  it('replaces the false lyrics_saved toast when only a cover is found', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(absentPlan)
    vi.mocked(lookupTrackMedia).mockResolvedValueOnce({ coverFound: true, lyricsFound: false, coverSaved: true })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_restore_find'))?.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('cover_lookup_found')
    expect(toast).not.toHaveBeenCalledWith('lyrics_saved')

    vi.mocked(toast).mockClear()
    resetUi()
    vi.mocked(planCoverRemoval).mockResolvedValue(absentPlan)
    vi.mocked(lookupTrackMedia).mockResolvedValueOnce({ coverFound: true, lyricsFound: false, coverSaved: false })
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_restore_find'))?.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('cover_cache_only')
    expect(toast).not.toHaveBeenCalledWith('lyrics_saved')
  })

  it('shows the concrete cover result even when lyrics are also found', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(absentPlan)
    setTrackCoverFailure('/Music/Album/Song.wav', 'no-mirrors')
    vi.mocked(lookupTrackMedia).mockResolvedValueOnce({ coverFound: true, lyricsFound: true, coverSaved: true })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_restore_find'))?.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('cover_lookup_found')
    expect(toast).not.toHaveBeenCalledWith('lyrics_saved')
    expect(trackCoverFailure.value).toBeNull()
  })

  it('shows the concrete force failure hint regardless of lyrics success', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(absentPlan)
    vi.mocked(lookupTrackMedia).mockResolvedValueOnce({
      coverFound: false,
      lyricsFound: true,
      coverSaved: false,
      coverReason: 'search-failed',
    })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_restore_find'))?.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('cover_status_search_failed', true)
    expect(toast).not.toHaveBeenCalledWith('lyrics_saved')
  })

  it('keeps lyrics_saved when the cover branch is cached and lyrics are found', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(absentPlan)
    vi.mocked(lookupTrackMedia).mockResolvedValueOnce({
      coverFound: false,
      lyricsFound: true,
      coverSaved: false,
      coverReason: 'cached',
    })
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, t('cover_restore_find'))?.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('lyrics_saved')
    expect(toast).not.toHaveBeenCalledWith('cover_status_search_failed', true)
  })

  it('clears removed after a successful cover upload and toasts a cover result', async () => {
    vi.mocked(planCoverRemoval).mockResolvedValue(absentPlan)
    vi.mocked(mocks.saveCoverSidecar).mockResolvedValue(true)
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    const input = component.find('input[type="file"]')
    await menuItem(component, t('cover_restore_upload'))?.trigger('click')
    const file = new File([new Uint8Array([1, 2, 3])], 'cover.jpg', { type: 'image/jpeg' })
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    await flushPromises()
    expect(saveCoverSidecar).toHaveBeenCalledWith('/Music/Album/Song.wav', file, false)
    expect(setCustomCover).toHaveBeenCalledWith(
      { path: '/Music/Album/Song.wav', title: 'Song', artist: 'Artist', album: 'Album' },
      file,
    )
    expect(clearCoverRemoved).toHaveBeenCalledWith('/Music/Album/Song.wav')
    expect(toast).toHaveBeenCalledWith('cover_lookup_found')
    expect(toast).not.toHaveBeenCalledWith('lyrics_saved')
  })
})

describe('track menu viewport positioning', () => {
  const originalWidth = window.innerWidth
  const originalHeight = window.innerHeight

  function setViewport(width: number, height: number): void {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
  }

  function stubDialogSize(component: VueWrapper, width: number, height: number): void {
    const element = component.find('dialog').element as HTMLDialogElement
    element.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    })
  }

  function anchorAt(at: { top: number; bottom: number; left: number; right: number }): HTMLElement {
    const element = document.createElement('button')
    element.getBoundingClientRect = () => ({
      ...at,
      width: at.right - at.left,
      height: at.bottom - at.top,
      x: at.left,
      y: at.top,
      toJSON: () => ({}),
    })
    return element
  }

  function dialogStyle(component: VueWrapper, property: string): string {
    return component.find('dialog').element.style.getPropertyValue(property)
  }

  function menuScopedStyle(): string {
    const source = readFileSync('src/layout/TrackMenuDialog.vue', 'utf8')
    const start = source.indexOf('<style scoped>')
    return source.slice(start, source.indexOf('</style>', start))
  }

  function listenerAdded(calls: readonly (readonly unknown[])[], type: string): unknown {
    return calls.find((call) => call[0] === type)?.[1]
  }

  const visualViewportRestores: (() => void)[] = []
  let sheetMode = false

  function stubVisualViewport(initial: { width: number; height: number; left?: number; top?: number }) {
    const viewport = Object.assign(new EventTarget(), {
      offsetLeft: initial.left ?? 0,
      offsetTop: initial.top ?? 0,
      width: initial.width,
      height: initial.height,
      scale: 1,
      pageLeft: 0,
      pageTop: 0,
    })
    const previous = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
    visualViewportRestores.push(() => {
      if (previous) Object.defineProperty(window, 'visualViewport', previous)
      else Reflect.deleteProperty(window, 'visualViewport')
    })
    return {
      viewport,
      update(patch: Partial<{ left: number; top: number; width: number; height: number }>) {
        if (patch.left !== undefined) viewport.offsetLeft = patch.left
        if (patch.top !== undefined) viewport.offsetTop = patch.top
        if (patch.width !== undefined) viewport.width = patch.width
        if (patch.height !== undefined) viewport.height = patch.height
      },
    }
  }

  beforeEach(() => {
    sheetMode = false
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: sheetMode && query === '(max-width: 700px)',
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }))
    setViewport(1024, 768)
  })

  afterEach(() => {
    while (visualViewportRestores.length) visualViewportRestores.pop()?.()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    setViewport(originalWidth, originalHeight)
  })

  it('limits the menu height and scrolls only the item list', async () => {
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    const dialog = component.find('dialog')
    expect(dialog.classes()).toContain('track-menu')
    const element = dialog.element as HTMLElement
    expect(element.style.maxHeight).toContain('100dvh')
    expect(element.style.maxHeight).toContain('safe-area-inset-top')
    expect(element.style.maxHeight).toContain('safe-area-inset-bottom')
    const list = component.find('[role="menu"]')
    expect(list.classes()).toContain('track-menu__scroll')
    expect(list.classes()).toContain('min-h-0')
    expect(list.classes()).toContain('flex-1')
    const header = dialog.find('div')
    expect(header.classes()).toContain('shrink-0')
  })

  it('flips above the anchor when there is not enough room below', async () => {
    setViewport(1024, 800)
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    expect(dialogStyle(component, '--menu-x')).toBe('680px')
  })

  it('clamps the menu inside the viewport when neither side fits', async () => {
    setViewport(1024, 600)
    const component = await mountMenu()
    stubDialogSize(component, 320, 500)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 400, bottom: 420, left: 1300, right: 1400 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('12px')
    expect(dialogStyle(component, '--menu-x')).toBe('692px')
  })

  it('repositions on window resize', async () => {
    setViewport(1024, 800)
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    setViewport(1024, 1200)
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('526px')
  })

  it('keeps the sheet free of JS positioning and pins it to the bottom with safe area', async () => {
    sheetMode = true
    setViewport(600, 800)
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 500, right: 560 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-x')).toBe('240px')
    expect(dialogStyle(component, '--menu-y')).toBe('526px')
    expect((component.find('dialog').element as HTMLElement).style.maxHeight).toContain('safe-area-inset-top')
    setViewport(900, 400)
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('orientationchange'))
    await flushPromises()
    expect(dialogStyle(component, '--menu-x')).toBe('240px')
    expect(dialogStyle(component, '--menu-y')).toBe('526px')
    expect(component.find('dialog').classes()).toContain('sheet:w-[calc(100%-20px)]')
    expect(menuScopedStyle()).toMatch(
      /@media \(max-width: 700px\)\s*\{\s*\.track-menu\s*\{[^}]*inset:\s*auto 10px calc\(12px \+ env\(safe-area-inset-bottom(?:,\s*0px)?\)\) 10px;/,
    )
  })

  it('repositions on orientationchange', async () => {
    setViewport(1024, 800)
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    setViewport(1024, 1200)
    window.dispatchEvent(new Event('orientationchange'))
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('526px')
  })

  it('repositions on visual viewport resize and scroll', async () => {
    setViewport(1024, 800)
    const visual = stubVisualViewport({ width: 1024, height: 800 })
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-x')).toBe('680px')
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    visual.update({ height: 1200 })
    visual.viewport.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(dialogStyle(component, '--menu-x')).toBe('680px')
    expect(dialogStyle(component, '--menu-y')).toBe('526px')
    visual.update({ left: -100, top: 300, height: 400 })
    visual.viewport.dispatchEvent(new Event('scroll'))
    await flushPromises()
    expect(dialogStyle(component, '--menu-x')).toBe('592px')
    expect(dialogStyle(component, '--menu-y')).toBe('312px')
  })

  it('repositions when the observed dialog resizes', async () => {
    const callbacks: ResizeObserverCallback[] = []
    const observed: Element[] = []
    const disconnectSpy = vi.fn()
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback)
      }
      observe(element: Element): void {
        observed.push(element)
      }
      unobserve(): void {}
      disconnect = disconnectSpy
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    setViewport(1024, 800)
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    expect(observed).toEqual([component.find('dialog').element])
    setViewport(1024, 1200)
    for (const callback of callbacks) callback([], {} as ResizeObserver)
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('526px')
  })

  it('clamps to safe-area insets and visual viewport offsets', async () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    vi.stubGlobal('getComputedStyle', (element: Element, pseudoElt?: string | null) => {
      const html = element as HTMLElement
      if (
        html.getAttribute('aria-hidden') === 'true' &&
        html.style.position === 'fixed' &&
        html.style.pointerEvents === 'none'
      ) {
        return {
          paddingTop: '30px',
          paddingRight: '20px',
          paddingBottom: '40px',
          paddingLeft: '10px',
        } as CSSStyleDeclaration
      }
      return originalGetComputedStyle(element, pseudoElt)
    })
    setViewport(1024, 800)
    const visual = stubVisualViewport({ left: 0, top: 0, width: 1024, height: 800 })
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-x')).toBe('672px')
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 250, right: 300 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-x')).toBe('22px')
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    stubDialogSize(component, 320, 200)
    setViewport(1024, 420)
    visual.update({ height: 420 })
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 190, bottom: 210, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('168px')
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 240, bottom: 260, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('42px')
  })

  it('detaches viewport listeners and the resize observer when the menu closes', async () => {
    setViewport(1024, 800)
    const visual = stubVisualViewport({ width: 1024, height: 800 })
    const callbacks: ResizeObserverCallback[] = []
    const disconnectSpy = vi.fn()
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect = disconnectSpy
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const windowAdded = vi.spyOn(window, 'addEventListener')
    const windowRemoved = vi.spyOn(window, 'removeEventListener')
    const visualAdded = vi.spyOn(visual.viewport, 'addEventListener')
    const visualRemoved = vi.spyOn(visual.viewport, 'removeEventListener')
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    expect(dialogStyle(component, '--menu-y')).toBe('94px')
    const resizeHandler = listenerAdded(windowAdded.mock.calls, 'resize')
    const orientationHandler = listenerAdded(windowAdded.mock.calls, 'orientationchange')
    const visualResizeHandler = listenerAdded(visualAdded.mock.calls, 'resize')
    const visualScrollHandler = listenerAdded(visualAdded.mock.calls, 'scroll')
    expect(resizeHandler).toBeTypeOf('function')
    expect(orientationHandler).toBeTypeOf('function')
    expect(visualResizeHandler).toBeTypeOf('function')
    expect(visualScrollHandler).toBeTypeOf('function')
    closeTrackMenu()
    await flushPromises()
    expect(windowRemoved).toHaveBeenCalledWith('resize', resizeHandler)
    expect(windowRemoved).toHaveBeenCalledWith('orientationchange', orientationHandler)
    expect(visualRemoved).toHaveBeenCalledWith('resize', visualResizeHandler)
    expect(visualRemoved).toHaveBeenCalledWith('scroll', visualScrollHandler)
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    const dialog = component.find('dialog').element as HTMLElement
    const closedX = dialog.style.getPropertyValue('--menu-x')
    const closedY = dialog.style.getPropertyValue('--menu-y')
    setViewport(1024, 1200)
    visual.update({ left: 50, top: 100, width: 500, height: 400 })
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('orientationchange'))
    visual.viewport.dispatchEvent(new Event('resize'))
    visual.viewport.dispatchEvent(new Event('scroll'))
    for (const callback of callbacks) callback([], {} as ResizeObserver)
    await flushPromises()
    expect(dialog.style.getPropertyValue('--menu-x')).toBe(closedX)
    expect(dialog.style.getPropertyValue('--menu-y')).toBe(closedY)
  })

  it('detaches viewport listeners and the resize observer on unmount', async () => {
    setViewport(1024, 800)
    const visual = stubVisualViewport({ width: 1024, height: 800 })
    const callbacks: ResizeObserverCallback[] = []
    const disconnectSpy = vi.fn()
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect = disconnectSpy
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const windowAdded = vi.spyOn(window, 'addEventListener')
    const windowRemoved = vi.spyOn(window, 'removeEventListener')
    const visualAdded = vi.spyOn(visual.viewport, 'addEventListener')
    const visualRemoved = vi.spyOn(visual.viewport, 'removeEventListener')
    const component = await mountMenu()
    stubDialogSize(component, 320, 400)
    openTrackMenu(
      track('/Music/Album/Song.wav'),
      null,
      anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }),
      null,
    )
    await flushPromises()
    const resizeHandler = listenerAdded(windowAdded.mock.calls, 'resize')
    const orientationHandler = listenerAdded(windowAdded.mock.calls, 'orientationchange')
    const visualResizeHandler = listenerAdded(visualAdded.mock.calls, 'resize')
    const visualScrollHandler = listenerAdded(visualAdded.mock.calls, 'scroll')
    const dialog = component.find('dialog').element as HTMLElement
    const openY = dialog.style.getPropertyValue('--menu-y')
    wrapper = null
    component.unmount()
    expect(windowRemoved).toHaveBeenCalledWith('resize', resizeHandler)
    expect(windowRemoved).toHaveBeenCalledWith('orientationchange', orientationHandler)
    expect(visualRemoved).toHaveBeenCalledWith('resize', visualResizeHandler)
    expect(visualRemoved).toHaveBeenCalledWith('scroll', visualScrollHandler)
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    setViewport(1024, 1200)
    visual.update({ left: 50, top: 100, width: 500, height: 400 })
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('orientationchange'))
    visual.viewport.dispatchEvent(new Event('resize'))
    visual.viewport.dispatchEvent(new Event('scroll'))
    for (const callback of callbacks) callback([], {} as ResizeObserver)
    await flushPromises()
    expect(dialog.style.getPropertyValue('--menu-y')).toBe(openY)
  })

  it('scrolls the edit artist and album form inside the fixed header', async () => {
    const component = await mountMenu()
    await openMenu(component, track('/Music/Album/Song.wav'))
    await menuItem(component, 'Edit artist / album')?.trigger('click')
    await flushPromises()
    const dialog = component.find('dialog')
    const header = dialog.find('div')
    const form = dialog.find('form')
    expect(dialog.find('[role="menu"]').exists()).toBe(false)
    expect(form.exists()).toBe(true)
    expect(form.classes()).toEqual(expect.arrayContaining(['track-menu__scroll', 'min-h-0', 'flex-1']))
    expect(form.findAll('input[type="text"]')).toHaveLength(2)
    expect(header.classes()).toContain('shrink-0')
    expect(header.classes()).not.toContain('track-menu__scroll')
    expect(form.element.contains(header.element)).toBe(false)
    expect(form.element.previousElementSibling).toBe(header.element)
    const style = menuScopedStyle()
    expect(style).toMatch(/\.track-menu\[open\]\s*\{[^}]*display:\s*flex/)
    expect(style).toMatch(/\.track-menu\[open\]\s*\{[^}]*overflow:\s*hidden/)
    expect(style).toMatch(/\.track-menu__scroll\s*\{[^}]*overflow-y:\s*auto/)
    expect(style).toMatch(/\.track-menu__scroll\s*\{[^}]*overscroll-behavior:\s*contain/)
  })
})
