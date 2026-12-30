import { expect, test } from '@playwright/test'

for (const theme of ['light', 'dark']) {
  test(`snowfall covers the full viewport in the ${theme} theme`, async ({ page }) => {
    await page.addInitScript((appearance) => {
      localStorage.setItem('disc-player.appearance', appearance)
      localStorage.setItem('disc-player.snowfall', '1')
    }, theme)
    await page.goto('/#/')
    const snow = page.locator('canvas[aria-hidden="true"].fixed')
    await expect
      .poll(() => snow.evaluate((canvas) => canvas.getBoundingClientRect().bottom))
      .toBe(await page.evaluate(() => window.innerHeight))
    const viewport = page.viewportSize()
    if (!viewport) throw new Error('Missing test viewport')
    await page.setViewportSize({ width: viewport.width, height: viewport.height - 100 })
    await expect
      .poll(() => snow.evaluate((canvas) => canvas.getBoundingClientRect().bottom))
      .toBe(await page.evaluate(() => window.innerHeight))
  })
}

test('Home shows one recently played shelf and opens My Wave', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.goto('/#/')
  await expect(page.getByRole('region', { name: /^(Recently played|Недавно слушали)$/ })).toHaveCount(1)
  await expect(page.locator('main h2').last()).toHaveText(/^(Recently added|Недавно добавленное)$/)
  const wave = page.getByRole('region', { name: 'My Wave', exact: true })
  await expect(page.locator('.home-title, .home-nav, .wave-art')).toHaveCount(0)
  await expect(wave.getByRole('heading', { level: 1 })).toBeVisible()
  const cover = wave.getByTestId('wave-cover')
  await expect(cover).toBeVisible()
  expect((await cover.boundingBox())?.height).toBeLessThanOrEqual(360)
  await expect(page.locator('.home-backdrop')).toHaveCount(0)
  await expect(page.locator('main').getByRole('button', { name: /^(Refresh|All playlists)$/i })).toHaveCount(0)
  await expect(page.getByTestId('recent-albums')).toBeVisible()
  await wave.getByRole('link').click()
  await expect(page).toHaveURL(/#\/wave$/)
})

test('crossfades My Wave covers when skipping tracks', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/#/wave')
  const cover = page.getByTestId('wave-cover')
  await expect(cover).toBeVisible()
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Start My Wave' }).click()
  const layers = cover.locator('.wave-cover-layer')
  await expect(layers).toHaveCount(1)
  await page.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(cover.locator('.wave-cover-enter-active')).toHaveCSS('transition-duration', '0.6s')
  await expect(layers).toHaveCount(1)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(cover.locator('.wave-cover-enter-active')).toHaveCount(0)
  await expect(layers).toHaveCount(1)
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme)
    const bounds = await cover.boundingBox()
    expect(bounds?.width).toBeGreaterThan(100)
    expect(bounds?.height).toBeGreaterThanOrEqual(242)
    expect(bounds?.height).toBeLessThan((page.viewportSize()?.height ?? 0) * 0.6)
    await expect(cover).toBeInViewport()
  }
})

test('starts and pauses My Wave without leaving Home', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.goto('/#/')
  const wave = page.getByRole('region', { name: 'My Wave', exact: true })
  const play = wave.getByRole('button', { name: /^(Play My Wave|Слушать Мою волну)$/ })
  const pause = wave.getByRole('button', { name: /^(Pause|Пауза)$/ })
  await play.click()
  await expect(pause).toBeVisible()
  await expect(page).toHaveURL(/#\/$/)
  await pause.click()
  await expect(play).toBeVisible()
  await play.click()
  await expect(pause).toBeVisible()
})

test('keeps global search within reach when scrolling the collection', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.setViewportSize({ width: page.viewportSize()?.width ?? 375, height: 480 })
  await page.goto('/#/albums')
  await expect(page.locator('.album-grid article').first()).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, 180))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
  const search = page.getByRole('banner').getByRole('button', { name: /^(Search|Поиск)$/ })
  await expect(search).toBeInViewport()
})

test('section switches keep shared navigation and controls in place', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  // The mock supplies the display language with the initial collection.
  await page.goto('/#/albums')
  await expect(page.locator('.album-grid article').first()).toBeVisible()
  const groups = [
    ['albums', 'artists', 'tracks', 'genres', 'playlists'],
    ['movies', 'series', 'photos', 'podcasts'],
    ['uploads', 'torrents', 'podcast-downloads'],
    ['card', 'card/files'],
    ['settings', 'settings?part=media'],
  ]
  let titlePosition: number[] | undefined
  for (const group of groups) {
    let positions: number[][] | undefined
    for (const route of group) {
      await page.goto('/#/' + route)
      const nav = page.locator('main .ui-stack-gap > nav.ui-tabs')
      await expect(nav.locator('a[aria-current="page"]')).toHaveAttribute('href', '#/' + route)
      const result = await page.evaluate(() => {
        const main = document.querySelector('main')
        const element = main?.querySelector('.ui-stack-gap > nav.ui-tabs')
        const title = main?.querySelector('h1')
        if (!main || !element || !title) throw new Error('Missing section header')
        const bounds = (el: Element) => {
          const box = el.getBoundingClientRect()
          return [box.x, box.y, box.width, box.height].map(Math.round)
        }
        return {
          heading: [...bounds(title).slice(0, 2), main.clientWidth],
          tabs: [...element.querySelectorAll('a')].map(bounds),
          overflow: main.scrollWidth - main.clientWidth,
          shadows: [...element.children].filter((el) => getComputedStyle(el).boxShadow !== 'none').length,
        }
      })
      titlePosition ??= result.heading
      positions ??= result.tabs
      expect(result.heading, route).toEqual(titlePosition)
      expect(result.tabs, route).toEqual(positions)
      expect(result.overflow, route).toBe(0)
      expect(result.shadows, route).toBe(0)
    }
  }
})
