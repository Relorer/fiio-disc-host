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

it('selects all visible rows from a compact text action with aria-pressed', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0)
    const button = wrapper.get('[data-testid="host-select-all"]')
    expect(button.text()).toBe('Select all')
    expect(button.attributes('aria-pressed')).toBe('false')

    await button.trigger('click')
    expect(button.attributes('aria-pressed')).toBe('true')
    expect(selectedPaths(wrapper)).toEqual(['/Album', '/image.png', '/notes.txt', '/zebra.txt'])
    for (const row of wrapper.findAll('[role="option"]')) expect(row.classes()).toContain('bg-selected')

    await button.trigger('click')
    expect(button.attributes('aria-pressed')).toBe('false')
    expect(selectedPaths(wrapper)).toEqual([])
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
    expect(wrapper.get('[data-testid="host-select-all"]').attributes('aria-pressed')).toBe('false')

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

it('selects all visible rows with Ctrl/Cmd+A but leaves editable fields alone', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    const search = wrapper.get('input[type="search"]')
    const inputEvent = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
    search.element.dispatchEvent(inputEvent)
    await flushPromises()
    expect(inputEvent.defaultPrevented).toBe(false)
    expect(selectedPaths(wrapper)).toEqual([])

    const row = wrapper.get('[data-path="/image.png"]')
    const rowEvent = new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true })
    row.element.dispatchEvent(rowEvent)
    await flushPromises()
    expect(rowEvent.defaultPrevented).toBe(true)
    expect(selectedPaths(wrapper)).toEqual(['/Album', '/image.png', '/notes.txt', '/zebra.txt'])

    await wrapper.get('[data-testid="host-select-all"]').trigger('click')
    const sort = wrapper.get('select')
    const selectEvent = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
    sort.element.dispatchEvent(selectEvent)
    await flushPromises()
    expect(selectEvent.defaultPrevented).toBe(false)
    expect(selectedPaths(wrapper)).toEqual([])
  } finally {
    wrapper.unmount()
  }
})

it('selects all filtered matches and preserves hidden selections', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    await wrapper.get('[data-path="/Album"]').trigger('click')
    await wrapper.get('input[type="search"]').setValue('note')
    await flushPromises()
    const button = wrapper.get('[data-testid="host-select-all"]')
    await button.trigger('click')
    expect(selectedPaths(wrapper)).toEqual(['/notes.txt'])
    expect(button.attributes('aria-pressed')).toBe('true')

    await wrapper.get('input[type="search"]').setValue('')
    await flushPromises()
    expect(selectedPaths(wrapper)).toEqual(['/Album', '/notes.txt'])
    expect(wrapper.get('[data-testid="host-select-all"]').attributes('aria-pressed')).toBe('false')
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

it('keeps Select all and the view switch in compact single-line header rows', async () => {
  const wrapper = mountTab()
  try {
    await flushPromises()
    const selectAll = wrapper.get('[data-testid="host-select-all"]')
    const refresh = wrapper.get('button[aria-label="Refresh"]')
    const breadcrumbs = wrapper.get('nav[aria-label="Folder path"]')
    const crumbRow = breadcrumbs.element.parentElement
    expect(crumbRow?.contains(selectAll.element)).toBe(true)
    expect(crumbRow?.contains(refresh.element)).toBe(true)
    expect(crumbRow?.className).toContain('flex-nowrap')
    expect(breadcrumbs.classes()).toEqual(expect.arrayContaining(['flex-nowrap', 'overflow-x-auto', 'min-w-0']))

    const search = wrapper.get('input[type="search"]')
    const searchField = search.element.closest('label')
    const controlsRow = searchField?.parentElement
    expect(searchField?.className).toContain('min-w-0')
    expect(controlsRow?.contains(selectAll.element)).toBe(false)
    expect(controlsRow?.contains(wrapper.get('[data-testid="host-view-grid"]').element)).toBe(true)
    expect(controlsRow?.contains(wrapper.get('[data-testid="host-view-list"]').element)).toBe(true)
    expect(controlsRow?.className).toContain('flex-nowrap')

    expect(breadcrumbs.text()).toContain('SD Card')
    expect(selectAll.text()).toBe('Select all')
    expect(selectAll.attributes('aria-pressed')).toBe('false')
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
    expect(outRoot.classes()).toContain('ring-accent')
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
