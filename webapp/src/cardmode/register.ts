/**
 * Enables card mode for the Host app: the page itself answers the gateway API
 * from the TF card (cardmode/client.ts), instead of a Service Worker.
 *
 * The Host serves over plain HTTP on the local network. Browsers only allow
 * Service Workers in a secure context (HTTPS or localhost), so a worker never
 * registered on a phone or another computer reaching the Disc by LAN address;
 * /api/health then 404'd and the player reported "The DISC service does not
 * answer". A page-local fetch transport has no such requirement and works on
 * every browser that can open the Host.
 *
 * Registration is gated on the backend actually being this app's media server:
 * the Host stamps its SPA shell (`GET /`, `/index.html`) with
 * `X-Fio-Disc-Host: 1`, while player gateways and the test mock serve the same
 * page without it. Re-fetching our own address always succeeds, so the gate
 * never shows up as a failed load in the page's error watch, and it stays exact
 * where the gateway API is shared (a player also answers a gateway socket, so
 * probing that would enable card mode against it too).
 */
import { installCardTransport } from '../gateway/address'
import { cardAudioUrl, cardCoverUrl, cardFetch } from './client'

export const HOST_MARKER = 'x-fio-disc-host'

/** True when this origin's SPA shell carries the Host marker. */
async function servedByHost(): Promise<boolean> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    const response = await fetch(document.baseURI, { signal: controller.signal })
    clearTimeout(timer)
    return response.headers.get(HOST_MARKER) === '1'
  } catch {
    return false
  }
}

export async function registerCardMode(): Promise<void> {
  try {
    if (!(await servedByHost())) return
    installCardTransport({ fetch: cardFetch, audioUrl: cardAudioUrl, coverUrl: cardCoverUrl })
  } catch (error) {
    console.warn('card-mode setup failed', error)
  }
}
