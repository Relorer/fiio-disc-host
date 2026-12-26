import { expect, test } from '@playwright/test'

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
