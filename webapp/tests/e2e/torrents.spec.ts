import { expect, test } from '@playwright/test'
test('select a folder and one file, pause and remove', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  const job = {
    ID: 'demo',
    Name: 'Album',
    Dir: 'Music',
    Status: 'downloading',
    Added: 100,
    Received: 32,
    Sent: 8,
    Down: 4,
    Up: 1,
    Peers: 2,
    Seeds: 1,
    Files: ['A', 'B'].map((Name) => ({ Name, Size: 64, Done: 0, Wanted: Name === 'A' })),
  }
  let added = false
  await page.route('**/api/torrents', async (route) => {
    const q = route.request().postDataJSON() as { Op: string; Dir: string; Selected: number[] }
    if (q.Op === 'list') return route.fulfill({ json: { powered: false, jobs: added ? [job] : [] } })
    if (q.Op === 'preview') return route.fulfill({ json: job })
    if (q.Op === 'dirs') return route.fulfill({ json: q.Dir === '/' ? ['Music'] : [] })
    if (q.Op === 'add') {
      expect(q.Dir).toBe('/Music')
      expect(q.Selected).toEqual([0])
      added = true
    }
    if (q.Op === 'pause') job.Status = 'paused'
    if (q.Op === 'remove') added = false
    await route.fulfill({ json: true })
  })
  await page.goto('/#/torrents')
  await page
    .locator('input[accept*="torrent"]')
    .setInputFiles({ name: 'demo.torrent', mimeType: 'application/x-bittorrent', buffer: Buffer.from('fixture') })
  await page.locator('select').filter({ hasText: 'Music' }).selectOption('/Music')
  await page.locator('section .file-list input').last().uncheck()
  await page.getByText(/Start download|Начать загрузку/).click()
  const item = page.locator('article').filter({ hasText: 'Album' })
  await item.getByText(/Pause|Пауза/).click()
  await expect(item.getByText(/Resume|Возобновить/)).toBeVisible()
  page.on('dialog', (dialog) => void dialog.accept())
  await item.getByText(/Remove from list|Убрать из списка/).click()
  await expect(item).toHaveCount(0)
})
test('temporary torrent cap and battery pause', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  let remaining = 0
  await page.route('**/api/torrents', async (route) => {
    const q = route.request().postDataJSON() as { Op: string; Minutes: number; DownKiB: number; UpKiB: number }
    if (q.Op === 'limit') {
      if (q.Minutes) {
        expect(q.DownKiB).toBe(300)
        expect(q.UpKiB).toBe(80)
      }
      remaining = q.Minutes * 60
      return route.fulfill({ json: true })
    }
    return route.fulfill({ json: { jobs: [], powered: false, low: true, remaining, downKiB: 300, upKiB: 80 } })
  })
  await page.goto('/#/torrents')
  await expect(page.getByRole('status').filter({ hasText: '15%' })).toBeVisible()
  await page.getByRole('button', { name: /Speed limit|Ограничение скорости/ }).click()
  await page.getByRole('spinbutton').first().fill('300')
  await page.getByRole('spinbutton').last().fill('80')
  await page.getByRole('button', { name: /30 (min|мин)/ }).click()
  const clear = page.getByRole('button', { name: /Remove limit|Снять ограничение/ })
  await expect(clear).toBeVisible()
  await clear.click()
  await expect(clear).toHaveCount(0)
  expect(remaining).toBe(0)
})
test('Host power timers use a common start and allow disabling either', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  let off = 60
  await page.route('**/api/power', async (route) => {
    if (route.request().method() === 'PUT') {
      expect(route.request().headers()['x-idle-minutes']).toBe('30,0')
      off = 0
    }
    await route.fulfill({ json: { wifi: 30, off } })
  })
  await page.goto('/#/settings?part=power')
  const fields = page.getByRole('spinbutton')
  await expect(fields.first()).toHaveValue('30')
  await expect(fields.last()).toHaveValue('60')
  const save = page.getByRole('button', { name: /Save timers|Сохранить таймеры/ })
  await fields.last().fill('15')
  await expect(save).toBeDisabled()
  await fields.last().fill('0')
  await save.click()
  await expect(page.getByText(/Timers saved|Таймеры сохранены/)).toBeVisible()
  expect(off).toBe(0)
})
