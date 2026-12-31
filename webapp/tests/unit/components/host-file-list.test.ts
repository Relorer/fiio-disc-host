// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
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

it('emits selection, open and toggle intents from rows and checkboxes', async () => {
  const entries = [
    { name: 'Album', path: '/Album', is_dir: 1, size: 0, mtime: 1 },
    { name: 'note.txt', path: '/note.txt', is_dir: 0, size: 4, mtime: 2 },
  ]
  const wrapper = mount(HostFileList, {
    props: { entries, selected: new Set<string>(['/note.txt']), fileUrl },
  })
  try {
    const fileRow = wrapper.get('[data-path="/note.txt"]')
    expect(fileRow.attributes('aria-selected')).toBe('true')
    await fileRow.trigger('click')
    expect(wrapper.emitted('row-click')?.[0]?.[0]).toMatchObject({ path: '/note.txt' })
    await fileRow.trigger('dblclick')
    expect(wrapper.emitted('row-open')?.[0]?.[0]).toMatchObject({ path: '/note.txt' })

    const checkbox = wrapper.get('[data-path="/Album"] input[type="checkbox"]')
    await checkbox.trigger('change')
    expect(wrapper.emitted('toggle')?.[0]?.[0]).toMatchObject({ path: '/Album' })

    await wrapper.get('[data-path="/Album"] button').trigger('click')
    expect(wrapper.emitted('row-open')).toHaveLength(2)
  } finally {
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
