import { expect, type BrowserContext, type Route } from '@playwright/test'
import { test } from './fixtures'
import { taggedWav } from './fixtures/synthetic'

const MODEL = 'Xenova/clap-htsat-unfused'
const KEY_WIDE = `${MODEL}::q8::3x10s`
const KEY_FAST = `${MODEL}::q8::1x10s`
const TRACKS = ['/Music/One.wav', '/Music/Two.wav', '/Music/Three.wav'] as const

interface ClapServerState {
  body: string | null
  etag: string | null
  version: number
  puts: number
  offline: boolean
  rejectTooLarge: boolean
}

interface ClapServer {
  state: ClapServerState
  handle: (route: Route) => Promise<void>
}

function createClapServer(): ClapServer {
  const state: ClapServerState = {
    body: null,
    etag: null,
    version: 0,
    puts: 0,
    offline: false,
    rejectTooLarge: false,
  }
  const handle = async (route: Route): Promise<void> => {
    const request = route.request()
    const method = request.method()
    const headers = request.headers()
    if (state.offline) return route.abort('failed')
    if (method === 'GET') {
      if (state.etag && headers['if-none-match'] === state.etag) {
        return route.fulfill({ status: 304, headers: { ETag: state.etag } })
      }
      if (!state.body) return route.fulfill({ status: 204 })
      return route.fulfill({
        status: 200,
        headers: { ETag: state.etag ?? '"clap"', 'Content-Type': 'application/json' },
        body: state.body,
      })
    }
    if (method === 'PUT') {
      if (state.rejectTooLarge) return route.fulfill({ status: 413, body: 'CLAP index exceeds 16 MiB.' })
      const ifMatch = headers['if-match']
      const ifNone = headers['if-none-match']
      if (state.etag) {
        if (ifMatch !== state.etag) return route.fulfill({ status: 412 })
      } else if (ifNone !== '*') {
        return route.fulfill({ status: 412 })
      }
      state.body = request.postData() ?? ''
      state.version++
      state.puts++
      state.etag = `"clap-${state.version}"`
      return route.fulfill({ status: 200, headers: { ETag: state.etag } })
    }
    return route.fulfill({ status: 405 })
  }
  return { state, handle }
}

interface ClapMapSnapshot {
  activeProfileKey: string
  profiles: Record<string, { generation: string; entries: Record<string, unknown> } | undefined>
}

function serverSnapshot(server: ClapServer): ClapMapSnapshot {
  if (!server.state.body) throw new Error('No CLAP index stored on the simulated host')
  return JSON.parse(server.state.body) as ClapMapSnapshot
}

function vector(seed: number): number[] {
  const out = new Array<number>(512).fill(0)
  out[seed % 512] = 1
  out[(seed + 1) % 512] = 0.25
  return out
}

function importFile(profile: { dtype: 'q8'; windows: 1 | 3 }, paths: string[], seed: number): string {
  const profileKey = `${MODEL}::${profile.dtype}::${profile.windows}x10s`
  const entries = Object.fromEntries(
    paths.map((path, index) => [path, { sig: '1000:1', v: vector(seed + index), at: 1_700_000_000 + index }]),
  )
  return JSON.stringify({
    version: 2,
    profile: { model: MODEL, ...profile },
    profileKey,
    model: MODEL,
    dim: 512,
    entries,
  })
}

async function setupHostContext(
  context: BrowserContext,
  baseURL: string,
  server: ClapServer,
  modelRequests: string[],
): Promise<void> {
  const origin = new URL(baseURL).origin
  const wavs = new Map<string, Buffer>()
  const entries = TRACKS.map((path, index) => {
    const wav = taggedWav({ title: path.slice(path.lastIndexOf('/') + 1, -4), artist: 'Test', album: 'Sync' })
    wavs.set(path, wav)
    return {
      name: path.slice(path.lastIndexOf('/') + 1),
      path,
      size: wav.length,
      mtime: 1_700_000_000 + index,
      is_dir: false,
    }
  })
  await context.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await context.route(origin + '/', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await context.route('**/api/clap/index', server.handle)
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
  await context.route(/cdn\.jsdelivr\.net|huggingface\.co|hf\.co/, (route) => {
    modelRequests.push(route.request().url())
    return route.abort()
  })
}

test('CLAP index is shared between two independent browsers', async ({ browser, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  if (!baseURL) throw new Error('Missing baseURL')
  const server = createClapServer()
  const modelRequests: string[] = []
  const contextA = await browser.newContext({ baseURL })
  const contextB = await browser.newContext({ baseURL })
  try {
    await setupHostContext(contextA, baseURL, server, modelRequests)
    await setupHostContext(contextB, baseURL, server, modelRequests)
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()
    const statusA = pageA.getByTestId('clap-sync-status')
    const statusB = pageB.getByTestId('clap-sync-status')

    // A imports two 512-d profile files into its own browser store.
    await pageA.goto('/#/clap')
    await expect(pageA.getByTestId('clap-stat-total')).toHaveText('3')
    await expect(statusA).toHaveAttribute('data-phase', 'synced')
    await pageA.locator('input[type=file][accept="application/json,.json"]').setInputFiles({
      name: 'wide.json',
      mimeType: 'application/json',
      buffer: Buffer.from(importFile({ dtype: 'q8', windows: 3 }, ['/Music/One.wav', '/Music/Two.wav'], 1)),
    })
    await expect(pageA.getByTestId('clap-active-profile')).toHaveText('q8 · 3×10s')
    await expect(pageA.getByTestId('clap-stat-indexed')).toHaveText('2')
    await expect(statusA).toHaveAttribute('data-phase', 'synced')
    await expect(statusA).toHaveAttribute('data-pending', 'false')
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_WIDE]?.entries ?? {}).length).toBe(2)

    await pageA.locator('input[type=file][accept="application/json,.json"]').setInputFiles({
      name: 'fast.json',
      mimeType: 'application/json',
      buffer: Buffer.from(importFile({ dtype: 'q8', windows: 1 }, ['/Music/One.wav'], 11)),
    })
    await expect(pageA.getByTestId('clap-active-profile')).toHaveText('q8 · 1×10s')
    await expect(pageA.getByTestId('clap-stat-indexed')).toHaveText('1')
    await expect(statusA).toHaveAttribute('data-phase', 'synced')
    await expect(statusA).toHaveAttribute('data-pending', 'false')
    await expect.poll(() => serverSnapshot(server).activeProfileKey).toBe(KEY_FAST)
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_FAST]?.entries ?? {}).length).toBe(1)
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_WIDE]?.entries ?? {}).length).toBe(2)

    // B has no IndexedDB copy: it gets the selection and counts from the player map.
    await pageB.goto('/#/clap')
    await expect(pageB.getByTestId('clap-stat-total')).toHaveText('3')
    await expect(pageB.getByTestId('clap-active-profile')).toHaveText('q8 · 1×10s')
    await expect(pageB.getByTestId('clap-stat-indexed')).toHaveText('1')
    await expect(statusB).toHaveAttribute('data-phase', 'synced')
    await expect(statusB).toHaveAttribute('data-pending', 'false')
    await expect(pageB.locator(`[data-profile-key="${KEY_WIDE}"]`)).toContainText('2/3')
    await expect(pageB.locator(`[data-profile-key="${KEY_FAST}"]`)).toContainText('1/3')

    // B changes the selected profile on the player.
    await pageB.locator(`[data-profile-key="${KEY_WIDE}"]`).click()
    await expect(pageB.getByTestId('clap-active-profile')).toHaveText('q8 · 3×10s')
    await expect(pageB.getByTestId('clap-stat-indexed')).toHaveText('2')
    await expect(statusB).toHaveAttribute('data-phase', 'synced')
    await expect(statusB).toHaveAttribute('data-pending', 'false')
    await expect.poll(() => serverSnapshot(server).activeProfileKey).toBe(KEY_WIDE)

    // A reloads and sees B's selection, then clears that one profile after confirmation.
    await pageA.reload()
    await expect(pageA.getByTestId('clap-stat-total')).toHaveText('3')
    await expect(pageA.getByTestId('clap-active-profile')).toHaveText('q8 · 3×10s')
    await expect(pageA.getByTestId('clap-stat-indexed')).toHaveText('2')
    await expect(statusA).toHaveAttribute('data-phase', 'synced')
    await expect(statusA).toHaveAttribute('data-pending', 'false')
    await pageA.getByTestId('clap-clear').click()
    const dialog = pageA.getByRole('alertdialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('q8 · 3×10s')
    await expect(dialog).toContainText('for all clients')
    await dialog.getByRole('button', { name: 'Clear profile' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(pageA.getByTestId('clap-stat-indexed')).toHaveText('0')
    await expect(statusA).toHaveAttribute('data-phase', 'synced')
    await expect(statusA).toHaveAttribute('data-pending', 'false')
    await expect(pageA.locator(`[data-profile-key="${KEY_WIDE}"]`)).toHaveCount(0)
    await expect(pageA.locator(`[data-profile-key="${KEY_FAST}"]`)).toContainText('1/3')
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_WIDE]?.entries ?? {}).length).toBe(0)
    await expect.poll(() => serverSnapshot(server).profiles[KEY_WIDE]?.generation).not.toBe('0')
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_FAST]?.entries ?? {}).length).toBe(1)

    // B returns with its stale local copy: the deleted profile must not come back.
    const versionBeforeReturn = server.state.version
    await pageB.reload()
    await expect(pageB.getByTestId('clap-stat-total')).toHaveText('3')
    await expect(pageB.getByTestId('clap-active-profile')).toHaveText('q8 · 3×10s')
    await expect(pageB.getByTestId('clap-stat-indexed')).toHaveText('0')
    await expect(statusB).toHaveAttribute('data-phase', 'synced')
    await expect(statusB).toHaveAttribute('data-pending', 'false')
    await expect(pageB.locator(`[data-profile-key="${KEY_WIDE}"]`)).toHaveCount(0)
    await expect(pageB.locator(`[data-profile-key="${KEY_FAST}"]`)).toContainText('1/3')
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_WIDE]?.entries ?? {}).length).toBe(0)
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_FAST]?.entries ?? {}).length).toBe(1)
    expect(server.state.version).toBe(versionBeforeReturn)

    // Disconnected status never claims a confirmed card write; Retry saves it.
    server.state.offline = true
    await pageB.locator(`[data-profile-key="${KEY_FAST}"]`).click()
    await expect(pageB.getByTestId('clap-active-profile')).toHaveText('q8 · 1×10s')
    await expect(pageB.getByTestId('clap-stat-indexed')).toHaveText('1')
    await expect(statusB).toHaveAttribute('data-pending', 'true')
    await expect(statusB.locator('strong')).not.toHaveText('Saved on player')
    await expect(statusB).toHaveAttribute('data-phase', 'error', { timeout: 15_000 })
    await expect(statusB).toHaveAttribute('data-pending', 'true')
    await expect(statusB.locator('strong')).toHaveText('Not saved on player')
    await expect(statusB).toContainText('Cannot reach the player')
    await expect(pageB.getByTestId('clap-sync-retry')).toBeVisible()
    expect(serverSnapshot(server).activeProfileKey).toBe(KEY_WIDE)

    server.state.offline = false
    await pageB.getByTestId('clap-sync-retry').click()
    await expect(statusB).toHaveAttribute('data-phase', 'synced')
    await expect(statusB).toHaveAttribute('data-pending', 'false')
    await expect(statusB.locator('strong')).toHaveText('Saved on player')
    await expect(pageB.getByTestId('clap-sync-retry')).toHaveCount(0)
    await expect.poll(() => serverSnapshot(server).activeProfileKey).toBe(KEY_FAST)
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_FAST]?.entries ?? {}).length).toBe(1)
    await expect.poll(() => Object.keys(serverSnapshot(server).profiles[KEY_WIDE]?.entries ?? {}).length).toBe(0)

    // The status and controls fit a narrow screen without sideways scrolling.
    await pageB.setViewportSize({ width: 390, height: 844 })
    await expect(statusB).toBeVisible()
    await expect(pageB.getByTestId('clap-clear')).toBeVisible()
    expect(
      await pageB.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(1)
    const box = await statusB.boundingBox()
    expect(box).not.toBeNull()
    if (!box) throw new Error('Missing status box')
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    expect(modelRequests).toEqual([])
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('overflowing player index offers export and freeing space', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  if (!baseURL) throw new Error('Missing baseURL')
  const server = createClapServer()
  const modelRequests: string[] = []
  const context = page.context()
  await setupHostContext(context, baseURL, server, modelRequests)
  await page.goto('/#/clap')
  await expect(page.getByTestId('clap-stat-total')).toHaveText('3')
  server.state.rejectTooLarge = true
  await page.locator('input[type=file][accept="application/json,.json"]').setInputFiles({
    name: 'wide.json',
    mimeType: 'application/json',
    buffer: Buffer.from(importFile({ dtype: 'q8', windows: 3 }, ['/Music/One.wav'], 1)),
  })
  const status = page.getByTestId('clap-sync-status')
  await expect(status).toHaveAttribute('data-phase', 'error')
  await expect(status).toHaveAttribute('data-reason', 'too-large')
  await expect(status).toContainText('did not fit on the player')
  await expect(status.getByRole('button', { name: 'Export' })).toBeVisible()
  await expect(status.getByRole('button', { name: 'Clear' })).toBeVisible()
  await expect(page.getByTestId('clap-stat-indexed')).toHaveText('1')
  await expect(status.locator('strong')).toHaveText('Not saved on player')
})
