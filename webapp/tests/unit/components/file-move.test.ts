// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import HostFolderPickerBrowser from '../../../src/views/HostFolderPickerBrowser.vue'
import HostFileManager from '../../../src/views/HostFileManager.vue'
import { refreshCardAfterChange } from '../../../src/stores/hostState'
import { invalidateHostFolders } from '../../../src/stores/hostFolders'

vi.mock('../../../src/stores/hostState', () => ({
  refreshCardAfterChange: vi.fn(() => Promise.resolve()),
  uploadFilesToCard: vi.fn(),
}))
vi.mock('../../../src/stores/manifestStore', () => ({
  manifestSnapshot: { value: null, __v_isRef: true },
  getManifest: vi.fn(() => Promise.resolve(null)),
}))

afterEach(() => {
  invalidateHostFolders([], ['/'])
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const entry = (path: string, is_dir = 0) => ({
  name: path.slice(path.lastIndexOf('/') + 1),
  path,
  is_dir,
  size: is_dir ? 0 : 5,
  mtime: 1,
})

it('blocks descendants and keeps conflicting files selected after a batch move', async () => {
  const listing = (path: string) => {
    const base = path === '/' ? '' : path
    if (base === '') {
      return { entries: [entry('/Album', 1), entry('/a #.txt'), entry('/Out', 1)] }
    }
    if (base === '/Album') return { entries: [entry('/Album/sub', 1)] }
    return { entries: [] }
  }
  const request = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === 'MOVE') {
      return Promise.resolve(new Response(null, { status: url.includes('Album') ? 201 : 412 }))
    }
    const path = decodeURIComponent(url.replace('/files', ''))
    const parsed = path.endsWith('/?list=1') ? path.slice(0, -'/?list=1'.length) : '/'
    return Promise.resolve(Response.json(listing(parsed || '/')))
  })
  vi.stubGlobal('fetch', request)
  const wrapper = mount(HostFileManager, { global: { stubs: { teleport: true } } })
  try {
    await flushPromises()
    const rows = wrapper.findAll('[role="option"]')
    const album = rows.find((row) => row.attributes('data-path') === '/Album')
    const file = rows.find((row) => row.attributes('data-path') === '/a #.txt')
    if (!album || !file) throw new Error('Missing card entries')
    await album.trigger('click')
    await file.trigger('click', { ctrlKey: true })
    const button = (label: string, selector = 'button') => {
      const match = wrapper.findAll(selector).find((b) => b.text() === label)
      if (!match) throw new Error('Missing button ' + label)
      return match
    }
    await button('Move…').trigger('click')
    await flushPromises()

    expect(button('Move here', '[role="dialog"] button').attributes('disabled')).toBeDefined()
    const dialogButton = (label: string) => button(label, '[role="dialog"] button')
    await dialogButton('Album').trigger('click')
    await flushPromises()
    await dialogButton('sub').trigger('click')
    await flushPromises()
    expect(button('Move here', '[role="dialog"] button').attributes('disabled')).toBeDefined()
    await dialogButton('SD Card').trigger('click')
    await flushPromises()
    await dialogButton('Out').trigger('click')
    await flushPromises()

    expect(button('Move here', '[role="dialog"] button').attributes('disabled')).toBeUndefined()

    await button('Move here', '[role="dialog"] button').trigger('click')
    await flushPromises()
    expect(request).toHaveBeenCalledWith('/files/Album', {
      method: 'MOVE',
      headers: { Destination: '/files/Out/Album', Overwrite: 'F' },
      cache: 'no-store',
    })
    expect(request).toHaveBeenCalledWith('/files/a%20%23.txt', {
      method: 'MOVE',
      headers: { Destination: '/files/Out/a%20%23.txt', Overwrite: 'F' },
      cache: 'no-store',
    })
    expect(refreshCardAfterChange).toHaveBeenCalledTimes(1)
    expect(refreshCardAfterChange).toHaveBeenCalledWith(
      new Set(['/Album', '/Out/Album']),
      new Map([['/Album', '/Out/Album']]),
    )
    expect(wrapper.text()).toContain('already exists')
    expect(wrapper.text()).toContain('Delete (1)')
  } finally {
    wrapper.unmount()
  }
})

it('bounds large destination lists and searches beyond the rendered page', async () => {
  const entries = Array.from({ length: 1200 }, (_, i) => entry(`/Disc ${i}`, 1))
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ entries }))),
  )
  const wrapper = mount(HostFolderPickerBrowser, { props: { path: '/' } })
  try {
    await flushPromises()
    expect(wrapper.findAll('button').length).toBeLessThan(110)
    expect(wrapper.text()).not.toContain('Disc 1199')
    await wrapper.get('input').setValue('1199')
    expect(wrapper.text()).toContain('Disc 1199')
    await wrapper.setProps({ path: '/Disc 1199' })
    expect(wrapper.get('input').element.value).toBe('')
  } finally {
    wrapper.unmount()
  }
})
