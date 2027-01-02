import { defineConfig, loadEnv, type ProxyOptions, type UserConfig } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Agent } from 'node:https'
import { isIPv4 } from 'node:net'
import * as tls from 'node:tls'
import { waveModelsDevPlugin } from './scripts/wave-models-dev'

// Older players may lack the RSS CA bundle. Restrict the dev server to
// known public feed providers, with no redirects or forwarded credentials.
const providers = new Set(['cloud.mave.digital', 'podster.fm', 'feeds.podcastmirror.com'])
async function localFeed(path: string) {
  const url = new URL(new URL(path, 'http://localhost').searchParams.get('url') || '')
  if (url.protocol !== 'https:' || url.port || !providers.has(url.hostname)) return null
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) })
  if (!response.ok || !response.body) return null
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 4 * 1024 * 1024) return null
    chunks.push(chunk)
  }
  const xml = Buffer.concat(chunks)
  return xml.includes('<channel') ? xml : null
}

// Development talks to a real gateway (the emulator or a player) through the
// dev server, so the page stays same-origin. The gateway admits only its own
// Host and Origin, which the proxy rewrites to the target.
function gatewayProxy(gateway: string, agent?: Agent): Record<string, ProxyOptions> {
  const base: ProxyOptions = {
    target: gateway,
    ...(agent && { agent }),
    changeOrigin: true,
    configure(proxy) {
      proxy.on('proxyReq', (request) => request.setHeader('origin', gateway))
      proxy.on('proxyReqWs', (request) => request.setHeader('origin', gateway))
    },
  }
  return {
    '/api': { ...base, ws: true },
    // The app's own origins.json, from Disc Player as the gateway serves it.
    '/origins.json': base,
  }
}

// Vite can also be started separately against an already-running local mock.
async function isMockGateway(gateway: string) {
  try {
    const res = await fetch(gateway + '/__mock/tree-reads', { redirect: 'error', signal: AbortSignal.timeout(750) })
    if (!res.ok) return false
    const data = (await res.json()) as { reads?: number }
    return Number.isInteger(data.reads)
  } catch {
    return false
  }
}

// The build is an app (combined-009): a folder copied into Apps/Disc Player on
// the card, served at / and at /apps/Disc%20Player/ with a strict CSP ('self'
// only): relative references, no inlined assets (data: URLs are blocked), no
// module-preload polyfill.
export default defineConfig(async ({ mode, command }): Promise<UserConfig> => {
  const { DISC_GATEWAY, DISC_CARD_HOST, DISC_GATEWAY_IP } = loadEnv(mode, process.cwd(), 'DISC_')
  const debug = mode === 'debug'
  const gateway = debug ? new URL(DISC_GATEWAY || 'http://fiio-host.local').origin : DISC_GATEWAY
  // Keep the hostname for TLS and Host even when system DNS points at another network.
  let agent: Agent | undefined
  if (debug && gateway.startsWith('https://')) {
    if (DISC_GATEWAY_IP && !isIPv4(DISC_GATEWAY_IP)) throw Error('DISC_GATEWAY_IP must be an IPv4 address')
    agent = new Agent({
      ...(typeof tls.getCACertificates === 'function' && {
        ca: [...tls.getCACertificates('default'), ...tls.getCACertificates('system')],
      }),
      ...(DISC_GATEWAY_IP && {
        family: 4,
        lookup: (_host, _options, callback) => callback(null, DISC_GATEWAY_IP, 4),
      }),
    })
  }
  const proxy = gateway ? gatewayProxy(gateway, agent) : undefined
  if (agent && proxy) {
    // A top-level Basic auth challenge covers both /api/ and /files/.
    proxy['/host-login'] = { ...proxy['/api'], ws: false, rewrite: () => '/api/usb' }
  }
  // The Host serves card files directly and identifies its HTML shell to registerCardMode.
  const cardHost = (debug || DISC_CARD_HOST === '1') && !!proxy
  const mockFiles =
    command === 'serve' &&
    mode === 'development' &&
    !cardHost &&
    gateway &&
    /^http:\/\/127\.0\.0\.1:\d+$/.test(gateway) &&
    (process.env.DISC_MOCK_FILES === '1' || (await isMockGateway(gateway)))
  if (cardHost) proxy['/files/'] = { ...proxy['/api'], ws: false }
  return {
    base: './',
    // `public/` is copied into dist/ (Host web/ and release web.tar). Wave
    // weights are generated into ignored work/wave-models and served only by
    // the dev middleware below at /models/, never from public/.
    publicDir: 'public',
    define: { 'import.meta.env.VITE_MOCK_FILES': JSON.stringify(mockFiles ? '1' : '0') },
    plugins: [
      vue(),
      tailwindcss(),
      waveModelsDevPlugin(),
      {
        name: 'demo-card-files',
        apply: 'serve',
        async configureServer(server) {
          if (!mockFiles) return
          const { demoFiles } = await import('./tests/e2e/fixtures/demoFiles')
          server.middlewares.use(demoFiles())
        },
      },
      {
        name: 'local-podcast-feeds',
        apply: 'serve',
        configureServer(server) {
          if (!cardHost || debug) return
          server.middlewares.use('/api/podcasts/proxy', (req, res, next) => {
            if (req.method !== 'GET') {
              next()
              return
            }
            void localFeed(req.url || '/').then(
              (xml) => {
                if (!xml) {
                  next()
                  return
                }
                res.writeHead(200, {
                  'Content-Type': 'text/plain; charset=utf-8',
                  'X-Content-Type-Options': 'nosniff',
                  'Cache-Control': 'no-store',
                })
                res.end(xml)
              },
              () => next(),
            )
          })
        },
      },
      {
        name: 'usb-offline-shell',
        writeBundle(options, bundle) {
          const dir = options.dir
          if (!dir) throw Error('Missing USB bundle directory')
          const worker = join(dir, 'usb-worker.js')
          const files = [
            'index.html',
            'theme.js',
            'favicon.svg',
            ...Object.keys(bundle).filter((name) => name.startsWith('assets/')),
          ]
          const hash = createHash('sha256')
          for (const file of files) hash.update(file).update(readFileSync(join(dir, file)))
          const shell = { version: hash.digest('hex'), files }
          writeFileSync(
            worker,
            readFileSync(worker, 'utf8').replace('const shell = null', 'const shell = ' + JSON.stringify(shell)),
          )
        },
      },
    ],
    build: {
      target: 'es2022',
      assetsInlineLimit: 0,
      modulePreload: { polyfill: false },
      sourcemap: false,
      // Card mode runs inside the page (src/cardmode/client.ts), so the SPA
      // needs no second entry and works over plain HTTP without a service worker.
    },
    server: { proxy, headers: cardHost ? { 'X-Fio-Disc-Host': '1' } : undefined },
  }
})
