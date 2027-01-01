// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import HostFileTab from '../../../src/views/HostFileTab.vue'
import { ICON_PATHS } from '../../../src/ui/icons'
import { invalidateHostFolders } from '../../../src/stores/hostFolders'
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

const entries: ManifestEntry[] = [
  { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
  { name: 'image.png', path: '/image.png', is_dir: 0, size: 100, mtime: 2 },
  { name: 'notes.txt', path: '/notes.txt', is_dir: 0, size: 50, mtime: 3 },
  { name: 'zebra.txt', path: '/zebra.txt', is_dir: 0, size: 10, mtime: 4 },
]

function jsonResponse(items: readonly ManifestEntry[]): Response {
  return new Response(JSON.stringify({ entries: items }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function mountTab(items: readonly ManifestEntry[] = entries, tabId = 'tab-1') {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url === '/files/?list=1') return Promise.resolve(jsonResponse(items))
      return Promise.resolve(jsonResponse([]))
    }),
  )
  return mount(HostFileTab, { props: { tabId, initialFolder: '/', active: true } })
}

const selectedPaths = (wrapper: ReturnType<typeof mount>) =>
  wrapper
    .findAll('[role="option"]')
    .filter((row) => row.attributes('aria-selected') === 'true')
    .map((row) => row.attributes('data-path'))

afterEach(() => {
  invalidateHostFolders([], ['/'])
  clearHostDragPaths()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('selects all matching files and folders through the exposed action without a Select all button', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0)
    expect(wrapper.find('[data-testid="host-select-all"]').exists()).toBe(false)
    const api = wrapper.vm as unknown as { selectAll(): void }
    api.selectAll()
    await nextTick()
    expect(selectedPaths(wrapper)).toEqual(['/Album', '/image.png', '/notes.txt', '/zebra.txt'])
    api.selectAll()
    await nextTick()
    expect(selectedPaths(wrapper)).toEqual(['/Album', '/image.png', '/notes.txt', '/zebra.txt'])

    await wrapper.get('[data-path="/image.png"]').trigger('click')
    expect(selectedPaths(wrapper)).toEqual(['/image.png'])
  } finally {
    wrapper.unmount()
  }
})

it('keeps click, Shift, Ctrl/Cmd and Space selection on rows without checkboxes', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    const image = wrapper.get('[data-path="/image.png"]')
    await image.trigger('click')
    expect(selectedPaths(wrapper)).toEqual(['/image.png'])

    await wrapper.get('[data-path="/zebra.txt"]').trigger('click', { shiftKey: true })
    expect(selectedPaths(wrapper)).toEqual(['/image.png', '/notes.txt', '/zebra.txt'])

    await wrapper.get('[data-path="/notes.txt"]').trigger('click', { ctrlKey: true })
    expect(selectedPaths(wrapper)).toEqual(['/image.png', '/zebra.txt'])
    await wrapper.get('[data-path="/Album"]').trigger('click', { metaKey: true })
    expect(selectedPaths(wrapper)).toEqual(['/Album', '/image.png', '/zebra.txt'])

    await wrapper.get('[data-path="/Album"]').trigger('keydown', { key: ' ' })
    expect(selectedPaths(wrapper)).toEqual(['/image.png', '/zebra.txt'])
  } finally {
    wrapper.unmount()
  }
})

it('keeps the single-row toolbar compact with expandable search and a sort menu', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    const tab = wrapper.get('[data-testid="host-file-tab"]')
    const toolbar = wrapper.get('[data-testid="host-tab-toolbar"]')
    expect(toolbar.classes()).toContain('flex-nowrap')
    expect(wrapper.find('[data-testid="host-select-all"]').exists()).toBe(false)
    expect(toolbar.find('button[aria-label="Back"]').exists()).toBe(true)
    expect(toolbar.find('button[aria-label="Up"]').exists()).toBe(true)
    expect(toolbar.find('nav[aria-label="Folder path"]').exists()).toBe(true)
    expect(toolbar.find('button[aria-label="Refresh"]').exists()).toBe(true)
    expect(toolbar.find('input[type="search"]').exists()).toBe(true)
    expect(toolbar.find('select[aria-label="Sort by"]').exists()).toBe(true)
    expect(toolbar.find('[data-testid="host-view-grid"]').exists()).toBe(true)
    expect(toolbar.find('[data-testid="host-view-list"]').exists()).toBe(true)
    expect(toolbar.find('[data-testid="host-search-toggle"]').exists()).toBe(true)
    expect(toolbar.find('[data-testid="host-sort-menu"]').exists()).toBe(true)

    await toolbar.get('[data-testid="host-search-toggle"]').trigger('click')
    expect(tab.classes()).toContain('host-search-open')
    const close = toolbar.get('.host-search-close')
    await close.trigger('click')
    await nextTick()
    expect(tab.classes()).not.toContain('host-search-open')

    const sortMenu = toolbar.get('[data-testid="host-sort-menu"]')
    await sortMenu.trigger('click')
    const menu = wrapper.get('[role="menu"]')
    const menuItem = (label: string) => {
      const item = menu.findAll('[role="menuitemradio"]').find((button) => button.text().includes(label))
      if (!item) throw new Error('Missing sort menu item ' + label)
      return item
    }
    expect(menuItem('Name').attributes('aria-checked')).toBe('true')
    await menuItem('Size').trigger('click')
    expect((wrapper.get('select[aria-label="Sort by"]').element as HTMLSelectElement).value).toBe('size')
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)

    await sortMenu.trigger('click')
    await menuItem('Descending').trigger('click')
    expect(sortMenu.attributes('aria-label')).toContain('Descending')
    await sortMenu.trigger('click')
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    await nextTick()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('selects all filtered matches and preserves hidden selections', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    const api = wrapper.vm as unknown as { selectAll(): void }
    await wrapper.get('[data-path="/Album"]').trigger('click')
    await wrapper.get('input[type="search"]').setValue('note')
    await flushPromises()
    api.selectAll()
    await nextTick()
    expect(selectedPaths(wrapper)).toEqual(['/notes.txt'])
    api.selectAll()
    await nextTick()
    expect(selectedPaths(wrapper)).toEqual(['/notes.txt'])

    await wrapper.get('input[type="search"]').setValue('')
    await flushPromises()
    expect(selectedPaths(wrapper)).toEqual(['/Album', '/notes.txt'])
  } finally {
    wrapper.unmount()
  }
})

it('adds a second row to the selection with a touch hold', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    await wrapper.get('[data-path="/image.png"]').trigger('click')
    vi.useFakeTimers()
    const row = wrapper.get('[data-path="/notes.txt"]')
    await row.trigger('pointerdown', { pointerType: 'touch', clientX: 12, clientY: 20, isPrimary: true })
    await vi.advanceTimersByTimeAsync(500)
    await row.trigger('click')
    expect(selectedPaths(wrapper)).toEqual(['/image.png', '/notes.txt'])
  } finally {
    vi.useRealTimers()
    wrapper.unmount()
  }
})

it('defaults each tab to the grid and switches grid/list via accessible controls', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    const tab = wrapper.get('[data-testid="host-file-tab"]')
    const list = wrapper.get('[role="listbox"]')
    expect(tab.attributes('data-view')).toBe('grid')
    expect(list.attributes('data-view')).toBe('grid')
    expect(Number(list.attributes('data-columns'))).toBeGreaterThan(1)
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0)

    const gridButton = wrapper.get('[data-testid="host-view-grid"]')
    const listButton = wrapper.get('[data-testid="host-view-list"]')
    expect(wrapper.find('[role="group"][aria-label="View"]').exists()).toBe(true)
    expect(gridButton.attributes('aria-label')).toBe('Grid view')
    expect(gridButton.attributes('aria-pressed')).toBe('true')
    expect(gridButton.get('path').attributes('d')).toBe(ICON_PATHS.grid)
    expect(listButton.attributes('aria-label')).toBe('List view')
    expect(listButton.attributes('aria-pressed')).toBe('false')
    expect(listButton.get('path').attributes('d')).toBe(ICON_PATHS.list)

    await wrapper.get('[data-path="/image.png"]').trigger('click')
    expect(selectedPaths(wrapper)).toEqual(['/image.png'])
    await listButton.trigger('click')
    await flushPromises()
    expect(tab.attributes('data-view')).toBe('list')
    expect(wrapper.get('[role="listbox"]').attributes('data-view')).toBe('list')
    expect(listButton.attributes('aria-pressed')).toBe('true')
    expect(gridButton.attributes('aria-pressed')).toBe('false')
    expect(selectedPaths(wrapper)).toEqual(['/image.png'])

    await gridButton.trigger('click')
    await flushPromises()
    expect(tab.attributes('data-view')).toBe('grid')
    expect(wrapper.get('[role="listbox"]').attributes('data-view')).toBe('grid')
    expect(selectedPaths(wrapper)).toEqual(['/image.png'])

    const another = mount(HostFileTab, { props: { tabId: 'tab-2', initialFolder: '/', active: true } })
    try {
      await flushPromises()
      expect(another.get('[data-testid="host-file-tab"]').attributes('data-view')).toBe('grid')
    } finally {
      another.unmount()
    }
  } finally {
    wrapper.unmount()
  }
})

it('anchors the first visible file after switching views in a long folder', async () => {
  const many: ManifestEntry[] = Array.from({ length: 120 }, (_, index) => ({
    name: `note-${String(index).padStart(3, '0')}.txt`,
    path: `/note-${String(index).padStart(3, '0')}.txt`,
    is_dir: 0,
    size: index,
    mtime: 100 + index,
  }))
  const wrapper = mountTab(many)
  try {
    await flushPromises()
    const list = wrapper.get('[role="listbox"]')
    list.element.scrollTop = 700
    await list.trigger('scroll')
    await wrapper.get('[data-testid="host-view-list"]').trigger('click')
    await flushPromises()
    expect(list.attributes('data-view')).toBe('list')
    // Grid row 4 starts at file 20; its 100 px offset scales into a list row.
    expect(Math.floor(list.element.scrollTop / 52)).toBe(20)
    expect(list.element.scrollTop).toBeCloseTo(1077.1429, 3)
    expect(list.find('[data-index="20"]').exists()).toBe(true)
    await wrapper.get('[data-testid="host-view-grid"]').trigger('click')
    await flushPromises()
    expect(list.attributes('data-view')).toBe('grid')
    expect(list.element.scrollTop).toBeCloseTo(700)
    expect(list.find('[data-index="20"]').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})

it('restores the anchored file when a tab becomes active again', async () => {
  const many: ManifestEntry[] = Array.from({ length: 120 }, (_, index) => ({
    name: `note-${String(index).padStart(3, '0')}.txt`,
    path: `/note-${String(index).padStart(3, '0')}.txt`,
    is_dir: 0,
    size: index,
    mtime: 100 + index,
  }))
  const wrapper = mountTab(many)
  try {
    await flushPromises()
    const list = wrapper.get('[role="listbox"]')
    list.element.scrollTop = 700
    await list.trigger('scroll')
    list.element.scrollTop = 0
    await wrapper.setProps({ active: false })
    await wrapper.setProps({ active: true })
    await flushPromises()
    expect(list.element.scrollTop).toBeCloseTo(700)
    expect(list.find('[data-index="20"]').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})

it('shows root drop feedback, blocks invalid drops without alerts and preserves valid and external drops', async () => {
  const wrapper = mountTab()
  const outWrapper = mount(HostFileTab, {
    props: { tabId: 'tab-out', initialFolder: '/Out', active: true },
  })
  try {
    await flushPromises()
    const root = wrapper.get('[data-testid="host-file-tab"]')
    const album = wrapper.get('[data-path="/Album"]')

    fireDrag(album.element, 'dragstart', makeTransfer())
    await nextTick()
    expect(sharedHostDragPaths()).toEqual(['/Album'])

    const invalidOver = makeTransfer([HOST_DRAG_MIME])
    const invalidOverEvent = fireDrag(root.element, 'dragover', invalidOver)
    await nextTick()
    expect(invalidOverEvent.defaultPrevented).toBe(true)
    expect(invalidOver.dropEffect).toBe('none')
    expect(root.attributes('data-drop-state')).toBe('invalid')
    expect(root.classes()).toContain('cursor-not-allowed')
    expect(root.get('[data-drop-outline]').classes()).toContain('border-notice')
    expect(root.get('[data-drop-icon]').attributes('data-drop-icon')).toBe('ban')

    const invalidDrop = makeTransfer([HOST_DRAG_MIME])
    invalidDrop.setData(HOST_DRAG_MIME, encodeHostDrag(['/Album']))
    fireDrag(root.element, 'drop', invalidDrop)
    await nextTick()
    expect(wrapper.emitted('transfer')).toBeUndefined()
    expect(wrapper.emitted('notify')).toBeUndefined()
    expect(wrapper.text()).not.toContain('Cannot drop items into that folder')
    expect(root.attributes('data-drop-state')).toBeUndefined()
    expect(sharedHostDragPaths()).toEqual([])

    const outRoot = outWrapper.get('[data-testid="host-file-tab"]')
    rememberHostDragPaths(['/Album'])
    const moveOver = makeTransfer([HOST_DRAG_MIME])
    fireDrag(outRoot.element, 'dragover', moveOver)
    await nextTick()
    expect(moveOver.dropEffect).toBe('move')
    expect(outRoot.attributes('data-drop-state')).toBe('valid')
    expect(outRoot.get('[data-drop-outline]').classes()).toContain('border-accent')
    expect(outRoot.get('[data-drop-icon]').attributes('data-drop-icon')).toBe('check')

    const copyOver = makeTransfer([HOST_DRAG_MIME])
    fireDrag(outRoot.element, 'dragover', copyOver, { metaKey: true })
    await nextTick()
    expect(copyOver.dropEffect).toBe('copy')

    const validDrop = makeTransfer([HOST_DRAG_MIME])
    validDrop.setData(HOST_DRAG_MIME, encodeHostDrag(['/Album']))
    fireDrag(outRoot.element, 'drop', validDrop)
    await nextTick()
    expect(outWrapper.emitted('transfer')?.[0]?.[0]).toEqual({
      paths: ['/Album'],
      destination: '/Out',
      copy: false,
    })
    expect(outRoot.attributes('data-drop-state')).toBeUndefined()
    expect(sharedHostDragPaths()).toEqual([])

    rememberHostDragPaths(['/Album'])
    fireDrag(outRoot.element, 'dragover', makeTransfer([HOST_DRAG_MIME]))
    await nextTick()
    expect(outRoot.attributes('data-drop-state')).toBe('valid')
    fireDrag(outRoot.element, 'dragleave', makeTransfer())
    await nextTick()
    expect(outRoot.attributes('data-drop-state')).toBeUndefined()

    rememberHostDragPaths(['/Album'])
    fireDrag(outRoot.element, 'dragover', makeTransfer([HOST_DRAG_MIME]))
    await nextTick()
    fireDrag(outRoot.element, 'dragend', makeTransfer([HOST_DRAG_MIME]))
    await nextTick()
    expect(outRoot.attributes('data-drop-state')).toBeUndefined()
    expect(sharedHostDragPaths()).toEqual([])

    const file = new File(['dropped'], 'dropped.txt', { type: 'text/plain' })
    const external = makeTransfer(['Files'])
    Object.defineProperties(external, {
      files: { value: [file] },
      items: { value: [{ kind: 'file', getAsFile: () => file }] },
    })
    const externalOver = fireDrag(outRoot.element, 'dragover', external)
    await nextTick()
    expect(externalOver.defaultPrevented).toBe(true)
    expect(external.dropEffect).toBe('copy')
    expect(outRoot.attributes('data-drop-state')).toBe('valid')
    fireDrag(outRoot.element, 'drop', external)
    await nextTick()
    await flushPromises()
    expect(outWrapper.emitted('upload')?.[0]?.[0]).toMatchObject({ destination: '/Out' })
    expect(outRoot.attributes('data-drop-state')).toBeUndefined()
  } finally {
    wrapper.unmount()
    outWrapper.unmount()
  }
})

it('still reports real dropped file read errors', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    const root = wrapper.get('[data-testid="host-file-tab"]')
    const entry = {
      isFile: true,
      isDirectory: false,
      name: 'broken.txt',
      file: (_resolve: (file: File) => void, reject: (error: Error) => void) => reject(new Error('read failed')),
    }
    const transfer = {
      types: ['Files'],
      files: [],
      items: [{ kind: 'file', webkitGetAsEntry: () => entry }],
    }
    fireDrag(root.element, 'drop', transfer)
    await flushPromises()
    expect(wrapper.emitted('notify')?.[0]?.[0]).toEqual({
      text: 'Could not read the dropped files.',
      error: true,
    })
  } finally {
    wrapper.unmount()
  }
})

it('keeps pane feedback while crossing descendants and fills an empty folder placeholder', async () => {
  const wrapper = mount(HostFileTab, { props: { tabId: 'tab-empty', initialFolder: '/Empty', active: true } })
  try {
    await flushPromises()
    const root = wrapper.get('[data-testid="host-file-tab"]')
    expect(root.find('[role="listbox"]').exists()).toBe(true)
    const placeholder = wrapper.get('.ui-empty')
    expect(placeholder.classes()).toContain('flex-1')
    expect(placeholder.classes()).toContain('justify-center')
    const child = wrapper.get('[aria-label="Back"]')

    rememberHostDragPaths(['/Album'])
    const over = makeTransfer([HOST_DRAG_MIME])
    fireDrag(root.element, 'dragover', over)
    await nextTick()
    expect(root.attributes('data-drop-state')).toBe('valid')

    fireDrag(root.element, 'dragleave', makeTransfer([HOST_DRAG_MIME]), { relatedTarget: child.element })
    await nextTick()
    expect(root.attributes('data-drop-state')).toBe('valid')

    fireDrag(root.element, 'dragleave', makeTransfer([HOST_DRAG_MIME]), { relatedTarget: document.body })
    await nextTick()
    expect(root.attributes('data-drop-state')).toBeUndefined()
  } finally {
    clearHostDragPaths()
    wrapper.unmount()
  }
})
