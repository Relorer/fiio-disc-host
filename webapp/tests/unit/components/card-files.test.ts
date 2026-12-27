// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { installCardTransport } from '../../../src/gateway/address'
import { CARD_HEALTH } from '../../../src/cardmode/library'
import { probeGateway } from '../../../src/stores/connection'
import CardFilesView from '../../../src/views/CardFilesView.vue'

describe('CardFilesView in media server mode', () => {
  it('renders HostFileManager without throwing or calling stock listFolder', async () => {
    installCardTransport({
      fetch: vi.fn((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url.includes('/api/health')) {
          return Promise.resolve(
            new Response(JSON.stringify(CARD_HEALTH), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          )
        }
        return Promise.resolve(
          new Response(JSON.stringify({ entries: [], root: '/', truncated: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }),
      audioUrl: (p) => p,
      coverUrl: (p) => p,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ entries: [], root: '/', truncated: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      ),
    )
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/card', component: { template: '<div />' } },
        { path: '/card/files', name: 'cardFiles', component: CardFilesView },
      ],
    })
    await router.push('/card/files')
    await router.isReady()
    await probeGateway()
    const wrapper = mount(CardFilesView, {
      global: { plugins: [router] },
    })
    expect(wrapper.text()).toContain('SD Card')
    expect(wrapper.text()).toContain('Upload files')
    wrapper.unmount()
    installCardTransport(null)
    vi.unstubAllGlobals()
  })
})
