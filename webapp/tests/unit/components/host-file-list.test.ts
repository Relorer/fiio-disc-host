// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import HostFileList from '../../../src/components/host/HostFileList.vue'
import type { ManifestEntry } from '../../../src/cardmode/scan'
import { clearHostDragPaths, encodeHostDrag, HOST_DRAG_MIME, sharedHostDragPaths } from '../../../src/domain/hostFiles'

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
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 100, clientY: 200, ...init })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  target.dispatchEvent(event)
  return event
}

afterEach(() => {
  clearHostDragPaths()
})

const makeEntries = (count: number): ManifestEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    name: `File ${String(index).padStart(4, '0')}.txt`,
    path: `/Folder/File ${String(index).padStart(4, '0')}.txt`,
    is_dir: 0,
    size: index,
    mtime: 100 + index,
  }))

const fileUrl = (path: string) => `/files${path}`

it('renders only a bounded grid window of a large directory and moves it on scroll', async () => {
  const entries = makeEntries(1000)
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(), fileUrl },
  })
  try {
    const container = wrapper.get('[role="listbox"]')
    expect(container.attributes('data-view')).toBe('grid')
    expect(Number(container.attributes('data-columns'))).toBeGreaterThan(1)
    const initial = wrapper.findAll('[role="option"]')
    expect(initial.length).toBeGreaterThan(0)
    expect(initial.length).toBeLessThan(80)
    expect(wrapper.html()).toContain('File 0000.txt')
    expect(wrapper.html()).not.toContain('File 0999.txt')

    container.element.scrollTop = 5000
    await container.trigger('scroll')
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)
    const rendered = wrapper.findAll('[role="option"]').map((row) => Number(row.attributes('data-index')))
    expect(Math.max(...rendered)).toBeGreaterThan(100)
    expect(wrapper.find('[data-index="0"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('virtualizes a list view as bounded full-width rows', async () => {
  const entries = makeEntries(1000)
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(), fileUrl, view: 'list' },
  })
  try {
    const container = wrapper.get('[role="listbox"]')
    expect(container.attributes('data-view')).toBe('list')
    expect(container.attributes('data-columns')).toBe('1')
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)
    expect(wrapper.html()).toContain('File 0000.txt')
    expect(wrapper.html()).not.toContain('File 0999.txt')

    container.element.scrollTop = 52 * 500
    await container.trigger('scroll')
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)
    expect(wrapper.find('[data-index="500"]').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})

it('emits selection and open intents from rows without checkboxes', async () => {
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    { name: 'note.txt', path: '/note.txt', is_dir: 0, size: 4, mtime: 2 },
  ]
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(['/note.txt']), fileUrl },
  })
  try {
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0)
    const fileRow = wrapper.get('[data-path="/note.txt"]')
    expect(fileRow.attributes('aria-selected')).toBe('true')
    expect(fileRow.classes()).toContain('bg-selected')
    await fileRow.trigger('click')
    expect(wrapper.emitted('row-click')?.[0]?.[0]).toMatchObject({ path: '/note.txt' })
    await fileRow.trigger('dblclick')
    expect(wrapper.emitted('row-open')?.[0]?.[0]).toMatchObject({ path: '/note.txt' })

    const openButton = wrapper.get('[data-path="/Album"] button')
    expect(openButton.classes()).toContain('host-grid-open')
    expect(openButton.attributes('aria-label')).toBe('Open folder Album')
    await openButton.trigger('click')
    expect(wrapper.emitted('row-open')).toHaveLength(2)
  } finally {
    wrapper.unmount()
  }
})

it('keeps the open button accessible in the list view too', async () => {
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    { name: 'note.txt', path: '/note.txt', is_dir: 0, size: 4, mtime: 2 },
  ]
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(['/Album']), fileUrl, view: 'list' },
  })
  try {
    const row = wrapper.get('[data-path="/Album"]')
    expect(row.attributes('aria-selected')).toBe('true')
    expect(row.classes()).toContain('bg-selected')
    const button = row.get('button')
    expect(button.classes()).not.toContain('host-grid-open')
    expect(button.attributes('aria-label')).toBe('Open folder Album')
    await button.trigger('click')
    expect(wrapper.emitted('row-open')?.[0]?.[0]).toMatchObject({ path: '/Album' })
  } finally {
    wrapper.unmount()
  }
})

it('toggles selection on a touch hold and ignores the click that follows', async () => {
  vi.useFakeTimers()
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    { name: 'note.txt', path: '/note.txt', is_dir: 0, size: 4, mtime: 2 },
  ]
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    const row = wrapper.get('[data-path="/note.txt"]')
    await row.trigger('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10, isPrimary: true })
    expect(wrapper.emitted('toggle')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(500)
    expect(wrapper.emitted('toggle')?.[0]?.[0]).toMatchObject({ path: '/note.txt' })
    await row.trigger('click')
    expect(wrapper.emitted('row-click')).toBeUndefined()

    await row.trigger('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10, isPrimary: true })
    await row.trigger('pointermove', { pointerType: 'touch', clientX: 30, clientY: 10 })
    await vi.advanceTimersByTimeAsync(500)
    expect(wrapper.emitted('toggle')).toHaveLength(1)

    await wrapper.get('[data-path="/Album"]').trigger('pointerdown', {
      pointerType: 'mouse',
      clientX: 10,
      clientY: 10,
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(wrapper.emitted('toggle')).toHaveLength(1)

    const openButton = wrapper.get('[data-path="/Album"] button')
    await openButton.trigger('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10, isPrimary: true })
    await vi.advanceTimersByTimeAsync(500)
    expect(wrapper.emitted('toggle')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
    wrapper.unmount()
  }
})

it('opens a tile on a touch double tap after selecting it', async () => {
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    { name: 'note.txt', path: '/note.txt', is_dir: 0, size: 4, mtime: 2 },
  ]
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    const row = wrapper.get('[data-path="/Album"]')
    const tap = async () => {
      await row.trigger('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10, isPrimary: true })
      await row.trigger('pointerup', { pointerType: 'touch', clientX: 10, clientY: 10, isPrimary: true })
      await row.trigger('click')
    }
    await tap()
    expect(wrapper.emitted('row-click')).toHaveLength(1)
    expect(wrapper.emitted('row-open')).toBeUndefined()
    await tap()
    expect(wrapper.emitted('row-open')).toHaveLength(1)
    expect(wrapper.emitted('row-open')?.[0]?.[0]).toMatchObject({ path: '/Album' })
    await row.trigger('dblclick')
    expect(wrapper.emitted('row-open')).toHaveLength(1)
  } finally {
    wrapper.unmount()
  }
})

it('opens a folder from Enter/Space and moves keyboard focus through the grid', async () => {
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    ...Array.from({ length: 11 }, (_, index) => ({
      name: `note-${index}.txt`,
      path: `/note-${index}.txt`,
      is_dir: 0,
      size: 4,
      mtime: 2 + index,
    })),
  ]
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(), fileUrl },
  })
  try {
    const columns = Number(wrapper.get('[role="listbox"]').attributes('data-columns'))
    expect(columns).toBeGreaterThan(1)
    const first = wrapper.get('[data-index="0"]')
    expect(first.attributes('tabindex')).toBe('0')
    await first.trigger('keydown', { key: 'ArrowRight' })
    await nextTick()
    expect(wrapper.get('[data-index="1"]').attributes('tabindex')).toBe('0')
    await wrapper.get('[data-index="1"]').trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    expect(wrapper.get(`[data-index="${1 + columns}"]`).attributes('tabindex')).toBe('0')
    await wrapper.get(`[data-index="${1 + columns}"]`).trigger('keydown', { key: 'ArrowLeft' })
    await nextTick()
    expect(wrapper.get(`[data-index="${columns}"]`).attributes('tabindex')).toBe('0')
    await wrapper.get(`[data-index="${columns}"]`).trigger('keydown', { key: 'ArrowUp' })
    await nextTick()
    expect(wrapper.get('[data-index="0"]').attributes('tabindex')).toBe('0')
    await wrapper.get('[data-index="0"]').trigger('keydown', { key: 'End' })
    await nextTick()
    expect(wrapper.get('[data-index="11"]').attributes('tabindex')).toBe('0')
    await wrapper.get('[data-index="11"]').trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    expect(wrapper.get('[data-index="11"]').attributes('tabindex')).toBe('0')
    await wrapper.get('[data-index="11"]').trigger('keydown', { key: 'Home' })
    await nextTick()
    const album = wrapper.get('[data-index="0"]')
    await album.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('row-open')?.[0]?.[0]).toMatchObject({ path: '/Album' })
    await album.trigger('keydown', { key: ' ' })
    expect(wrapper.emitted('toggle')?.[0]?.[0]).toMatchObject({ path: '/Album' })
  } finally {
    wrapper.unmount()
  }
})

it('recomputes grid columns from the observed pane width and keeps scroll position', async () => {
  const callbacks: ResizeObserverCallback[] = []
  class FakeResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      callbacks.push(callback)
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  const entries = makeEntries(200)
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    const container = wrapper.get('[role="listbox"]')
    let width = 640
    const height = 400
    Object.defineProperty(container.element, 'clientWidth', { configurable: true, get: () => width })
    Object.defineProperty(container.element, 'clientHeight', { configurable: true, get: () => height })
    const resize = async (nextWidth: number) => {
      width = nextWidth
      for (const callback of callbacks) callback([], {} as ResizeObserver)
      await nextTick()
    }

    expect(callbacks.length).toBeGreaterThan(0)
    await resize(320)
    expect(container.attributes('data-columns')).toBe('2')
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)

    container.element.scrollTop = 1480
    await container.trigger('scroll')
    await resize(1200)
    expect(Number(container.attributes('data-columns'))).toBeGreaterThan(2)
    expect(container.element.scrollTop).toBeCloseTo(296)
    expect(wrapper.find('[data-index="20"]').exists()).toBe(true)
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(100)

    await resize(320)
    expect(container.element.scrollTop).toBeCloseTo(1480)
    container.element.scrollTop = 14000
    await container.trigger('scroll')
    await resize(1200)
    expect(container.element.scrollTop).toBeCloseTo(2568)
    expect(container.element.scrollTop).toBeLessThan(14000)
    expect(wrapper.find('[data-index="188"]').exists()).toBe(true)
    expect(wrapper.find('[data-index="199"]').exists()).toBe(true)
  } finally {
    vi.unstubAllGlobals()
    wrapper.unmount()
  }
})

it('anchors the first visible file across grid and list switches', async () => {
  const entries = makeEntries(200)
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    const container = wrapper.get('[role="listbox"]')
    container.element.scrollTop = 1000
    await container.trigger('scroll')
    // 5 columns: row 6 starts at index 30 and is scrolled 104 px into view.
    await wrapper.setProps({ view: 'list' })
    await nextTick()
    expect(container.attributes('data-view')).toBe('list')
    expect(container.attributes('data-columns')).toBe('1')
    expect(Math.floor(container.element.scrollTop / 52)).toBe(30)
    expect(container.element.scrollTop).toBeCloseTo(1598.6286, 3)
    expect(wrapper.find('[data-index="30"]').exists()).toBe(true)
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)
    await wrapper.setProps({ view: 'grid' })
    await nextTick()
    expect(container.attributes('data-view')).toBe('grid')
    expect(container.element.scrollTop).toBeCloseTo(1000)
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)
  } finally {
    wrapper.unmount()
  }
})

it('restores the anchored row after a hidden pane loses its scroll offset', async () => {
  const entries = makeEntries(200)
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    const container = wrapper.get('[role="listbox"]')
    container.element.scrollTop = 1000
    await container.trigger('scroll')
    container.element.scrollTop = 0
    ;(wrapper.vm as unknown as { restoreScroll: () => void }).restoreScroll()
    await nextTick()
    expect(container.element.scrollTop).toBeCloseTo(1000)
    expect(wrapper.find('[data-index="30"]').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})

it('scrolls at the viewport edge while dragging files', () => {
  const wrapper = mount(HostFileList, { props: { entries: makeEntries(1000), selected: new Set<string>(), fileUrl } })
  try {
    const list = wrapper.get('[role="listbox"]')
    list.element.getBoundingClientRect = () => new DOMRect(0, 0, 320, 400)
    const drag = (clientY: number) => {
      const event = new MouseEvent('dragover', { clientY, bubbles: true })
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'] } })
      list.element.dispatchEvent(event)
    }
    drag(395)
    expect(list.element.scrollTop).toBeGreaterThan(0)
    drag(5)
    expect(list.element.scrollTop).toBe(0)
  } finally {
    wrapper.unmount()
  }
})

it('does not fetch full-size photos just to draw previews', () => {
  const entries = [
    { name: 'large.jpg', path: '/large.jpg', is_dir: 0, mtime: 100, size: 6000000 },
    { name: 'small.jpg', path: '/small.jpg', is_dir: 0, mtime: 100, size: 512 },
  ]
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    const images = wrapper.findAll('img')
    expect(images.map((image) => image.attributes('src'))).toEqual(['/files/small.jpg'])
    expect(images[0]?.attributes('loading')).toBe('lazy')
  } finally {
    wrapper.unmount()
  }
})

it('shows distinct folder drop feedback and revalidates before emitting a drop', async () => {
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    { name: 'Child', path: '/Album/Child', is_dir: 1, size: 0, mtime: 1 },
    { name: 'Out', path: '/Out', is_dir: 1, size: 0, mtime: 1 },
    { name: 'note.txt', path: '/Album/note.txt', is_dir: 0, size: 4, mtime: 2 },
  ]
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(), fileUrl },
  })
  try {
    wrapper.get('[role="listbox"]').element.getBoundingClientRect = () => new DOMRect(0, 0, 640, 420)
    const album = wrapper.get('[data-path="/Album"]').element
    const child = wrapper.get('[data-path="/Album/Child"]').element
    const out = wrapper.get('[data-path="/Out"]').element
    const hostTypes = [HOST_DRAG_MIME]

    const start = makeTransfer()
    fireDrag(album, 'dragstart', start)
    await nextTick()
    expect(sharedHostDragPaths()).toEqual(['/Album'])
    expect(start.effectAllowed).toBe('copyMove')
    expect(start.getData(HOST_DRAG_MIME)).toBe(encodeHostDrag(['/Album']))

    const selfTransfer = makeTransfer(hostTypes)
    const selfOver = fireDrag(album, 'dragover', selfTransfer)
    await nextTick()
    expect(selfOver.defaultPrevented).toBe(true)
    expect(selfTransfer.dropEffect).toBe('none')
    expect(wrapper.get('[data-path="/Album"]').attributes('data-drop-state')).toBe('invalid')
    expect(wrapper.get('[data-path="/Album"]').classes()).toContain('cursor-not-allowed')
    expect(wrapper.get('[data-path="/Album"] [data-drop-icon]').attributes('data-drop-icon')).toBe('ban')

    const descendantTransfer = makeTransfer(hostTypes)
    fireDrag(child, 'dragover', descendantTransfer)
    await nextTick()
    expect(descendantTransfer.dropEffect).toBe('none')
    expect(wrapper.get('[data-path="/Album/Child"]').attributes('data-drop-state')).toBe('invalid')

    const moveTransfer = makeTransfer(hostTypes)
    fireDrag(out, 'dragover', moveTransfer)
    await nextTick()
    expect(moveTransfer.dropEffect).toBe('move')
    expect(wrapper.get('[data-path="/Out"]').attributes('data-drop-state')).toBe('valid')
    expect(wrapper.get('[data-path="/Out"]').classes()).toContain('ring-accent')
    expect(wrapper.get('[data-path="/Out"] [data-drop-icon]').attributes('data-drop-icon')).toBe('check')

    const copyTransfer = makeTransfer(hostTypes)
    fireDrag(out, 'dragover', copyTransfer, { altKey: true })
    await nextTick()
    expect(copyTransfer.dropEffect).toBe('copy')

    const externalTransfer = makeTransfer(['Files'])
    fireDrag(album, 'dragover', externalTransfer)
    await nextTick()
    expect(externalTransfer.dropEffect).toBe('copy')
    expect(wrapper.get('[data-path="/Album"]').attributes('data-drop-state')).toBe('valid')

    const invalidDrop = makeTransfer(hostTypes)
    invalidDrop.setData(HOST_DRAG_MIME, encodeHostDrag(['/Album']))
    const invalidDropEvent = fireDrag(album, 'drop', invalidDrop)
    await nextTick()
    expect(invalidDropEvent.defaultPrevented).toBe(true)
    expect(wrapper.emitted('folder-drop')).toBeUndefined()
    expect(wrapper.get('[data-path="/Album"]').attributes('data-drop-state')).toBeUndefined()
    expect(sharedHostDragPaths()).toEqual([])

    fireDrag(album, 'dragstart', makeTransfer())
    await nextTick()
    const validDrop = makeTransfer(hostTypes)
    validDrop.setData(HOST_DRAG_MIME, encodeHostDrag(['/Album']))
    fireDrag(out, 'dragover', validDrop)
    await nextTick()
    fireDrag(out, 'drop', validDrop)
    await nextTick()
    expect(wrapper.emitted('folder-drop')?.[0]?.[0]).toBe('/Out')
    expect(wrapper.get('[data-path="/Out"]').attributes('data-drop-state')).toBeUndefined()
    expect(sharedHostDragPaths()).toEqual([])

    fireDrag(album, 'dragstart', makeTransfer())
    await nextTick()
    fireDrag(out, 'dragover', makeTransfer(hostTypes))
    await nextTick()
    expect(wrapper.get('[data-path="/Out"]').attributes('data-drop-state')).toBe('valid')
    fireDrag(out, 'dragleave', makeTransfer(hostTypes), { relatedTarget: document.body })
    await nextTick()
    expect(wrapper.get('[data-path="/Out"]').attributes('data-drop-state')).toBeUndefined()

    fireDrag(album, 'dragstart', makeTransfer())
    await nextTick()
    fireDrag(out, 'dragover', makeTransfer(hostTypes))
    await nextTick()
    fireDrag(out, 'dragend', makeTransfer(hostTypes))
    await nextTick()
    expect(wrapper.get('[data-path="/Out"]').attributes('data-drop-state')).toBeUndefined()
    expect(sharedHostDragPaths()).toEqual([])
  } finally {
    wrapper.unmount()
  }
})
