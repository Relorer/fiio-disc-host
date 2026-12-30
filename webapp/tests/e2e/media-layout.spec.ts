import { expect, test } from '@playwright/test'

test('Stats keeps long durations inside every panel', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.addInitScript(() => {
    const name = 'Very long name '.repeat(15)
    const track = {
      path: '/a.mp3',
      title: name,
      artist: name,
      album: name,
      genre: name,
      plays: 123456,
      totalMs: 44445600000,
      lastPlayedAt: Date.now(),
    }
    localStorage.setItem(
      'fiio-disc-host.stats.v1',
      JSON.stringify({ version: 1, byPath: { [track.path]: track }, byDay: {} }),
    )
  })
  await page.goto('/#/stats')
  await expect(page.locator('.stat-line')).toHaveCount(4)
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 920 })
    expect(
      await page
        .locator('main .ui-panel')
        .evaluateAll((panels) =>
          panels.filter((p) => p.scrollWidth > p.clientWidth + 1).map((p) => p.firstElementChild?.textContent),
        ),
      String(width),
    ).toEqual([])
  }
})

test('Wave queue keeps artwork and actions within each row', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.goto('/#/wave')
  const row = page.locator('main ol li').first()
  await expect(row).toBeVisible()
  await expect(row.locator('button')).toHaveCount(4)
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 920 })
    expect(
      await row.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          [...el.querySelectorAll('button')].every(
            (b) => b.getBoundingClientRect().right <= el.getBoundingClientRect().right,
          ),
      ),
      String(width),
    ).toBe(true)
  }
})

test('Album cards keep credits close and omit one-track releases only in the grid', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.goto('/#/albums')
  const credit = page.locator('.album-grid article').filter({ hasText: 'Inner Space' }).first()
  await expect(credit.locator('p')).toContainText('Forma')
  await expect(page.locator('.album-grid')).not.toContainText('Quiet Meridian')
  const gap = await credit.evaluate((card) => {
    const title = card.querySelector('h3 a')
    const caption = card.querySelector('p')
    if (!title || !caption) throw Error('Missing album title or credit')
    return caption.getBoundingClientRect().top - title.getBoundingClientRect().bottom
  })
  expect(gap).toBeLessThan(12)
  await credit.locator('h3 a').click()
  const table = page.locator('main .album-tracks[role=table]')
  await expect(table.getByRole('columnheader').first()).toHaveText('#')
  await expect(page.locator('main nav.ui-tabs')).toHaveCount(0)
  await expect(page.locator('main')).toContainText('14:42')
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme)
    await expect(page.locator('#workspace > header')).toHaveCSS('background-color', /^rgb\(/)
  }
  await page.goto('/#/album/Quiet%20Meridian%20(The%20Complete%20Anniversary%20Recordings)')
  await expect(table).toContainText('Meridian Line')
})

test('Whiteboard opens inside the player and survives tab navigation', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await page.goto('/#/settings')
  await expect(page.getByTestId('settings-appearance')).toBeVisible()
  const board = page.getByRole('link', { name: 'Whiteboard', exact: true })
  await board.click()
  await expect(page).toHaveURL(/#\/board$/)
  await expect(board).toHaveAttribute('aria-current', 'page')
  const surface = page.getByRole('region', { name: 'Whiteboard', exact: true })
  await expect(surface).toBeVisible()
  await expect(surface.getByRole('heading', { name: 'Whiteboard', exact: true })).toHaveCount(0)
  const enterFullscreen = surface.getByRole('button', { name: 'Expand board to fill tab', exact: true })
  const leaveFullscreen = surface.getByRole('button', { name: 'Restore board size', exact: true })
  await enterFullscreen.click()
  await expect(leaveFullscreen).toBeVisible()
  expect(await page.evaluate(() => document.fullscreenElement === null)).toBe(true)
  await expect.poll(() => surface.evaluate((el) => el.getBoundingClientRect().height === innerHeight)).toBe(true)
  await expect.poll(() => surface.evaluate((el) => el.getBoundingClientRect().top)).toBe(0)
  await leaveFullscreen.click()
  await expect(enterFullscreen).toBeVisible()
  await expect.poll(() => surface.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThan(0)
  await enterFullscreen.click()
  await expect(surface).toHaveClass(/board-expanded/)
  await expect.poll(() => surface.evaluate((el) => el.getBoundingClientRect().top)).toBe(0)
  await page.keyboard.press('Escape')
  await expect(enterFullscreen).toBeVisible()
  await page.getByRole('button', { name: 'Note', exact: true }).click()
  await page.locator('.paper textarea').fill('Still here')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.goBack()
  await expect(page.getByTestId('settings-appearance')).toBeVisible()
  await page.goForward()
  await expect(page.locator('.note')).toContainText('Still here')
})
