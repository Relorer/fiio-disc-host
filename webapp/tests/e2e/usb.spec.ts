import { expect, test } from '@playwright/test'

test('certificate setup is opt-in and offers only the public certificate', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  let enabled = false
  await page.route(/\/(?:index\.html)?$/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled } }))
  await page.route('**/api/manifest*', (route) => route.fulfill({ json: { entries: [], root: '/', truncated: false } }))
  await page.goto('/')
  const cert = page.locator('a[download="Disc-Host.cer"]')
  await expect(cert).toHaveCount(0)
  enabled = true
  await page.reload()
  await expect(cert).toBeVisible()
  await expect(cert).toHaveAttribute('href', '/api/usb/certificate.cer')
  await expect(page.locator('a[href="https://fiio-host.local/"]')).toBeVisible()
  await expect(page.getByText(/SHA-1/)).toBeVisible()
})
