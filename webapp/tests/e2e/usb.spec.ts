import { expect, test } from '@playwright/test'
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
})

test('HTTPS offers USB pairing directly without certificate setup', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.route('https://fiio-host.local/**', async (route) => {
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
  await expect(page).toHaveURL('https://fiio-host.local/#/music')
  await expect(page.getByRole('button', { name: /Connect USB|Подключить USB/ })).toBeVisible()
  await expect(page.locator('a[download="Disc-Host.cer"]')).toHaveCount(0)
})
