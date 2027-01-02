import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createWaveModelsDevMiddleware,
  resolveWaveModelPath,
  waveModelsDevPlugin,
} from '../../scripts/wave-models-dev.ts'

const dirs = []
const servers = []
const DEV_COMMAND = 'npm run prepare:wave-models -- --out work/wave-models/wave-classifiers/v1 --profile lite'

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'disc-wave-models-'))
  dirs.push(dir)
  return dir
}

function write(root, name, content) {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

// fetch() normalizes `/models/../x` before sending; raw requests reach the
// middleware with traversal sequences intact, as an attacker would send them.
function rawGet(base, path) {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: url.hostname, port: url.port, path, method: 'GET' }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    request.on('error', reject)
    request.end()
  })
}

async function serve(middleware) {
  const server = createServer((req, res) => {
    middleware(req, res, () => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/plain')
      res.end('fallback')
    })
  })
  servers.push(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Wave model package dev serving', () => {
  it('serves the prepared package at /models/ with types, length and HEAD support', async () => {
    const webapp = tempDir()
    const root = join(webapp, 'work/wave-models')
    const manifest = JSON.stringify({ format: 'wave-model-package', version: 1, models: [] })
    write(root, 'wave-classifiers/v1/manifest.json', manifest)
    write(root, 'wave-classifiers/v1/runtime/ort.min.mjs', 'export const runtime = 1\n')
    write(root, 'wave-classifiers/v1/runtime/ort-wasm-simd-threaded.jsep.wasm', 'wasm-bytes')
    const base = await serve(createWaveModelsDevMiddleware(root))

    const manifestResponse = await fetch(`${base}/models/wave-classifiers/v1/manifest.json`)
    expect(manifestResponse.status).toBe(200)
    expect(manifestResponse.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(manifestResponse.headers.get('cache-control')).toBe('no-store')
    expect(await manifestResponse.text()).toBe(manifest)

    const runtime = await fetch(`${base}/models/wave-classifiers/v1/runtime/ort.min.mjs?v=1`)
    expect(runtime.status).toBe(200)
    expect(runtime.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await runtime.text()).toBe('export const runtime = 1\n')

    const wasm = await fetch(`${base}/models/wave-classifiers/v1/runtime/ort-wasm-simd-threaded.jsep.wasm`)
    expect(wasm.status).toBe(200)
    expect(wasm.headers.get('content-type')).toBe('application/wasm')

    const head = await fetch(`${base}/models/wave-classifiers/v1/manifest.json`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(manifest.length))
    expect(await head.text()).toBe('')

    const post = await fetch(`${base}/models/wave-classifiers/v1/manifest.json`, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })

  it('returns 404 for a missing package instead of the SPA fallback', async () => {
    const webapp = tempDir()
    const root = join(webapp, 'work/wave-models')
    mkdirSync(root, { recursive: true })
    const base = await serve(createWaveModelsDevMiddleware(root))

    for (const url of [
      '/models/wave-classifiers/v1/manifest.json',
      '/models/wave-classifiers/v1/runtime/ort.min.mjs',
      '/models/wave-classifiers/v1/',
      '/models/',
      '/models/wave-classifiers/v1',
    ]) {
      const response = await fetch(`${base}${url}`)
      expect(response.status, url).toBe(404)
      expect(await response.text(), url).not.toBe('fallback')
    }

    // A completely absent work/wave-models directory is also just 404.
    const absent = await serve(createWaveModelsDevMiddleware(join(webapp, 'missing')))
    const response = await fetch(`${absent}/models/wave-classifiers/v1/manifest.json`)
    expect(response.status).toBe(404)
  })

  it('rejects traversal, encoded traversal, backslashes, malformed encodings and symlink escapes', async () => {
    const webapp = tempDir()
    const root = join(webapp, 'work/wave-models')
    write(root, 'wave-classifiers/v1/manifest.json', '{}')
    write(webapp, 'secret.txt', 'secret')
    const outside = write(webapp, 'outside/model.onnx', 'outside')
    symlinkSync(outside, join(root, 'escape.onnx'))
    symlinkSync(join(webapp, 'outside'), join(root, 'escape-dir'))
    const base = await serve(createWaveModelsDevMiddleware(root))

    expect(resolveWaveModelPath(root, '/models/wave-classifiers/v1/manifest.json')).toBe(
      join(root, 'wave-classifiers/v1/manifest.json'),
    )
    for (const pathname of [
      '/models/../secret.txt',
      '/models/%2e%2e/secret.txt',
      '/models/..%2fsecret.txt',
      '/models/%2e%2e%2fsecret.txt',
      '/models/wave-classifiers/v1/../../../../secret.txt',
      '/models/..\\secret.txt',
      '/models/%E0%A4%A',
      '/models/',
      '/models',
    ]) {
      expect(resolveWaveModelPath(root, pathname), pathname).toBeNull()
    }
    for (const url of [
      '/models/../secret.txt',
      '/models/%2e%2e/secret.txt',
      '/models/..%2fsecret.txt',
      '/models/%2e%2e%2fsecret.txt',
      '/models/wave-classifiers/v1/../../../../secret.txt',
      '/models/..\\secret.txt',
      '/models/escape.onnx',
      '/models/escape-dir/model.onnx',
      '/models/%E0%A4%A',
      '/models/wave-classifiers/v1/%00manifest.json',
    ]) {
      const response = await rawGet(base, url)
      expect(response.status, url).toBe(404)
      expect(response.body, url).not.toContain('secret')
      expect(response.body, url).not.toContain('outside')
      expect(response.body, url).not.toBe('fallback')
    }
  })

  it('leaves non-/models requests to Vite', async () => {
    const root = tempDir()
    const base = await serve(createWaveModelsDevMiddleware(root))
    const response = await fetch(`${base}/modelsx/file.json`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fallback')
    const index = await fetch(`${base}/some/app/route`)
    expect(index.status).toBe(200)
    expect(await index.text()).toBe('fallback')
  })

  it('registers a serve-only Vite plugin rooted at work/wave-models', async () => {
    const webapp = tempDir()
    const manifest = JSON.stringify({ format: 'wave-model-package', version: 1, profile: 'lite' })
    write(join(webapp, 'work/wave-models'), 'wave-classifiers/v1/manifest.json', manifest)
    const plugin = waveModelsDevPlugin()
    expect(plugin.name).toBe('wave-models-dev')
    expect(plugin.apply).toBe('serve')
    let middleware = null
    plugin.configureServer({
      config: { root: webapp },
      middlewares: {
        use(handler) {
          middleware = handler
        },
      },
    })
    expect(middleware).toBeTypeOf('function')
    const base = await serve(middleware)
    const response = await fetch(`${base}/models/wave-classifiers/v1/manifest.json`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(manifest)
  })

  it('keeps docs, Vite config, package script and the DEV recovery hint on the same command', () => {
    const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
    const docs = read('../../docs/wave-classifiers.md')
    const clapView = read('../../src/views/ClapView.vue')
    const viteConfig = read('../../vite.config.ts')
    const pkg = JSON.parse(read('../../package.json'))

    expect(docs).toContain(DEV_COMMAND)
    expect(clapView).toContain(DEV_COMMAND)
    expect(docs).not.toContain('--out public/models/wave-classifiers')
    expect(clapView).not.toContain('--out public/models/wave-classifiers')
    expect(pkg.scripts['prepare:wave-models']).toBe('node scripts/prepare-wave-models.mjs')
    expect(viteConfig).toContain("publicDir: 'public'")
    expect(viteConfig).toContain("base: './'")
    expect(viteConfig).toContain('waveModelsDevPlugin()')
    expect(read('../../.gitignore').split('\n')).toContain('work/')
  })
})
