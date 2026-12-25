/**
 * The card-mode registration gate: the worker is only registered when the
 * origin's SPA shell carries the Host marker header, so a player gateway or
 * the test mock keeps its own /api/* untouched.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { registerCardMode } from '../../src/cardmode/register'

describe('card-mode registration', () => {
  const realFetch = globalThis.fetch
  const realNavigator = globalThis.navigator
  const realDocument = globalThis.document
  const registers: string[] = []

  /** Serve the shell with these response headers (or refuse the fetch). */
  function stub(headers: Record<string, string> | 'throws', secure = true): void {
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
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: secure ? { serviceWorker: { register: register } } : {},
    })
  }
  const register = (script: string): Promise<unknown> => {
    registers.push(script)
    return Promise.resolve({})
  }

  afterEach(() => {
    globalThis.fetch = realFetch
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: realNavigator })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: realDocument })
    registers.length = 0
  })

  it('registers when the shell carries the Host marker', async () => {
    stub({ 'x-fio-disc-host': '1', 'content-type': 'text/html' })
    await registerCardMode()
    expect(registers).toEqual(['http://127.0.0.1:4870/cardmode-sw.js'])
  })

  it('stays out of a shell without the marker (a player gateway)', async () => {
    stub({ 'content-type': 'text/html' })
    await registerCardMode()
    expect(registers).toEqual([])
  })

  it('stays out of an unrelated marker value', async () => {
    stub({ 'x-fio-disc-host': '0' })
    await registerCardMode()
    expect(registers).toEqual([])
  })

  it('stays out when the probe cannot run', async () => {
    stub('throws')
    await registerCardMode()
    expect(registers).toEqual([])
  })

  it('does nothing where service workers are unavailable', async () => {
    stub({ 'x-fio-disc-host': '1' }, false)
    await registerCardMode()
    expect(registers).toEqual([])
  })
})
