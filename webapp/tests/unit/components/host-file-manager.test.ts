// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import HostFileManager from '../../../src/views/HostFileManager.vue'
import HostFileTab from '../../../src/views/HostFileTab.vue'
import { refreshCardAfterChange } from '../../../src/stores/hostState'
import { invalidateHostFolders } from '../../../src/stores/hostFolders'
import { getManifest } from '../../../src/stores/manifestStore'
import type { ManifestEntry } from '../../../src/cardmode/scan'

vi.mock('../../../src/stores/hostState', () => ({
  refreshCardAfterChange: vi.fn(() => Promise.resolve()),
  uploadFilesToCard: vi.fn(),
}))
vi.mock('../../../src/stores/manifestStore', () => ({
  manifestSnapshot: { value: null, __v_isRef: true },
  getManifest: vi.fn(() => Promise.resolve(null)),
}))

const entry = (name: string, isDir = false, path = `/${name}`): ManifestEntry => ({
  name,
  path,
  is_dir: isDir ? 1 : 0,
  size: isDir ? 0 : 5,
  mtime: 100,
})

const rootEntries = [entry('Album', true), entry('Empty', true), entry('image.png'), entry('notes.txt')]

function jsonResponse(entries: readonly ManifestEntry[], status = 200): Response {
  return new Response(JSON.stringify({ entries }), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeFetch(overrides?: (url: string, init?: RequestInit) => Response | undefined) {
  return vi.fn((url: string, init?: RequestInit) => {
    const custom = overrides?.(url, init)
    if (custom) return Promise.resolve(custom)
    if (init?.method && init.method !== 'GET') return Promise.resolve(new Response(null, { status: 204 }))
    if (url === '/files/?list=1') return Promise.resolve(jsonResponse(rootEntries))
    if (url === '/files/Album/?list=1') {
      return Promise.resolve(jsonResponse([entry('song.flac', false, '/Album/song.flac')]))
    }
    return Promise.resolve(jsonResponse([]))
  })
}

const buttonByText = (wrapper: VueWrapper, label: string, selector = 'button') => {
  const match = wrapper.findAll(selector).find((button) => button.text() === label)
  if (!match) throw new Error('Missing button ' + label)
  return match
}

afterEach(() => {
  invalidateHostFolders([], ['/'])
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('keeps folder, filter, sort and tabs per pane and switches both split directions', async () => {
  vi.stubGlobal('fetch', makeFetch())
  const wrapper = mount(HostFileManager, { global: { stubs: { teleport: true } } })
  try {
    await flushPromises()
    const tab = wrapper.getComponent(HostFileTab)
    const filter = tab.get('input[type="search"]')
    await filter.setValue('Album')
    expect(wrapper.findAll('[role="option"]').map((row) => row.attributes('data-path'))).toEqual(['/Album'])
    await filter.setValue('')

    await wrapper.get('[data-path="/Album"] button[aria-label="Open folder Album"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('song.flac')

    await wrapper.get('[data-testid="host-pane-1"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    const tabs = wrapper.get('[data-testid="host-pane-1"]').findAll('[role="tab"]')
    expect(tabs).toHaveLength(2)
    expect(tabs[0]?.text()).toBe('Album')
    expect(tabs[1]?.text()).toBe('SD Card')
    expect(tabs[0]?.attributes('aria-selected')).toBe('false')
    expect(tabs[1]?.attributes('aria-selected')).toBe('true')
    await tabs[0]?.trigger('click')
    await flushPromises()
    expect(tabs[0]?.attributes('aria-selected')).toBe('true')
    expect(wrapper.text()).toContain('song.flac')

    await wrapper.get('[data-testid="host-two-panes"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('side')
    expect(wrapper.get('[data-testid="host-pane-2"]').attributes('data-active')).toBe('false')
    await wrapper.get('[data-testid="host-pane-2"]').trigger('pointerdown')
    expect(wrapper.get('[data-testid="host-pane-2"]').attributes('data-active')).toBe('true')
    expect(wrapper.get('[data-testid="host-pane-1"]').attributes('data-active')).toBe('false')
    await wrapper.get('[data-testid="host-split-stacked"]').trigger('click')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('stacked')
    await wrapper.get('[data-testid="host-split-side"]').trigger('click')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('side')
    await wrapper.get('[data-testid="host-one-pane"]').trigger('click')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('single')
  } finally {
    wrapper.unmount()
  }
})

it('creates folders/files, renames with MOVE and confirms recursive deletion', async () => {
  const fetchMock = makeFetch((url, init) => {
    if (init?.method === 'MOVE' && url === '/files/notes.txt') return new Response(null, { status: 201 })
    if (init?.method === 'DELETE' && url === '/files/Album') return new Response(null, { status: 204 })
    return undefined
  })
  vi.stubGlobal('fetch', fetchMock)
  const wrapper = mount(HostFileManager, { global: { stubs: { teleport: true } } })
  try {
    await flushPromises()

    await wrapper.get('[data-testid="host-new-folder"]').trigger('click')
    await wrapper.get('[role="dialog"] input').setValue('New folder')
    await wrapper.get('[role="dialog"] form').trigger('submit')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/files/New%20folder', { method: 'MKCOL', cache: 'no-store' })
    expect(refreshCardAfterChange).toHaveBeenCalledWith(new Set(['/New folder']), new Map())
    expect(wrapper.text()).toContain('Created folder')

    await wrapper.get('[data-testid="host-new-file"]').trigger('click')
    await wrapper.get('[role="dialog"] input').setValue('new.txt')
    await wrapper.get('[role="dialog"] form').trigger('submit')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/files/new.txt', {
      method: 'PUT',
      headers: { 'If-None-Match': '*', 'Content-Type': 'text/plain; charset=utf-8' },
      body: '',
      cache: 'no-store',
    })

    vi.mocked(refreshCardAfterChange).mockClear()
    await wrapper.get('[data-path="/notes.txt"]').trigger('click')
    await wrapper.get('[data-testid="host-rename"]').trigger('click')
    await wrapper.get('[role="dialog"] input').setValue('renamed.txt')
    await wrapper.get('[role="dialog"] form').trigger('submit')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/files/notes.txt', {
      method: 'MOVE',
      headers: { Destination: '/files/renamed.txt', Overwrite: 'F' },
      cache: 'no-store',
    })
    expect(refreshCardAfterChange).toHaveBeenCalledTimes(1)
    expect(refreshCardAfterChange).toHaveBeenCalledWith(
      new Set(['/notes.txt', '/renamed.txt']),
      new Map([['/notes.txt', '/renamed.txt']]),
    )

    vi.mocked(refreshCardAfterChange).mockClear()
    await wrapper.get('[data-path="/Album"]').trigger('click')
    expect(wrapper.get('[data-testid="host-delete"]').text()).toBe('Delete (1)')
    await wrapper.get('[data-testid="host-delete"]').trigger('click')
    expect(wrapper.text()).toContain('Folders and all their contents will be permanently deleted')
    await buttonByText(wrapper, 'Delete permanently', '[role="alertdialog"] button').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/files/Album', {
      method: 'DELETE',
      headers: { Depth: 'infinity' },
      cache: 'no-store',
    })
    expect(refreshCardAfterChange).toHaveBeenCalledWith(new Set(['/Album']), new Map(), {
      removed: new Set(['/Album']),
    })
    expect(wrapper.text()).toContain('Deleted 1 item')
  } finally {
    wrapper.unmount()
  }
})

it('keeps a conflicting delete selected and reports the conflict', async () => {
  const fetchMock = makeFetch((url, init) => {
    if (init?.method === 'DELETE' && url === '/files/Empty') return new Response(null, { status: 409 })
    return undefined
  })
  vi.stubGlobal('fetch', fetchMock)
  const wrapper = mount(HostFileManager, { global: { stubs: { teleport: true } } })
  try {
    await flushPromises()
    await wrapper.get('[data-path="/Empty"]').trigger('click')
    await wrapper.get('[data-testid="host-delete"]').trigger('click')
    await buttonByText(wrapper, 'Delete permanently', '[role="alertdialog"] button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Empty (already exists)')
    expect(wrapper.get('[data-testid="host-delete"]').text()).toBe('Delete (1)')
    expect(wrapper.get('[data-path="/Empty"]').attributes('aria-selected')).toBe('true')
    expect(refreshCardAfterChange).not.toHaveBeenCalled()
  } finally {
    wrapper.unmount()
  }
})

it('renames with F2 and deletes with Delete while ignoring keys in inputs', async () => {
  vi.stubGlobal('fetch', makeFetch())
  const wrapper = mount(HostFileManager, { global: { stubs: { teleport: true } } })
  try {
    await flushPromises()
    const tab = wrapper.getComponent(HostFileTab)
    await tab.get('input[type="search"]').trigger('keydown', { key: 'Delete' })
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    await wrapper.get('[data-path="/notes.txt"]').trigger('click')
    await wrapper.get('[data-testid="host-file-manager"]').trigger('keydown', { key: 'F2' })
    expect(wrapper.find('[data-testid="host-name-dialog"]').text()).toContain('Rename')
    await buttonByText(wrapper, 'Cancel', '[role="dialog"] button').trigger('click')
    await wrapper.get('[data-testid="host-file-manager"]').trigger('keydown', { key: 'Delete' })
    expect(wrapper.find('[data-testid="host-confirm-dialog"]').exists()).toBe(true)
    await buttonByText(wrapper, 'Cancel', '[role="alertdialog"] button').trigger('click')
    expect(wrapper.find('[data-testid="host-confirm-dialog"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('falls back to the shared manifest on a legacy Host and disables conditional creation', async () => {
  vi.mocked(getManifest).mockResolvedValue({
    root: '/',
    truncated: false,
    entries: [entry('Legacy.txt')],
  })
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method) return Promise.resolve(new Response(null, { status: 204 }))
    return Promise.resolve(new Response('<html>legacy</html>', { headers: { 'Content-Type': 'text/html' } }))
  })
  vi.stubGlobal('fetch', fetchMock)
  const wrapper = mount(HostFileManager, { global: { stubs: { teleport: true } } })
  try {
    await flushPromises()
    expect(wrapper.text()).toContain('Legacy.txt')
    expect(wrapper.text()).toContain('This older player returns only a shared card list')
    expect(wrapper.get('[data-testid="host-new-file"]').attributes('disabled')).toBeDefined()
    expect(fetchMock).toHaveBeenCalledWith('/files/?list=1', { cache: 'no-store', headers: {} })
  } finally {
    wrapper.unmount()
  }
})
