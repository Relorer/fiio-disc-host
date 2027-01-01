import { expect, type Page } from '@playwright/test'
import { test } from './fixtures'

async function seedStats(page: Page, long = false) {
  await page.route('**/api/host/state', (route) => route.fulfill({ json: { version: 1 } }))
  await page.addInitScript((long) => {
    localStorage.setItem('disc-player.language', 'ru')
    const name = long ? 'Very long name '.repeat(15) : 'Orbit'
    const track = {
      path: '/a.mp3',
      title: name,
      artist: long ? name : 'Forma',
      album: long ? name : 'Inner Space',
      genre: long ? name : 'Jazz',
      plays: long ? 123456 : 23,
      totalMs: long ? 44445600000 : 8100000,
      lastPlayedAt: Date.now(),
    }
    const byDay = { [new Date().toLocaleDateString('sv-SE')]: { plays: track.plays, ms: track.totalMs } }
    localStorage.setItem(
      'fiio-disc-host.stats.v1',
      JSON.stringify({ version: 1, byPath: { [track.path]: track }, byDay }),
    )
  }, long)
}

test('Stats keeps long durations inside the overview and every ranking', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await seedStats(page, true)
  for (const part of ['', 'tracks', 'artists', 'albums', 'genres']) {
    await page.goto('/#/stats' + (part ? `?part=${part}` : ''))
    if (part) await expect(page.locator('main .stat-line')).toHaveCount(1)
    else await expect(page.getByRole('heading', { name: 'Недавно слушали' })).toBeVisible()
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 920 })
      expect(
        await page
          .locator('main, main .ui-panel, main .stat-line, main li')
          .evaluateAll((rows) =>
            rows.filter((r) => r.scrollWidth > r.clientWidth + 1).map((r) => r.getAttribute('class') || r.tagName),
          ),
        `${part || 'overview'} at ${width}px`,
      ).toEqual([])
    }
  }
})

test('Stats shows a localized empty state without a reset action', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'ru'))
  await page.goto('/#/stats')
  await expect(page.locator('main .ui-title h1')).toHaveText('Статистика')
  await expect(page.locator('main [role=status] h2')).toHaveText('Пока нет прослушиваний')
  await expect(page.getByRole('button', { name: 'Сбросить статистику' })).toHaveCount(0)
})

test('Stats links to rankings, returns to the overview and confirms reset', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await seedStats(page)
  await page.goto('/#/stats')
  const main = page.getByRole('main')
  const tabs = main.locator('nav.ui-tabs')
  await expect(main.locator('.ui-title h1')).toHaveText('Статистика')
  await expect(tabs.getByRole('link')).toHaveText(['Обзор', 'Треки', 'Исполнители', 'Альбомы', 'Жанры'])
  const days = main.getByTestId('stats-activity').getByRole('button')
  await expect(days).toHaveCount(14)
  await expect(days.last()).toHaveAttribute('aria-pressed', 'true')
  await days.first().click()
  await expect(days.first()).toHaveAttribute('aria-pressed', 'true')
  await expect(main).toContainText('0 с · 0 прослушиваний')
  await days.last().focus()
  await expect(main).toContainText('2 ч 15 мин · 23 прослушивания')
  await expect(main.locator('dl')).toContainText('2 ч 15 мин')
  const recent = main.getByRole('heading', { name: 'Недавно слушали', level: 2 })
  await expect(recent).toBeVisible()
  await tabs.getByRole('link', { name: 'Исполнители' }).click()
  await expect(page).toHaveURL(/#\/stats\?part=artists$/)
  await expect(main.locator('.stat-line')).toContainText('Forma')
  await page.goBack()
  await expect(tabs.locator('[aria-current=page]')).toHaveText('Обзор')
  const reset = main.getByRole('button', { name: 'Сбросить статистику' })
  page.once('dialog', (dialog) => void dialog.dismiss())
  await reset.click()
  await expect(recent).toBeVisible()
  page.once('dialog', (dialog) => void dialog.accept())
  await reset.click()
  await expect(main.getByRole('status').getByRole('heading')).toHaveText('Пока нет прослушиваний')
  await expect(reset).toHaveCount(0)
})

test('Card, My Wave and Tracks keep straight dividers inside rounded rows', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  for (const route of ['card', 'wave', 'tracks']) {
    await page.goto('/#/' + route)
    const rows =
      route === 'card'
        ? page.getByTestId('space-albums').locator('li')
        : page.locator('main [role=row]:has([role=cell])')
    const row = rows.nth(1)
    await expect(row).toBeVisible()
    const { paddingLeft, paddingRight, borderRadius, borderTop, divider } = await row.evaluate((el) => {
      const style = getComputedStyle(el)
      const line = getComputedStyle(el, '::before')
      return {
        paddingLeft: style.paddingLeft,
        paddingRight: style.paddingRight,
        borderRadius: style.borderRadius,
        borderTop: style.borderTopWidth,
        divider: [line.left, line.right, line.borderTopWidth, line.borderRadius],
      }
    })
    expect(parseFloat(paddingLeft)).toBeGreaterThan(0)
    expect(paddingRight).toBe(paddingLeft)
    expect(parseFloat(borderRadius)).toBeGreaterThan(0)
    expect(borderTop).toBe('0px')
    expect(divider).toEqual([paddingLeft, paddingRight, '1px', '0px'])
    if (route !== 'card') {
      await expect(page.locator('main [role=row]').first()).toHaveCSS('padding-left', paddingLeft)
    }
  }
})

test('Wave queue keeps artwork and actions within each row', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.goto('/#/wave')
  const row = page
    .locator('main [role=row]')
    .filter({ has: page.getByRole('cell') })
    .first()
  await expect(row).toBeVisible()
  await expect(row.locator('button')).toHaveCount(5)
  await expect(row.locator('[data-track-open]')).toBeVisible()
  await expect(row.locator('[data-track-menu]')).toBeVisible()
  for (const width of [320, 390, 541, 768, 1280]) {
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

test('My Wave fills the queue after playing the last suggestion or skipping', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'ru'))
  await page.goto('/#/wave')
  const main = page.getByRole('main')
  await main.getByRole('button', { name: 'Запустить Мою волну' }).click()
  const rows = main.getByRole('row').filter({ has: page.getByRole('cell') })
  await expect(rows).toHaveCount(8)
  const last = await rows.last().locator('[data-track-open]').innerText()
  await rows
    .last()
    .getByRole('button', { name: 'Включить ' + last, exact: true })
    .click()
  await expect(main.locator('h2')).toHaveText(last)
  await expect(rows).toHaveCount(8)
  await main.getByRole('button', { name: 'Далее', exact: true }).click()
  await expect(main.locator('h2')).not.toHaveText(last)
  await expect(rows).toHaveCount(8)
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
