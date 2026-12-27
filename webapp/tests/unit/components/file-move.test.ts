// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import HostFileManager from '../../../src/views/HostFileManager.vue'
import { refreshCardAfterChange } from '../../../src/stores/hostState'

vi.mock('../../../src/stores/hostState', () => ({ refreshCardAfterChange: vi.fn() }))
vi.mock('../../../src/stores/manifestStore', () => ({
  manifestSnapshot: { value: null, __v_isRef: true },
  getManifest: () =>
    Promise.resolve({
      entries: [
        { path: '/Album', name: 'Album', is_dir: 1 },
        { path: '/a #.txt', name: 'a #.txt', is_dir: 0 },
        { path: '/Out', name: 'Out', is_dir: 1 },
      ],
    }),
}))

it('blocks descendants and keeps conflicting files selected after a batch move', async () => {
  const request = vi.fn((url: string, init?: RequestInit) =>
    Promise.resolve(
      init?.method === 'MOVE'
        ? new Response(null, { status: url.includes('Album') ? 201 : 412 })
        : Response.json({
            entries: [
              { is_dir: 1, path: '/Album/sub' },
              { is_dir: 1, path: '/Out' },
            ],
          }),
    ),
  )
  vi.stubGlobal('fetch', request)
  const wrapper = mount(HostFileManager, { global: { stubs: { teleport: true } } })
  try {
    await flushPromises()
    const [album, , file] = wrapper.findAll('[role="button"]')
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

    expect(button('Move here').attributes('disabled')).toBeDefined()
    const dialogButton = (label: string) => button(label, '[role="dialog"] button')
    await dialogButton('Album').trigger('click')
    await dialogButton('sub').trigger('click')
    expect(button('Move here').attributes('disabled')).toBeDefined()
    await dialogButton('SD Card').trigger('click')
    await dialogButton('Out').trigger('click')

    expect(button('Move here').attributes('disabled')).toBeUndefined()

    await button('Move here').trigger('click')
    await flushPromises()
    expect(request).toHaveBeenCalledWith('/files/a%20%23.txt', {
      method: 'MOVE',
      headers: { Destination: '/files/Out/a%20%23.txt', Overwrite: 'F' },
    })
    expect(refreshCardAfterChange).toHaveBeenCalledWith(new Set(['/Album', '/Out/Album']))
    expect(wrapper.text()).toContain('already exists')
    expect(wrapper.text()).toContain('Delete (1)')
  } finally {
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
})
