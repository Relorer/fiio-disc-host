// Route requests from the paired tab, including native audio, artwork and lazy imports.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (
    url.origin !== self.location.origin ||
    !event.clientId ||
    request.mode === 'navigate' ||
    url.pathname.startsWith('/api/usb')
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
