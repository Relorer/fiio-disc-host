// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import HostFileManager from '../../../src/views/HostFileManager.vue'
import HostFileTab from '../../../src/views/HostFileTab.vue'
import { refreshCardAfterChange } from '../../../src/stores/hostState'
import { invalidateHostFolders } from '../../../src/stores/hostFolders'
import { getManifest } from '../../../src/stores/manifestStore'
import type { ManifestEntry } from '../../../src/cardmode/scan'
import {
  clearHostDragPaths,
  encodeHostDrag,
  HOST_DRAG_MIME,
  rememberHostDragPaths,
  sharedHostDragPaths,
} from '../../../src/domain/hostFiles'

function makeTransfer(types: string[] = []) {
  const store = new Map<string, string>()
  const transfer = {
    types: [...types],
    dropEffect: 'none',
    effectAllowed: 'none',
    setData(type: string, value: string) {
      store.set(type, value)
      if (!transfer.types.includes(type)) transfer.types.push(type)
    },
    getData(type: string) {
      return store.get(type) ?? ''
    },
  }
  return transfer
}

function fireDrag(target: Element, type: string, transfer: unknown, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  target.dispatchEvent(event)
  return event
}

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

const platformDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'platform')

function setPlatform(value: string): void {
  Object.defineProperty(window.navigator, 'platform', { value, configurable: true })
}

function fireKey(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function clickBlank(list: HTMLElement): void {
  list.dispatchEvent(pointerEvent('pointerdown', 10, 10))
  window.dispatchEvent(pointerEvent('pointerup', 10, 10))
}

function selectedIn(root: ParentNode): string[] {
  const tabs = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="host-file-tab"]')).filter(
    (tab) => tab.style.display !== 'none',
  )
  const scopes: ParentNode[] = tabs.length ? tabs : [root]
  return scopes.flatMap((scope) =>
    Array.from(scope.querySelectorAll('[role="option"][aria-selected="true"]')).map(
      (row) => row.getAttribute('data-path') ?? '',
    ),
  )
}

afterEach(() => {
  invalidateHostFolders([], ['/'])
  clearHostDragPaths()
  setPlatform(typeof platformDescriptor?.value === 'string' ? platformDescriptor.value : '')
  if (platformDescriptor) Object.defineProperty(window.navigator, 'platform', platformDescriptor)
  else Reflect.deleteProperty(window.navigator, 'platform')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const PANE_RECT = { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }

function pointerEvent(type: string, x: number, y: number, pointerId = 1, pointerType = 'mouse'): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })
  Object.defineProperty(event, 'pointerId', { value: pointerId })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  Object.defineProperty(event, 'isPrimary', { value: true })
  return event
}

function mountAttached() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const wrapper = mount(HostFileManager, { attachTo: host })
  return {
    wrapper,
    cleanup: () => {
      wrapper.unmount()
      host.remove()
    },
  }
}

async function beginTabDrag(tab: HTMLElement, pane: HTMLElement, x: number, y: number) {
  pane.getBoundingClientRect = () => PANE_RECT
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(pane)
  tab.dispatchEvent(pointerEvent('pointerdown', 10, 10))
  window.dispatchEvent(pointerEvent('pointermove', x, y))
  await flushPromises()
  return {
    async drop() {
      window.dispatchEvent(pointerEvent('pointerup', x, y))
      await flushPromises()
      hit.mockRestore()
    },
  }
}

it('keeps folder, filter, sort and tabs per pane without fixed layout buttons', async () => {
  vi.stubGlobal('fetch', makeFetch())
  const wrapper = mount(HostFileManager)
  try {
    await flushPromises()
    const tab = wrapper.getComponent(HostFileTab)
    const filter = tab.get('input[type="search"]')
    await filter.setValue('Album')
    expect(wrapper.findAll('[role="option"]').map((row) => row.attributes('data-path'))).toEqual(['/Album'])
    await filter.setValue('')

    await wrapper.get('[data-path="/Album"]').trigger('dblclick')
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

    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('single')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-pane-count')).toBe('1')
    expect(wrapper.find('[data-testid="host-one-pane"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="host-two-panes"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="host-split-side"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="host-split-stacked"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="host-pane-active"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="host-pane-header"]').text()).not.toContain('Pane')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('style')).toContain('--host-workspace-height')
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

it('drags tabs to edges and center, preserves mounted state and collapses empty branches', async () => {
  const albumEntries = Array.from({ length: 40 }, (_, index) =>
    entry(`song-${index}.flac`, false, `/Album/song-${index}.flac`),
  )
  vi.stubGlobal(
    'fetch',
    makeFetch((url) => (url === '/files/Album/?list=1' ? jsonResponse(albumEntries) : undefined)),
  )
  const { wrapper, cleanup } = mountAttached()
  try {
    await flushPromises()
    await wrapper.get('[data-testid="host-pane-1"] [data-path="/Album"]').trigger('dblclick')
    await flushPromises()
    const richTab = wrapper.get('[data-testid="host-pane-1"] [data-testid="host-file-tab"]').element as HTMLElement
    const filter = richTab.querySelector('input[type="search"]') as HTMLInputElement
    filter.value = 'song'
    filter.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    const list = richTab.querySelector('[role="listbox"]') as HTMLElement
    list.scrollTop = 120
    list.dispatchEvent(new Event('scroll'))
    await flushPromises()

    await wrapper.get('[data-testid="host-pane-1"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    expect(filter.value).toBe('song')
    expect(list.scrollTop).toBe(120)

    const pane1 = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    const sourceBody = pane1.querySelector('[data-host-pane-body="pane-1"]') as HTMLElement
    const otherTab = Array.from(pane1.querySelectorAll<HTMLElement>('[data-testid="host-file-tab"]')).find(
      (element) => element !== richTab,
    )
    if (!otherTab) throw new Error('Missing second tab DOM')
    const albumTab = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]').find((tab) => tab.text() === 'Album')
    if (!albumTab) throw new Error('Missing Album tab')
    const albumTabId = albumTab.attributes('data-tab-id')
    const ownEdge = await beginTabDrag(albumTab.element as HTMLElement, pane1, 195, 100)
    expect(wrapper.get('[data-testid="host-drop-preview"]').attributes('data-zone')).toBe('right')
    expect(wrapper.get('[data-testid="host-tab-ghost"]').text()).toContain('Album')
    await ownEdge.drop()

    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-pane-count')).toBe('2')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('side')
    const splitPane1 = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    expect(wrapper.get('[data-testid="host-pane-1"]').find('[data-testid="host-pane-active"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="host-pane-1"]').classes()).not.toContain('ring-accent')
    expect(wrapper.get('[data-testid="host-pane-1"]').get('[data-testid="host-pane-header"]').text()).not.toContain(
      'Pane 1',
    )
    const splitPane2 = wrapper.get('[data-testid="host-pane-2"]').element as HTMLElement
    expect(splitPane1).toBe(pane1)
    expect(document.contains(splitPane1)).toBe(true)
    expect(document.contains(splitPane2)).toBe(true)
    expect(wrapper.get('[data-testid="host-pane-1"] [data-host-pane-body="pane-1"]').element).toBe(sourceBody)
    expect(sourceBody.contains(otherTab)).toBe(true)
    expect(sourceBody.contains(richTab)).toBe(false)
    const destinationBody = splitPane2.querySelector('[data-host-pane-body="pane-2"]') as HTMLElement
    expect(document.contains(destinationBody)).toBe(true)
    expect(destinationBody.contains(richTab)).toBe(true)
    expect(richTab.isConnected).toBe(true)
    expect(filter.value).toBe('song')
    expect(list.scrollTop).toBe(120)
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe(albumTabId)
    const divider = wrapper.get('[data-testid="host-split-divider-split-1"]')
    expect(divider.attributes('role')).toBe('separator')
    expect(divider.attributes('aria-orientation')).toBe('vertical')
    expect(divider.attributes('aria-valuenow')).toBe('50')

    const pane2Tab = wrapper.get('[data-testid="host-pane-2"] [role="tab"]')
    const merge = await beginTabDrag(pane2Tab.element as HTMLElement, splitPane1, 100, 100)
    expect(wrapper.get('[data-testid="host-drop-preview"]').attributes('data-zone')).toBe('center')
    await merge.drop()

    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-pane-count')).toBe('1')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('single')
    expect(wrapper.find('[data-testid="host-pane-2"]').exists()).toBe(false)
    const mergedPane = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    expect(mergedPane).toBe(pane1)
    expect(wrapper.get('[data-testid="host-pane-1"] [data-host-pane-body="pane-1"]').element).toBe(sourceBody)
    expect(sourceBody.contains(richTab)).toBe(true)
    expect(sourceBody.contains(otherTab)).toBe(true)
    expect(document.contains(destinationBody)).toBe(false)
    expect(filter.value).toBe('song')
    expect(list.scrollTop).toBe(120)
    expect(document.querySelector('[data-host-pane-body="pane-2"]')).toBeNull()

    const sdTab = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]').find((tab) => tab.text() === 'SD Card')
    if (!sdTab) throw new Error('Missing SD Card tab')
    const bottomSplit = await beginTabDrag(sdTab.element as HTMLElement, mergedPane, 100, 195)
    expect(wrapper.get('[data-testid="host-drop-preview"]').attributes('data-zone')).toBe('bottom')
    await bottomSplit.drop()
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-pane-count')).toBe('2')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('stacked')
    const secondPane = wrapper
      .findAll('section[data-testid^="host-pane-"]')
      .find((pane) => pane.attributes('data-testid') !== 'host-pane-1')
    if (!secondPane) throw new Error('Missing second pane')
    await secondPane.get('button[aria-label="Close tab"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-pane-count')).toBe('1')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('single')
    const finalPane = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    expect(finalPane).toBe(pane1)
    expect(wrapper.get('[data-testid="host-pane-1"] [data-host-pane-body="pane-1"]').element).toBe(sourceBody)
    expect(sourceBody.contains(richTab)).toBe(true)
    expect(filter.value).toBe('song')
    expect(list.scrollTop).toBe(120)
  } finally {
    cleanup()
  }
})

it('builds nested splits and resizes dividers by keyboard and pointer', async () => {
  vi.stubGlobal('fetch', makeFetch())
  const { wrapper, cleanup } = mountAttached()
  try {
    await flushPromises()
    await wrapper.get('[data-testid="host-pane-1"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    const pane1 = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    const tabs = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]')
    const newTab = tabs[1]
    if (!newTab) throw new Error('Missing new tab')
    const bottom = await beginTabDrag(newTab.element as HTMLElement, pane1, 100, 195)
    await bottom.drop()
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('stacked')
    await wrapper.get('[data-testid="host-pane-2"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    const pane2 = wrapper.get('[data-testid="host-pane-2"]').element as HTMLElement
    const pane2Tabs = wrapper.findAll('[data-testid="host-pane-2"] [role="tab"]')
    const pane2New = pane2Tabs[1]
    if (!pane2New) throw new Error('Missing pane two tab')
    const side = await beginTabDrag(pane2New.element as HTMLElement, pane2, 195, 100)
    await side.drop()
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-pane-count')).toBe('3')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-layout-min-width')).toBe('572')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-layout-min-height')).toBe('692')
    expect(wrapper.find('[data-testid="host-layout"]').exists()).toBe(true)
    expect(wrapper.get('[data-split-id="split-1"]').attributes('data-axis')).toBe('column')
    expect(wrapper.get('[data-split-id="split-2"]').attributes('data-axis')).toBe('row')
    expect(wrapper.find('[data-testid="host-pane-3"]').exists()).toBe(true)

    const stage = wrapper.get('[data-testid="host-split-stage"]')
    stage.element.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 800,
      height: 800,
      right: 800,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    window.dispatchEvent(new Event('resize'))
    await flushPromises()

    const fixedLayoutHeight = wrapper.get('[data-testid="host-panes"]').attributes('data-layout-min-height')
    const rootDivider = wrapper.get('[data-testid="host-split-divider-split-1"]')
    expect(rootDivider.attributes('aria-orientation')).toBe('horizontal')
    expect(rootDivider.attributes('aria-label')).toBe('Resize panes')
    expect(rootDivider.attributes('aria-valuemin')).toBe('36')
    expect(rootDivider.attributes('aria-valuemax')).toBe('64')
    await rootDivider.trigger('keydown', { key: 'ArrowDown' })
    expect(rootDivider.attributes('aria-valuenow')).toBe('55')
    await rootDivider.trigger('keydown', { key: 'Home' })
    expect(rootDivider.attributes('aria-valuenow')).toBe('36')
    await rootDivider.trigger('keydown', { key: 'End' })
    expect(rootDivider.attributes('aria-valuenow')).toBe('64')
    await rootDivider.trigger('dblclick')
    expect(rootDivider.attributes('aria-valuenow')).toBe('50')

    rootDivider.element.dispatchEvent(pointerEvent('pointerdown', 100, 300, 3, 'touch'))
    window.dispatchEvent(pointerEvent('pointermove', 100, 380, 3, 'touch'))
    await flushPromises()
    expect(rootDivider.attributes('aria-valuenow')).toBe('60')
    window.dispatchEvent(pointerEvent('pointermove', 100, 497, 3, 'touch'))
    await flushPromises()
    expect(rootDivider.attributes('aria-valuenow')).toBe('64')
    window.dispatchEvent(pointerEvent('pointerup', 100, 497, 3, 'touch'))
    await flushPromises()
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-layout-min-height')).toBe(fixedLayoutHeight)

    const nestedDivider = wrapper.get('[data-testid="host-split-divider-split-2"]')
    expect(nestedDivider.attributes('aria-orientation')).toBe('vertical')
    expect(nestedDivider.attributes('aria-valuemin')).toBe('36')
    expect(nestedDivider.attributes('aria-valuemax')).toBe('64')
    await nestedDivider.trigger('keydown', { key: 'ArrowRight' })
    expect(nestedDivider.attributes('aria-valuenow')).toBe('55')
  } finally {
    cleanup()
  }
})

it('previews and creates the stacked split when narrow screens drop on left or right edges', async () => {
  vi.stubGlobal('fetch', makeFetch())
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true,
    media: '(max-width: 700px)',
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })
  const { wrapper, cleanup } = mountAttached()
  try {
    await flushPromises()
    await wrapper.get('[data-testid="host-pane-1"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    const pane1 = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    const albumTab = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]').find((tab) => tab.text() === 'SD Card')
    if (!albumTab) throw new Error('Missing new tab')
    const drag = await beginTabDrag(albumTab.element as HTMLElement, pane1, 195, 100)
    expect(wrapper.get('[data-testid="host-drop-preview"]').attributes('data-zone')).toBe('bottom')
    await drag.drop()
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-split')).toBe('stacked')
    expect(wrapper.get('[data-testid="host-panes"]').attributes('data-pane-count')).toBe('2')
  } finally {
    cleanup()
  }
})

it('shows tab header drop feedback and blocks invalid drops without alerts', async () => {
  const fetchMock = makeFetch()
  vi.stubGlobal('fetch', fetchMock)
  const wrapper = mount(HostFileManager)
  try {
    await flushPromises()
    await wrapper.get('[data-path="/Album"]').trigger('dblclick')
    await flushPromises()
    await wrapper.get('[data-testid="host-pane-1"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    const tabs = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]')
    const rootTab = tabs.find((tab) => tab.text() === 'SD Card')
    const albumTab = tabs.find((tab) => tab.text() === 'Album')
    if (!rootTab || !albumTab) throw new Error('Missing tabs')
    const rootTabBox = rootTab.element.parentElement as HTMLElement
    const albumTabBox = albumTab.element.parentElement as HTMLElement

    rememberHostDragPaths(['/Empty'])
    const invalidTransfer = makeTransfer([HOST_DRAG_MIME])
    const invalidOver = fireDrag(rootTabBox, 'dragover', invalidTransfer)
    await nextTick()
    expect(invalidOver.defaultPrevented).toBe(true)
    expect(invalidTransfer.dropEffect).toBe('none')
    expect(rootTabBox.getAttribute('data-drop-state')).toBe('invalid')
    expect(rootTabBox.className).toContain('cursor-not-allowed')
    expect(rootTabBox.querySelector('[data-drop-icon]')?.getAttribute('data-drop-icon')).toBe('ban')

    const invalidDrop = makeTransfer([HOST_DRAG_MIME])
    invalidDrop.setData(HOST_DRAG_MIME, encodeHostDrag(['/Empty']))
    fireDrag(rootTabBox, 'drop', invalidDrop)
    await nextTick()
    await flushPromises()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'MOVE' || init?.method === 'COPY')).toBe(false)
    expect(wrapper.find('[data-testid="host-error"]').exists()).toBe(false)
    expect(rootTabBox.getAttribute('data-drop-state')).toBeNull()
    expect(sharedHostDragPaths()).toEqual([])

    rememberHostDragPaths(['/Empty'])
    const validTransfer = makeTransfer([HOST_DRAG_MIME])
    fireDrag(albumTabBox, 'dragover', validTransfer)
    await nextTick()
    expect(validTransfer.dropEffect).toBe('move')
    expect(albumTabBox.getAttribute('data-drop-state')).toBe('valid')
    expect(albumTabBox.className).toContain('ring-accent')
    expect(albumTabBox.querySelector('[data-drop-icon]')?.getAttribute('data-drop-icon')).toBe('check')

    const copyTransfer = makeTransfer([HOST_DRAG_MIME])
    fireDrag(albumTabBox, 'dragover', copyTransfer, { ctrlKey: true })
    await nextTick()
    expect(copyTransfer.dropEffect).toBe('copy')

    const validDrop = makeTransfer([HOST_DRAG_MIME])
    validDrop.setData(HOST_DRAG_MIME, encodeHostDrag(['/Empty']))
    fireDrag(albumTabBox, 'drop', validDrop)
    await nextTick()
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/files/Empty', {
      method: 'MOVE',
      headers: { Destination: '/files/Album/Empty', Overwrite: 'F' },
      cache: 'no-store',
    })
    expect(albumTabBox.getAttribute('data-drop-state')).toBeNull()
    expect(sharedHostDragPaths()).toEqual([])

    rememberHostDragPaths(['/Empty'])
    const externalTransfer = makeTransfer(['Files'])
    fireDrag(albumTabBox, 'dragover', externalTransfer)
    await nextTick()
    expect(externalTransfer.dropEffect).toBe('copy')
    expect(albumTabBox.getAttribute('data-drop-state')).toBe('valid')

    fireDrag(wrapper.get('[data-testid="host-file-manager"]').element, 'dragend', makeTransfer())
    await nextTick()
    expect(albumTabBox.getAttribute('data-drop-state')).toBeNull()
    expect(sharedHostDragPaths()).toEqual([])
  } finally {
    wrapper.unmount()
  }
})

it('selects all matching entries with implicit focus, platform modifiers, KeyA and native field guards', async () => {
  vi.stubGlobal('fetch', makeFetch())
  setPlatform('Linux x86_64')
  const { wrapper, cleanup } = mountAttached()
  try {
    await flushPromises()
    const pane = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    const list = pane.querySelector<HTMLElement>('[role="listbox"]')
    if (!list) throw new Error('Missing listbox')
    clickBlank(list)
    await nextTick()
    expect(document.activeElement).toBe(list)
    const ctrlA = fireKey(list, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(ctrlA.defaultPrevented).toBe(true)
    expect(selectedIn(pane)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])
    const repeated = fireKey(list, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(repeated.defaultPrevented).toBe(true)
    expect(selectedIn(pane)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])

    fireKey(list, { key: 'Escape' })
    await nextTick()
    expect(selectedIn(pane)).toEqual([])

    const search = pane.querySelector<HTMLInputElement>('input[type="search"]')
    if (!search) throw new Error('Missing search field')
    const nativeSelect = fireKey(search, { key: 'a', code: 'KeyA', ctrlKey: true })
    expect(nativeSelect.defaultPrevented).toBe(false)
    expect(selectedIn(pane)).toEqual([])

    const tab = wrapper.getComponent(HostFileTab)
    await tab.get('input[type="search"]').setValue('note')
    await flushPromises()
    clickBlank(list)
    await nextTick()
    const filtered = fireKey(list, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(filtered.defaultPrevented).toBe(true)
    expect(selectedIn(pane)).toEqual(['/notes.txt'])
    fireKey(list, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(selectedIn(pane)).toEqual(['/notes.txt'])

    await tab.get('input[type="search"]').setValue('')
    await flushPromises()
    fireKey(list, { key: 'Escape' })
    await nextTick()

    setPlatform('MacIntel')
    clickBlank(list)
    await nextTick()
    const wrongModifier = fireKey(list, { key: 'a', code: 'KeyA', ctrlKey: true })
    expect(wrongModifier.defaultPrevented).toBe(false)
    expect(selectedIn(pane)).toEqual([])
    const cmdRussian = fireKey(list, { key: 'ф', code: 'KeyA', metaKey: true })
    await nextTick()
    expect(cmdRussian.defaultPrevented).toBe(true)
    expect(selectedIn(pane)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])

    // A detached (inactive/hidden) workspace does not capture Ctrl/Cmd+A.
    fireKey(list, { key: 'Escape' })
    await nextTick()
    const host = (wrapper.element as HTMLElement).parentElement
    host?.remove()
    const inactive = fireKey(window, { key: 'a', code: 'KeyA', metaKey: true })
    expect(inactive.defaultPrevented).toBe(false)
    expect(selectedIn(pane)).toEqual([])
  } finally {
    cleanup()
  }
})

it('keeps selection independent across panes and guards open dialogs', async () => {
  vi.stubGlobal('fetch', makeFetch())
  setPlatform('Linux x86_64')
  const { wrapper, cleanup } = mountAttached()
  try {
    await flushPromises()
    await wrapper.get('[data-testid="host-pane-1"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    const pane1 = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    const newTab = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]')[1]
    if (!newTab) throw new Error('Missing new tab')
    const split = await beginTabDrag(newTab.element as HTMLElement, pane1, 195, 100)
    await split.drop()
    await flushPromises()
    const pane2 = wrapper.get('[data-testid="host-pane-2"]').element as HTMLElement
    const list1 = pane1.querySelector<HTMLElement>('[role="listbox"]')
    const list2 = pane2.querySelector<HTMLElement>('[role="listbox"]')
    if (!list1 || !list2) throw new Error('Missing pane listboxes')

    clickBlank(list1)
    await nextTick()
    fireKey(list1, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(selectedIn(pane1)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])
    expect(selectedIn(pane2)).toEqual([])

    clickBlank(list2)
    await nextTick()
    expect(document.activeElement).toBe(list2)
    fireKey(list2, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(selectedIn(pane2)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])
    expect(selectedIn(pane1)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])

    // Leaving a search field by clicking blank space restores file selection.
    const search2 = pane2.querySelector<HTMLInputElement>('input[type="search"]')
    if (!search2) throw new Error('Missing search field')
    search2.focus()
    const native = fireKey(search2, { key: 'a', code: 'KeyA', ctrlKey: true })
    expect(native.defaultPrevented).toBe(false)
    clickBlank(list1)
    await nextTick()
    expect(document.activeElement).toBe(list1)
    expect(selectedIn(pane1)).toEqual([])
    fireKey(list1, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(selectedIn(pane1)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])
    expect(selectedIn(pane2)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])

    fireKey(list1, { key: 'Escape' })
    await nextTick()
    expect(selectedIn(pane1)).toEqual([])
    await wrapper.get('[data-testid="host-new-folder"]').trigger('click')
    await nextTick()
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
    if (!dialog) throw new Error('Missing dialog')
    const blocked = fireKey(dialog, { key: 'a', code: 'KeyA', ctrlKey: true })
    expect(blocked.defaultPrevented).toBe(false)
    expect(selectedIn(pane1)).toEqual([])
    expect(selectedIn(pane2)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])
  } finally {
    cleanup()
  }
})

it('follows the active tab for select-all and retains each tab selection', async () => {
  vi.stubGlobal('fetch', makeFetch())
  setPlatform('Linux x86_64')
  const { wrapper, cleanup } = mountAttached()
  try {
    await flushPromises()
    const pane = wrapper.get('[data-testid="host-pane-1"]').element as HTMLElement
    await wrapper.get('[data-path="/Album"]').trigger('dblclick')
    await flushPromises()
    expect(pane.textContent).toContain('song.flac')
    await wrapper.get('[data-testid="host-pane-1"] [data-testid="host-new-tab"]').trigger('click')
    await flushPromises()
    const rootList = pane.querySelector<HTMLElement>('[role="listbox"]')
    if (!rootList) throw new Error('Missing root listbox')
    clickBlank(rootList)
    await nextTick()
    fireKey(rootList, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(selectedIn(pane)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])

    const albumTab = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]').find((tab) => tab.text() === 'Album')
    if (!albumTab) throw new Error('Missing Album tab')
    await albumTab.trigger('click')
    await flushPromises()
    const albumList = pane.querySelector<HTMLElement>('[role="listbox"]')
    if (!albumList) throw new Error('Missing Album listbox')
    clickBlank(albumList)
    await nextTick()
    fireKey(albumList, { key: 'a', code: 'KeyA', ctrlKey: true })
    await nextTick()
    expect(selectedIn(pane)).toEqual(['/Album/song.flac'])

    const rootTab = wrapper.findAll('[data-testid="host-pane-1"] [role="tab"]').find((tab) => tab.text() === 'SD Card')
    if (!rootTab) throw new Error('Missing root tab')
    await rootTab.trigger('click')
    await flushPromises()
    expect(selectedIn(pane)).toEqual(['/Album', '/Empty', '/image.png', '/notes.txt'])
  } finally {
    cleanup()
  }
})
