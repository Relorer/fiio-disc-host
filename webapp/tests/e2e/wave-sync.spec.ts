import { expect, type BrowserContext, type Page, type Route } from '@playwright/test'
import { test } from './fixtures'
import { taggedWav } from './fixtures/synthetic'
import { waveIndexJson, waveModelManifest, type WaveSeedEntry } from './waveFixtures'

const PATHS = ['/Music/One.wav', '/Music/Two.wav', '/Music/Three.wav'] as const
const BASE_MTIME = 1_700_000_000
const WAV_DURATION_MS = 100

const TRACK_INFO = PATHS.map((path, index) => ({
  path,
  title: path.slice(path.lastIndexOf('/') + 1, -4),
  mtime: BASE_MTIME + index,
}))

function trackSig(index: number): { durationMs: number; addedAt: number } {
  return { durationMs: WAV_DURATION_MS, addedAt: BASE_MTIME + index }
}

const SEED: WaveSeedEntry[] = [
  {
    path: PATHS[0],
    ...trackSig(0),
    ast: { 137: 0.8, 276: 0.7, 0: 0.5 },
    language: 'foreign',
    lyrics: 'absent',
  },
  {
    path: PATHS[1],
    ...trackSig(1),
    ast: { 137: 0.8, 279: 0.75, 2: 0.5 },
    language: 'ru',
    lyrics: 'absent',
  },
  {
    path: PATHS[2],
    ...trackSig(2),
    ast: { 137: 0.8, 280: 0.8, 245: 0.6, 0: 0.5 },
    language: 'foreign',
    lyrics: 'absent',
  },
]

interface WaveServerState {
  body: string | null
  etag: string | null
  version: number
  gets: number
  puts: number
  offline: boolean
  gate: Promise<void> | null
}

interface WaveServer {
  state: WaveServerState
  handle: (route: Route) => Promise<void>
  hold: () => () => void
}

function createWaveServer(initial: WaveSeedEntry[] | null): WaveServer {
  const state: WaveServerState = {
    body: initial ? waveIndexJson(initial) : null,
    etag: initial ? '"wave-1"' : null,
    version: initial ? 1 : 0,
    gets: 0,
    puts: 0,
    offline: false,
    gate: null,
  }
  let release: (() => void) | null = null
  const hold = (): (() => void) => {
    state.gate = new Promise<void>((resolve) => {
      release = () => {
        state.gate = null
        resolve()
      }
    })
    return () => {
      release?.()
      release = null
    }
  }
  const handle = async (route: Route): Promise<void> => {
    const request = route.request()
    const method = request.method()
    if (state.offline) return route.abort('failed')
    if (method === 'GET') {
      state.gets++
      if (state.gate) await state.gate
      if (state.etag && request.headers()['if-none-match'] === state.etag) {
        return route.fulfill({ status: 304, headers: { ETag: state.etag } })
      }
      if (!state.body) return route.fulfill({ status: 204 })
      return route.fulfill({
        status: 200,
        headers: { ETag: state.etag ?? '"wave"', 'Content-Type': 'application/json' },
        body: state.body,
      })
    }
    if (method === 'PUT') {
      const ifMatch = request.headers()['if-match']
      const ifNone = request.headers()['if-none-match']
      if (state.etag) {
        if (ifMatch !== state.etag) return route.fulfill({ status: 412 })
      } else if (ifNone !== '*') {
        return route.fulfill({ status: 412 })
      }
      state.body = request.postData() ?? ''
      state.version++
      state.puts++
      state.etag = `"wave-${state.version}"`
      return route.fulfill({ status: 200, headers: { ETag: state.etag } })
    }
    return route.fulfill({ status: 405 })
  }
  return { state, handle, hold }
}

interface HostOptions {
  waveIndexingEnabled?: boolean
  server: WaveServer
  modelRequests: string[]
}

async function setupHostContext(context: BrowserContext, baseURL: string, options: HostOptions): Promise<void> {
  const origin = new URL(baseURL).origin
  const wavs = new Map<string, Buffer>()
  const entries = TRACK_INFO.map((info) => {
    const wav = taggedWav({ title: info.title, artist: 'Test', album: 'Sync' })
    wavs.set(info.path, wav)
    return {
      name: info.path.slice(info.path.lastIndexOf('/') + 1),
      path: info.path,
      size: wav.length,
      mtime: info.mtime,
      is_dir: false,
    }
  })
  await context.addInitScript(
    ({ enabled }) => {
      localStorage.setItem('disc-player.language', 'en')
      localStorage.setItem(
        'fiio-disc-host.wave-preferences.v2',
        JSON.stringify({ mood: 'energetic', language: 'any', familiarity: 'balanced', activity: 'any' }),
      )
      localStorage.setItem('fiio-disc-host.wave-indexing.v1', enabled ? '1' : '0')
      Math.random = () => 0
    },
    { enabled: options.waveIndexingEnabled === true },
  )
  await context.route(origin + '/', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await context.route('**/api/wave/index', options.server.handle)
  await context.route('**/models/**', (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/manifest.json')) {
      return route.fulfill({ json: waveModelManifest() })
    }
    options.modelRequests.push(url.pathname)
    return route.fulfill({ status: 404, body: '' })
  })
  await context.route('**/api/manifest*', (route) => route.fulfill({ json: { entries, root: '/', truncated: false } }))
  await context.route('**/files/**', (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname.replace(/^\/files/, ''))
    const wav = wavs.get(path)
    if (!wav) return route.fulfill({ status: 404, body: '' })
    return route.fulfill({ contentType: 'audio/wav', body: wav })
  })
  await context.route('**/api/usb', (route) => route.fulfill({ json: { enabled: false } }))
  await context.route('**/api/host/state', (route) => {
    if (route.request().method() === 'PUT') return route.fulfill({ json: {} })
    return route.fulfill({ json: { version: 1 } })
  })
}

const featureHeading = (page: Page) => page.locator('section.wave-feature h2')
const coverage = (page: Page) => page.getByTestId('wave-coverage')

test('shares Wave results between two browsers without running inference again', async ({ browser, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  if (!baseURL) throw new Error('Missing baseURL')
  const server = createWaveServer(SEED)
  const modelRequests: string[] = []
  const contextA = await browser.newContext({ baseURL, bypassCSP: true })
  const contextB = await browser.newContext({ baseURL, bypassCSP: true })
  try {
    await setupHostContext(contextA, baseURL, { server, modelRequests, waveIndexingEnabled: true })
    await setupHostContext(contextB, baseURL, { server, modelRequests, waveIndexingEnabled: true })
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()

    await pageA.goto('/#/wave')
    await expect(featureHeading(pageA)).toHaveText('Three')
    await expect(coverage(pageA)).toContainText('3 of 3')

    // The second browser reads the same player index and never computes results itself.
    await pageB.goto('/#/wave')
    await expect(featureHeading(pageB)).toHaveText('Three')
    await expect(coverage(pageB)).toContainText('3 of 3')

    expect(server.state.gets).toBeGreaterThanOrEqual(2)
    expect(modelRequests).toEqual([])
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('keeps the wave neutral with an empty index and makes no model requests', async ({ browser, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  if (!baseURL) throw new Error('Missing baseURL')
  const server = createWaveServer(null)
  const modelRequests: string[] = []
  const context = await browser.newContext({ baseURL, bypassCSP: true })
  try {
    await setupHostContext(context, baseURL, { server, modelRequests, waveIndexingEnabled: false })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto('/#/wave')
    await expect(featureHeading(page)).toHaveText('One')
    await expect(coverage(page)).toContainText('0 of 3')
    expect(server.state.gets).toBe(0)
    expect(server.state.puts).toBe(0)
    expect(modelRequests).toEqual([])
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
})

test('refreshes the preview after late hydration without rerunning inference', async ({ browser, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  if (!baseURL) throw new Error('Missing baseURL')
  const server = createWaveServer(SEED)
  const release = server.hold()
  const modelRequests: string[] = []
  const context = await browser.newContext({ baseURL, bypassCSP: true })
  try {
    await setupHostContext(context, baseURL, { server, modelRequests, waveIndexingEnabled: true })
    const page = await context.newPage()
    await page.goto('/#/wave')
    // Before the player index arrives, every classifier axis is strictly neutral.
    await expect(featureHeading(page)).toHaveText('One')
    await expect(coverage(page)).toContainText('0 of')

    release()
    await expect(featureHeading(page)).toHaveText('Three')
    await expect(coverage(page)).toContainText('3 of 3')
    expect(modelRequests).toEqual([])
  } finally {
    await context.close()
  }
})
