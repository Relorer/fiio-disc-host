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

test('Whiteboard opens from navigation only', async ({ page }) => {
  await page.goto('/#/settings')
  await expect(page.getByTestId('settings-appearance')).toBeVisible()
  await expect(page.locator('a[href="?board"]')).toHaveCount(1)
  const board = page.locator('aside nav a[href="?board"]')
  await expect(board).toBeVisible()
  await expect(board).toHaveAttribute('target', '_blank')
})
