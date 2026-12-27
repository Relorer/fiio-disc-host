// Route requests from the paired tab, including native audio, artwork and lazy imports.
// Vite embeds only the static UI. Never cache API responses or card files.
const shell = null
const prefix = 'disc-usb-shell-'
const cacheName = prefix + shell?.version
const shellUrls = shell ? shell.files.map((name) => new URL(name, self.registration.scope).href) : []
async function install() {
  if (shell) {
    const cache = await caches.open(cacheName)
    await cache.addAll(shellUrls.map((url) => new Request(url, { cache: 'reload' })))
  }
  await self.skipWaiting()
}
self.addEventListener('install', (event) => event.waitUntil(install()))
async function activate() {
  if (shell) {
    for (const name of await caches.keys()) {
      if (name.startsWith(prefix) && name !== cacheName) await caches.delete(name)
    }
  }
  await self.clients.claim()
}
self.addEventListener('activate', (event) => event.waitUntil(activate()))

async function staticResponse(request, path) {
  // Prefer a fresh entry point online, but bound the wait for a sleeping radio.
  if (request.mode === 'navigate') {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 2000)
    try {
      const response = await fetch(request, { signal: controller.signal })
      if (response.status < 500) return response
    } catch {
      /* offline */
    } finally {
      clearTimeout(timeout)
    }
  }
  const cached = await caches.match(path, { cacheName })
  return cached || fetch(request)
}
self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  const matchUrl =
    url.pathname === '/'
      ? new URL('index.html', self.registration.scope).href
      : new URL(url.pathname, self.location.origin).href
  if (shell && url.origin === self.location.origin && request.method === 'GET' && shellUrls.includes(matchUrl)) {
    event.respondWith(staticResponse(request, matchUrl))
    return
  }
  if (
    url.origin !== self.location.origin ||
    !event.clientId ||
    request.mode === 'navigate' ||
    (url.pathname.startsWith('/api/usb') && url.pathname !== '/api/usb/certificate.cer')
  )
    return
  event.respondWith(route(event.clientId, request))
})

async function route(id, request) {
  const tab = await self.clients.get(id)
  if (!tab) return fetch(request)
  const { port1, port2 } = new MessageChannel()
  const response = new Promise((resolve, reject) => {
    let timer = setTimeout(() => resolve(null), 1500)
    port1.onmessage = ({ data }) => {
      clearTimeout(timer)
      if (data === 'ready') {
        timer = setTimeout(() => reject(Error('USB timeout')), 180000)
        request.arrayBuffer().then(
          (body) =>
            port1.postMessage(
              {
                url: request.url,
                method: request.method,
                headers: [...request.headers],
                body,
              },
              [body],
            ),
          reject,
        )
      } else if (data === 'offline') resolve(null)
      else if (!data) reject(Error('USB request failed'))
      else resolve(new Response(data.body, data))
    }
  })
  tab.postMessage('disc-usb-request', [port2])
  try {
    return (await response) || fetch(request)
  } finally {
    port1.close()
  }
}
