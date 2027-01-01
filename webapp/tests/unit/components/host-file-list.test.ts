// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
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

it('renders only a bounded window of a large directory and moves it on scroll', async () => {
  const entries = makeEntries(1000)
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(), fileUrl },
  })
  try {
    const initial = wrapper.findAll('[role="option"]')
    expect(initial.length).toBeGreaterThan(0)
    expect(initial.length).toBeLessThan(80)
    expect(wrapper.html()).toContain('File 0000.txt')
    expect(wrapper.html()).not.toContain('File 0999.txt')

    const container = wrapper.get('[role="listbox"]')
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

it('opens a folder from Enter/Space and moves keyboard focus with arrows', async () => {
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    { name: 'note.txt', path: '/note.txt', is_dir: 0, size: 4, mtime: 2 },
  ]
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(), fileUrl },
  })
  try {
    const first = wrapper.get('[data-index="0"]')
    await first.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('row-open')?.[0]?.[0]).toMatchObject({ path: '/Album' })
    await first.trigger('keydown', { key: ' ' })
    expect(wrapper.emitted('toggle')?.[0]?.[0]).toMatchObject({ path: '/Album' })
    await first.trigger('keydown', { key: 'ArrowDown' })
    expect(wrapper.get('[data-index="1"]').attributes('tabindex')).toBe('0')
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

it('does not fetch full-size photos just to draw file icons', () => {
  const entries = [
    { name: 'large.jpg', path: '/large.jpg', is_dir: 0, mtime: 100, size: 6000000 },
    { name: 'small.jpg', path: '/small.jpg', is_dir: 0, mtime: 100, size: 512 },
  ]
  const wrapper = mount(HostFileList, { props: { entries, selected: new Set<string>(), fileUrl } })
  try {
    expect(wrapper.findAll('img').map((image) => image.attributes('src'))).toEqual(['/files/small.jpg'])
  } finally {
    wrapper.unmount()
  }
})
