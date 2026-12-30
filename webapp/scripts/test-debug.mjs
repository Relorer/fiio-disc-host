import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { createServer as createVite } from 'vite'

test('debug serves the app and forwards Host requests intact', async (t) => {
  const backend = createServer((req, res) => {
    res.end(
      JSON.stringify({ url: req.url, host: req.headers.host, origin: req.headers.origin, range: req.headers.range }),
    )
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => backend.close())
  const host = '127.0.0.1:' + backend.address().port
  process.env.DISC_GATEWAY = 'http://' + host + '/'
  const vite = await createVite({
    mode: 'debug',
    server: { host: '127.0.0.1', port: 0 },
    optimizeDeps: { noDiscovery: true },
  })
  t.after(() => vite.close())
  await vite.listen()
  const url = vite.resolvedUrls.local[0]
  const shell = await fetch(url)
  assert.equal(shell.headers.get('x-fio-disc-host'), '1')
  assert.match(await shell.text(), /src\/main.ts/)
  for (const path of ['api/health', 'files/Music/a%20b.mp3', 'origins.json', 'api/podcasts/proxy?url=test']) {
    const response = await fetch(url + path, { headers: { Range: 'bytes=0-15', Origin: url } })
    assert.deepEqual(await response.json(), { url: '/' + path, host, origin: 'http://' + host, range: 'bytes=0-15' })
  }
})
