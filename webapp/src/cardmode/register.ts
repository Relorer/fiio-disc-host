/**
 * Registers the card-mode service worker, so the SPA talks to the card
 * instead of a player gateway. Never blocks or breaks the boot: an
 * unsupported browser, an insecure origin or a failed registration is only
 * logged (the app then behaves as against any other gateway).
 */
export function registerCardMode(): void {
  // Service workers need a secure context; on a plain-HTTP host the property
  // is absent and the app simply keeps probing the network.
  if (!('serviceWorker' in navigator)) return
  try {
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
