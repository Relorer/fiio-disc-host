/**
 * Registers the card-mode service worker, so the SPA talks to the card
 * instead of a player gateway. Never blocks or breaks the boot: an
 * unsupported browser, an insecure origin or a failed registration is only
 * logged (the app then behaves as against any other gateway).
 *
 * Registration is gated on the backend actually being this app's media
 * server: the Host stamps its SPA shell with the `X-Fio-Disc-Host` header
 * (app/src/http_server.c), while player gateways and the test mock serve
 * the same page without it. Re-fetching our own address always succeeds, so
 * the gate never shows up as a failed load in the page's error watch, and
 * it stays exact where the gateway API is shared (a player also answers a
 * gateway socket, so probing that would register against it too). Once
 * registered the worker serves the same shell and keeps its own marker, so
 * later loads keep it.
 */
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
  // Service workers need a secure context; on a plain-HTTP host the property
  // is absent and the app simply keeps probing the network.
  if (!('serviceWorker' in navigator)) return
  try {
    if (!(await servedByHost())) return
    // Relative to the app root (index.html), so the worker and its scope sit
    // beside the SPA whether it is served at / or under a sub-path.
    const script = new URL('cardmode-sw.js', document.baseURI)
    void navigator.serviceWorker
      .register(script.href, { type: 'module' })
      .catch((error: unknown) => console.warn('card-mode service worker registration failed', error))
  } catch (error) {
    console.warn('card-mode service worker registration failed', error)
  }
}
