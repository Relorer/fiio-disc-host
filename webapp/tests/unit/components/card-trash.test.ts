// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from '../../../src/i18n'
import { probeGateway } from '../../../src/stores/connection'
import CardTrashView from '../../../src/views/CardTrashView.vue'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('CardTrashView', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('keeps ordinary and legacy trash entries without a macOS cleanup section or cleanup request', async () => {
    chooseLocale('en')
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        calls.push(url)
        if (url === '/api/health') {
          return Promise.resolve(
            json({ api: 1, controlActive: false, readOnly: false, media: true, store: true, trash: true }),
          )
        }
        if (url === '/api/trash') {
          return Promise.resolve(
            json({
              entries: [
                {
                  id: 1,
                  path: '/tmp/sdcard/Album/a.flac',
                  kind: 'file',
                  bytes: 1024,
                  files: 1,
                  trashed: 1_717_200_000,
                  complete: true,
                },
                {
                  id: 2,
                  path: '/tmp/sdcard',
                  kind: 'leftovers',
                  bytes: 2048,
                  files: 3,
                  trashed: 1_717_200_000,
                  complete: true,
                },
              ],
              count: 2,
              bytes: 3072,
              truncated: false,
            }),
          )
        }
        return Promise.resolve(new Response('not found', { status: 404 }))
      }),
    )

    expect(await probeGateway()).toBe(true)
    const wrapper = mount(CardTrashView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } },
    })
    await flushPromises()

    expect(wrapper.find('[data-testid="leftovers"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('macOS')
    const rows = wrapper.findAll('[data-testid="trash-list"] li')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.text()).toContain('a.flac')
    expect(rows[1]?.text()).toContain('3 files')
    expect(rows[1]?.text()).not.toContain('Card')
    expect(rows[1]?.text()).toContain('From the card')
    expect(rows[1]?.findAll('button').map((button) => button.text())).toEqual(['Restore', 'Delete permanently'])
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    await rows[1]?.findAll('button')[1]?.trigger('click')
    expect(confirm).toHaveBeenCalledWith('Delete “3 files” for good? It cannot be restored.')
    expect(calls).toContain('/api/trash')
    expect(calls.some((url) => url.includes('/api/card/leftovers'))).toBe(false)
    wrapper.unmount()
  })
})
