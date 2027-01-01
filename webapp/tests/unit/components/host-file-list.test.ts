// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import HostFileList from '../../../src/components/host/HostFileList.vue'
import type { ManifestEntry } from '../../../src/cardmode/scan'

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

    await wrapper.get('[data-path="/Album"] button').trigger('click')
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
    await row.get('button').trigger('click')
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
    expect(wrapper.emitted('row-open')?.[0]?.[0]).toMatchObject({ path: '/Album' })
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
    expect(container.element.scrollTop).toBe(1480)
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(100)

    await resize(320)
    container.element.scrollTop = 14000
    await container.trigger('scroll')
    await resize(1200)
    expect(container.element.scrollTop).toBeLessThan(14000)
    expect(container.element.scrollTop).toBeGreaterThan(0)
    expect(wrapper.find('[data-index="199"]').exists()).toBe(true)
  } finally {
    vi.unstubAllGlobals()
    wrapper.unmount()
  }
})

it('keeps scroll position across grid and list switches', async () => {
  const entries = makeEntries(200)
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    const container = wrapper.get('[role="listbox"]')
    container.element.scrollTop = 1000
    await container.trigger('scroll')
    await wrapper.setProps({ view: 'list' })
    await nextTick()
    expect(container.attributes('data-view')).toBe('list')
    expect(container.attributes('data-columns')).toBe('1')
    expect(container.element.scrollTop).toBe(1000)
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)
    await wrapper.setProps({ view: 'grid' })
    await nextTick()
    expect(container.attributes('data-view')).toBe('grid')
    expect(container.element.scrollTop).toBe(1000)
    expect(wrapper.findAll('[role="option"]').length).toBeLessThan(80)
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
