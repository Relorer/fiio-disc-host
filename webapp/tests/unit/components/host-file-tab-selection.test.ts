// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import HostFileTab from '../../../src/views/HostFileTab.vue'
import { invalidateHostFolders } from '../../../src/stores/hostFolders'
import type { ManifestEntry } from '../../../src/cardmode/scan'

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

function mountTab() {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url === '/files/?list=1') return Promise.resolve(jsonResponse(entries))
      return Promise.resolve(jsonResponse([]))
    }),
  )
  return mount(HostFileTab, { props: { tabId: 'tab-1', initialFolder: '/', active: true } })
}

const selectedPaths = (wrapper: ReturnType<typeof mount>) =>
  wrapper
    .findAll('[role="option"]')
    .filter((row) => row.attributes('aria-selected') === 'true')
    .map((row) => row.attributes('data-path'))

afterEach(() => {
  invalidateHostFolders([], ['/'])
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
