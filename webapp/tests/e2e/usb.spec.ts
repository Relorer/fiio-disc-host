import { expect } from '@playwright/test'
import { test } from './fixtures'
import { readFile } from 'node:fs/promises'

test('USB certificate download survives TLS worker failure and retry clears the notice', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  let downloads = 0
  await page.route('https://fiio-host.local/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/usb/certificate.cer') {
      downloads++
      return route.abort()
    }
    if (url.pathname === '/api/usb')
      return route.fulfill({ json: { enabled: true, serial: '123', token: 'A'.repeat(64) } })
    if (url.pathname === '/api/shares') return route.fulfill({ json: {}, headers: { 'X-Disc-Transport': 'usb' } })
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { entries: [], root: '/', truncated: false } })
    const response = await page.request.get(new URL(url.pathname, baseURL).href)
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.addInitScript(() => {
    let failed = false
    const worker = {
      controller: {},
      addEventListener() {},
      register() {
        if (!failed) {
          failed = true
          return Promise.reject(Error('An SSL certificate error occurred when fetching the script.'))
        }
        return Promise.resolve()
      },
    }
    Object.defineProperty(navigator, 'serviceWorker', { value: worker })
    const reply = new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Type: application/pkix-cert\r\n\r\nmock DER')
    let op = 0,
      body = false
    const device = {
      productName: 'Disc Host USB',
      serialNumber: '123',
      configuration: {
        interfaces: [
          {
            interfaceNumber: 0,
            alternate: {
              interfaceClass: 255,
              endpoints: ['in', 'out'].map((direction, endpointNumber) => ({
                direction,
                endpointNumber,
                type: 'bulk',
              })),
            },
          },
        ],
      },
      open() {},
      claimInterface() {},
      async close() {},
      transferOut(_: number, data: Uint8Array) {
        op = new DataView(data.buffer).getUint32(4, true)
        if (op === 8 && !new TextDecoder().decode(data.slice(16)).startsWith('GET /api/usb/certificate.cer '))
          throw Error('Unexpected request')
        return { status: 'ok', bytesWritten: data.length }
      },
      transferIn() {
        if (body) {
          body = false
          return { status: 'ok', data: new DataView(reply.buffer) }
        }
        body = op === 8
        return {
          status: 'ok',
          data: new DataView(new Uint32Array([0x324f4946, 0, body ? reply.length : 0, op]).buffer),
        }
      },
    }
    Object.defineProperty(navigator, 'usb', { value: { getDevices: () => [device], addEventListener() {} } })
  })
  await page.goto('https://fiio-host.local/')
  const cert = page.locator('a[download="Disc-Host.cer"]')
  await expect(cert).toBeVisible()
  const download = page.waitForEvent('download')
  await cert.click()
  const file = await download
  expect(file.suggestedFilename()).toBe('Disc-Host.cer')
  expect(await readFile(await file.path(), 'utf8')).toBe('mock DER')
  expect(downloads).toBe(0)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByTestId('usb-status')).toHaveAccessibleName(/Web interface connected|Веб-интерфейс работает/)
  await expect(cert).toHaveCount(0)
})

test('certificate setup is opt-in and offers only the public certificate', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  let enabled = false
  await page.route(/\/(?:index\.html)?(?:\?setup=cert)?$/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled } }))
  await page.route('**/api/manifest*', (route) => route.fulfill({ json: { entries: [], root: '/', truncated: false } }))
  await page.goto('/')
  const cert = page.locator('a[download="Disc-Host.cer"]')
  const https = page.locator('a[href="https://fiio-host.local/"]')
  await expect(https).toHaveCount(0)
  await expect(cert).toHaveCount(0)
  enabled = true
  await page.goto('/?setup=cert')
  await expect(https).toHaveCount(0)
  await expect(cert).toBeVisible()
  await expect(cert).toHaveAttribute('href', '/api/usb/certificate.cer')
  await expect(page.getByText(/SHA-1/)).toBeVisible()
  await expect(page.getByText(/SHA-1/)).toContainText('127.0.0.1')
  await expect(page.getByText(/automatic store selection|автоматический выбор хранилища/)).toBeVisible()
})

test('HTTPS keeps the incoming IP and offers USB pairing directly', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.route('https://127.0.0.1/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/usb') return route.fulfill({ json: { enabled: true, serial: '123' } })
    if (url.pathname === '/api/manifest') return route.fulfill({ json: { entries: [], root: '/', truncated: false } })
    const response = await page.request.get(new URL(url.pathname, baseURL).href)
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route(new URL('/api/usb', baseURL).href, (route) => route.fulfill({ json: { enabled: true } }))
  await page.goto('/#/music')
  await expect(page).toHaveURL('https://127.0.0.1/#/music')
  await expect(page.getByRole('button', { name: /Connect USB|Подключить USB/ })).toBeVisible()
  await expect(page.locator('a[download="Disc-Host.cer"]')).toHaveCount(0)
})

test('unindexed photo opens ahead of pending thumbnails and retries a failed image', async ({ page }, testInfo) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const desktop = testInfo.project.name === 'desktop'
  const entries = Array.from({ length: 12000 }, (_, i) => ({
    name: `img_${i}.png`,
    path: `/Photos/img_${i}.png`,
    is_dir: false,
    size: 100,
    mtime: 1700000000 - i * 3600,
  }))
  await page.route(/\/$/, async (route) => {
    const response = await route.fetch()
    // Disc Host renders locally generated thumbnails as blob URLs.
    // The test gateway normally models the separate stock player.
    const headers = response.headers()
    headers['content-security-policy'] = headers['content-security-policy'].replace(
      "img-src 'self'",
      "img-src 'self' blob:",
    )
    await route.fulfill({ response, headers: { ...headers, 'x-fio-disc-host': '1' } })
  })
  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled: false } }))
  await page.route('**/api/manifest*', (route) => route.fulfill({ json: { entries, root: '/', truncated: false } }))
  let release!: () => void
  const pause = new Promise<void>((resolve) => {
    release = resolve
  })
  let thumbs = 0
  await page.route('**/files/.fiio-disc-host/thumbs/**', async (route) => {
    thumbs++
    await pause
    await route.fulfill({ status: 404 })
  })
  let attempts = 0
  await page.route('**/files/Photos/**', async (route) => {
    attempts++
    if (attempts === 1) return route.fulfill({ status: 503 })
    if (attempts === 3) await pause
    await route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    })
  })
  try {
    await page.goto('/#/photos')
    const grid = page.locator('button[data-thumb-key]')
    await expect(grid.first()).toBeVisible()
    await expect.poll(() => thumbs).toBe(2)
    if (desktop) {
      await page.getByLabel('Timeline scrubber').click()
      await expect.poll(() => grid.first().getAttribute('aria-label')).not.toBe('img_0.png')
      expect(await grid.count()).toBeLessThanOrEqual(180)
    }
    const index = desktop ? 62 : 2
    await grid.nth(index).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: /Try again|Повторить/ }).click()
    await expect.poll(() => dialog.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
    expect(thumbs).toBe(2)
    expect(attempts).toBe(2)
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => attempts).toBe(3)
    await page.keyboard.press('ArrowRight')
    await expect(dialog.locator('img')).toHaveAttribute(
      'alt',
      (await grid.nth(index + 2).getAttribute('aria-label')) ?? '',
    )
    release()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(grid.locator('img').first()).toBeVisible()
  } finally {
    release()
  }
})

test('My Wave starts and skips with only the worker audio stream available', async ({ page, context }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.addInitScript(() => {
    localStorage.setItem('disc-player.language', 'en')
    window.Audio = class extends Audio {
      constructor(src?: string) {
        super(src)
        this.addEventListener('playing', () => {
          document.body.dataset.sounding = this.currentSrc
        })
      }
    }
  })
  await page.goto('/#/wave')
  const start = page.getByRole('button', { name: 'Start My Wave' })
  await expect(start).toBeEnabled()
  await page.evaluate(async () => {
    const sample = await fetch('/api/media/audio/tmp/sdcard/Forma%20-%20Inner%20Space/01%20Orbit.flac')
    if (!sample.ok) throw Error('Missing audio fixture')
    const audio = await sample.arrayBuffer()
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data !== 'disc-usb-request') return
      const port = event.ports[0]
      port.onmessage = ({ data }: MessageEvent<{ url: string; headers: [string, string][] }>) => {
        if (!data.url.includes('/api/media/audio/')) {
          port.postMessage('offline')
          return
        }
        const range = new Headers(data.headers).get('range')
        const first = Number(range?.split('=')[1]?.split('-')[0] ?? 0)
        const body = new Blob([audio.slice(first)]).stream()
        const headers = new Headers({
          'Content-Type': 'audio/wav',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(audio.byteLength - first),
        })
        if (range) headers.set('Content-Range', `bytes ${first}-${audio.byteLength - 1}/${audio.byteLength}`)
        port.postMessage({ status: range ? 206 : 200, headers: [...headers], body }, [body])
      }
      port.postMessage('ready')
    })
    await navigator.serviceWorker.register('/usb-worker.js')
    await navigator.serviceWorker.ready
  })
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  await context.setOffline(true)
  await start.click()
  const body = page.locator('body')
  await expect(body).toHaveAttribute('data-sounding', /media\/audio/)
  const first = await body.getAttribute('data-sounding')
  await expect
    .poll(() =>
      page.evaluate(() => {
        const saved = localStorage.getItem('fiio-disc-host.browser-session.v1')
        return saved ? (JSON.parse(saved) as { queue: unknown[] }).queue.length : 0
      }),
    )
    .toBe(9)
  await page.getByRole('button', { name: 'Next', exact: true }).first().click()
  await expect(body).not.toHaveAttribute('data-sounding', first ?? '')
})
