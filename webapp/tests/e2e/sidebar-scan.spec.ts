import { expect } from '@playwright/test'
import { test } from './fixtures'

test('card indexing stays inside the navigation without shifting the collection', async ({
  page: p,
  baseURL,
  isMobile,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const root = new URL('/', baseURL).origin
  await p.route(root + '/', async (r) => {
    const response = await r.fetch()
    await r.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const entries = Array.from({ length: 18 }, (_, i) => ({
    name: `${i}.mp3`,
    path: `/Music/${i}.mp3`,
    mtime: 1700000000,
    size: 512,
    is_dir: false,
  }))
  await p.route('**/api/manifest*', (r) => r.fulfill({ json: { entries, root: '/', truncated: false } }))
  await p.route('**/api/host/state', (r) => r.fulfill({ json: { version: 1 } }))
  await p.route('**/api/usb', (r) => r.fulfill({ json: { enabled: false } }))
  let release!: () => void
  const delay = new Promise<void>((resolve) => {
    release = resolve
  })
  await p.route('**/files/**', async (r) => {
    await delay
    await r.fulfill({ body: Buffer.alloc(512) })
  })
  await p.goto(root + '/#/albums')
  const bar = p.locator('aside [role=progressbar]')
  await bar.waitFor({ timeout: 3500 })
  try {
    await expect(bar).toHaveAttribute('aria-valuemax', '18')
    await expect(p.locator('main [role=progressbar]')).toHaveCount(0)
    const widths = isMobile ? [375] : [720, 1150, 1280]
    for (const width of widths) {
      await p.setViewportSize({ width, height: width === 1150 ? 600 : 720 })
      const nav = await p.locator('aside').boundingBox()
      const rect = await bar.boundingBox()
      if (!nav || !rect) throw new Error('Missing progress or sidebar')
      expect(rect.y + rect.height).toBeLessThanOrEqual(nav.y + nav.height)
      expect(rect.x + rect.width).toBeLessThanOrEqual(nav.x + nav.width)
      if (isMobile) expect(rect.height).toBe(2)
      else expect(rect.y).toBeGreaterThan(nav.y + nav.height * 0.7)
    }
    const heading = p.locator('main h1').first()
    await expect(heading).toBeVisible()
    const top = await heading.evaluate((el) => el.getBoundingClientRect().top)
    release()
    await expect(bar).toHaveCount(0)
    await expect.poll(() => heading.evaluate((el) => el.getBoundingClientRect().top)).toBe(top)
  } finally {
    release()
  }
})
