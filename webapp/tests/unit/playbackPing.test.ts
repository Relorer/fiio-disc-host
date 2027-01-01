/**
 * The playback keep-alive POST: one bodyless request to the selected Host in
 * card mode and on a hosted page, keeping the transport's address, headers
 * and abort signal, without reading a 204 body.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cardAudioUrl, cardCoverUrl, cardFetch } from '../../src/cardmode/client'
import { installCardTransport } from '../../src/gateway/address'
import { pingPlayback } from '../../src/gateway/playbackPing'

describe('playback ping', () => {
  const realFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = realFetch
    installCardTransport(null)
    vi.unstubAllEnvs()
  })

  it('sends one bodyless POST through the card transport and leaves the 204 body unread', async () => {
    installCardTransport({ fetch: cardFetch, audioUrl: cardAudioUrl, coverUrl: cardCoverUrl })
    const calls: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: input instanceof Request ? input.url : String(input), init })
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    const controller = new AbortController()
    const response = await pingPlayback(controller.signal)
    expect(response.status).toBe(204)
    expect(response.bodyUsed).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/playback/ping')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.signal).toBe(controller.signal)
    expect(calls[0]?.init.body).toBeUndefined()
    expect(calls[0]?.init.headers).toBeUndefined()
  })

  it('reaches the selected player address from a hosted page, not the page origin', async () => {
    vi.resetModules()
    vi.stubEnv('VITE_HOSTED', '1')
    const address = await import('../../src/gateway/address')
    const { pingPlayback: hostedPing } = await import('../../src/gateway/playbackPing')
    expect(address.setGatewayBase('192.168.1.20:7870')).toBe(true)
    const calls: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: input instanceof Request ? input.url : String(input), init })
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    const controller = new AbortController()
    const response = await hostedPing(controller.signal)
    expect(response.status).toBe(204)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://192.168.1.20:7870/api/playback/ping')
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      signal: controller.signal,
      targetAddressSpace: 'local',
    })
    expect(calls[0]?.init).not.toHaveProperty('credentials')
    expect(calls[0]?.init).not.toHaveProperty('body')
  })

  it('keeps the same-origin path when no card transport is installed', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: input instanceof Request ? input.url : String(input), init })
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    expect((await pingPlayback()).status).toBe(204)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/playback/ping')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.signal).toBeUndefined()
  })
})
