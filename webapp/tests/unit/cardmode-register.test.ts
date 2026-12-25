/**
 * The card-mode gate: page-local card transport is installed only when the
 * origin's SPA shell carries the Host marker header, so a player gateway or
 * the test mock keeps its own /api/* untouched. No Service Worker is needed:
 * the Host is plain HTTP, where browsers refuse worker registration.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { cardTransport, installCardTransport } from '../../src/gateway/address'
import { registerCardMode } from '../../src/cardmode/register'

describe('card-mode registration', () => {
  const realFetch = globalThis.fetch
  const realDocument = globalThis.document

  /** Serve the shell with these response headers (or refuse the fetch). */
  function stub(headers: Record<string, string> | 'throws'): void {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { baseURI: 'http://127.0.0.1:4870/' },
    })
    globalThis.fetch = (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input)
      if (headers === 'throws') return Promise.reject(new TypeError('offline'))
      if (url !== 'http://127.0.0.1:4870/') return Promise.resolve(new Response('', { status: 404 }))
      return Promise.resolve(new Response('<!doctype html>', { status: 200, headers }))
    }
  }

  afterEach(() => {
    globalThis.fetch = realFetch
    Object.defineProperty(globalThis, 'document', { configurable: true, value: realDocument })
    installCardTransport(null)
  })

  it('installs the card transport when the shell carries the Host marker', async () => {
    stub({ 'x-fio-disc-host': '1', 'content-type': 'text/html' })
    await registerCardMode()
    expect(cardTransport()).not.toBeNull()
    const response = await cardTransport()?.fetch('/api/health')
    expect(response?.status).toBe(200)
    expect(await response?.json()).toMatchObject({ api: 1, mediaServer: true })
    expect(cardTransport()?.audioUrl('/Music/a b.flac')).toBe('/files/Music/a%20b.flac')
  })

  it('stays out of a shell without the marker (a player gateway)', async () => {
    stub({ 'content-type': 'text/html' })
    await registerCardMode()
    expect(cardTransport()).toBeNull()
  })

  it('stays out of an unrelated marker value', async () => {
    stub({ 'x-fio-disc-host': '0' })
    await registerCardMode()
    expect(cardTransport()).toBeNull()
  })

  it('stays out when the probe cannot run', async () => {
    stub('throws')
    await registerCardMode()
    expect(cardTransport()).toBeNull()
  })
})
