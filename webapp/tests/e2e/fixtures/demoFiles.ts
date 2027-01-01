import { readFileSync } from 'node:fs'
import type { Connect } from 'vite'
import { MockHost } from './hostFiles'
import { taggedWav } from './synthetic'

// Vite-only. Never resolve a user-provided path against the computer's disk.
export function demoFiles(): Connect.NextHandleFunction {
  const host = new MockHost(readFileSync('tests/e2e/fixtures/cover.png'))
  host.removeTree('/Conflicts')
  host.removeTree('/Empty')
  host.writeFile('/Music/Inner Space/Orbit.wav', taggedWav({ title: 'Orbit', artist: 'Forma', album: 'Inner Space' }))
  host.writeFile('/Music/Inner Space/cover.svg', readFileSync('tests/e2e/fixtures/demo-covers/cover-0.svg'))
  host.mkdir('/Downloads')
  return (req, res, next) => {
    if (!req.url?.startsWith('/files/')) {
      next()
      return
    }
    const url = new URL(req.url, 'http://mock')
    const method = req.method ?? 'GET'
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= 64 * 1024 * 1024) chunks.push(chunk)
    })
    req.on('end', () => {
      if (size > 64 * 1024 * 1024) {
        res.writeHead(413).end()
        return
      }
      try {
        const { status, headers, body } = host.handle(
          method,
          url,
          {
            destination: req.headersDistinct.destination?.[0],
            depth: req.headersDistinct.depth?.[0],
            'if-match': req.headers['if-match'],
            'if-none-match': req.headers['if-none-match'],
          },
          Buffer.concat(chunks),
        )
        res.writeHead(status, {
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          ...headers,
        })
        res.end(method === 'HEAD' ? undefined : body)
      } catch {
        res.writeHead(400).end()
      }
    })
  }
}
