// Development-only serving of the prepared Wave model package. `work/` is
// ignored by Git and never copied into `dist/` (and therefore not into the
// Host `web/` or the release `web.tar`), unlike Vite's `public/` directory.
// Requests under `/models/` map to `work/wave-models/`, with a lexical and a
// real-path boundary check so `..`, encoded traversal and symlinks cannot
// leave the package root. Missing files stay 404 and never fall through to
// the SPA fallback.
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'

const MODELS_PREFIX = '/models/'

const MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.onnx': 'application/octet-stream',
}

/** Maps a raw `/models/...` pathname into the package root, or null when it escapes or is malformed. */
export function resolveWaveModelPath(modelsRoot: string, pathname: string): string | null {
  if (!pathname.startsWith(MODELS_PREFIX)) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname.slice(MODELS_PREFIX.length))
  } catch {
    return null
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null
  const root = resolve(modelsRoot)
  const target = resolve(root, decoded)
  if (target !== root && !target.startsWith(root + sep)) return null
  return target
}

function notFound(res: ServerResponse, head: boolean): void {
  res.statusCode = 404
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(head ? undefined : 'Not found\n')
}

export function createWaveModelsDevMiddleware(modelsRoot: string) {
  const root = resolve(modelsRoot)
  return (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void => {
    const raw = req.url ?? ''
    const queryIndex = raw.search(/[?#]/)
    const pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex)
    if (!pathname.startsWith(MODELS_PREFIX)) {
      next()
      return
    }
    const head = req.method === 'HEAD'
    if (req.method !== 'GET' && !head) {
      res.statusCode = 405
      res.setHeader('Allow', 'GET, HEAD')
      res.setHeader('Cache-Control', 'no-store')
      res.end()
      return
    }
    const target = resolveWaveModelPath(root, pathname)
    if (!target) {
      notFound(res, head)
      return
    }
    let realRoot: string
    let realTarget: string
    try {
      realRoot = realpathSync(root)
      realTarget = realpathSync(target)
    } catch {
      notFound(res, head)
      return
    }
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      notFound(res, head)
      return
    }
    let info
    try {
      info = statSync(realTarget)
    } catch {
      notFound(res, head)
      return
    }
    if (!info.isFile()) {
      notFound(res, head)
      return
    }
    res.statusCode = 200
    res.setHeader('Content-Type', MIME[extname(realTarget).toLowerCase()] ?? 'application/octet-stream')
    res.setHeader('Content-Length', String(info.size))
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (head) {
      res.end()
      return
    }
    createReadStream(realTarget)
      .on('error', () => {
        if (!res.headersSent) {
          res.statusCode = 500
          res.end()
        } else {
          res.destroy()
        }
      })
      .pipe(res)
  }
}

/** Vite dev-server plugin: serves `work/wave-models` at `/models/` only when serving. */
export function waveModelsDevPlugin(modelsRoot?: string): Plugin {
  return {
    name: 'wave-models-dev',
    apply: 'serve',
    configureServer(server) {
      const root = modelsRoot ?? resolve(server.config.root, 'work/wave-models')
      server.middlewares.use(createWaveModelsDevMiddleware(root))
    },
  }
}
