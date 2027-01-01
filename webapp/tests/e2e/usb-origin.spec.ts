import { expect } from '@playwright/test'
import { test } from './fixtures'

// Keep the real browser security model but never contact a player. In particular,
// running this check only against the loopback mock would give a false positive.
test('WebUSB availability at the Disc Host origins before app initialization', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Synthetic origins only')
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<button>Check USB</button><output></output>' }),
  )
  for (const [origin, available] of [
    ['http://fiio-host.local', false],
    ['http://192.168.1.100', false],
    ['https://fiio-host.local', true],
    ['http://localhost', true],
  ] as const) {
    await page.goto(origin)
    await page.evaluate(() => {
      const usb = (navigator as Navigator & { usb?: { requestDevice?: unknown } }).usb
      document.querySelector('button')?.addEventListener('click', () => {
        const output = document.querySelector('output')
        if (output) output.value = [location.origin, window.isSecureContext, typeof usb?.requestDevice].join(' ')
      })
    })
    await page.getByRole('button').click()
    await expect(page.locator('output')).toHaveText(origin + (available ? ' true function' : ' false undefined'))
  }
})
