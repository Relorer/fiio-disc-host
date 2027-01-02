import { expect } from '@playwright/test'
import { test } from './fixtures'

test('Transfers opens Torrents and keeps the queues separate', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock only')
  await page.addInitScript(() => {
    const upload = {
      id: 'demo',
      targetFolder: '/Music',
      currentName: 'Demo.flac',
      files: [{ name: 'Demo.flac', relPath: 'Demo.flac', size: 120, done: false }],
      status: 'interrupted',
      totalFiles: 1,
      totalBytes: 120,
      loadedBytes: 60,
    }
    localStorage.setItem('fiio-disc-host.uploads.v1', JSON.stringify([upload]))
  })
  await page.route('**/api/torrents', (route) =>
    route.fulfill({
      json: {
        powered: true,
        jobs: [
          {
            ID: 'torrent',
            Name: 'Demo album',
            Status: 'paused',
            Files: [],
            Down: 0,
            Up: 0,
            Dir: '.',
            Added: 100,
          },
        ],
      },
    }),
  )
  await page.goto('/#/transfers')
  const link = page.locator('aside a[href="#/transfers"]')
  const tabs = page.locator('main nav').first()
  const upload = page.getByText('Demo.flac')
  const torrent = page.getByText('Demo album')
  await expect(link).toBeVisible()
  await expect(page).toHaveURL(/#\/torrents$/)
  await expect(tabs.locator('a[href="#/transfers"]')).toHaveCount(0)
  await expect(upload).toHaveCount(0)
  await expect(torrent).toBeVisible()
  await tabs.locator('a[href="#/uploads"]').click()
  await expect(upload).toBeVisible()
  await expect(torrent).toHaveCount(0)
  await tabs.locator('a[href="#/torrents"]').click()
  await expect(torrent).toBeVisible()
  await expect(upload).toHaveCount(0)
  await expect(link).toHaveAttribute('aria-current', 'page')
  await link.click()
  await expect(upload).toHaveCount(0)
  await expect(torrent).toBeVisible()
})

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
    Files: ['A', 'Disc/' + 'B'.repeat(160) + '.flac', 'Disc/C.flac'].map((Name) => ({
      Name,
      Size: 64,
      Done: 0,
      Wanted: Name === 'A',
    })),
  }
  let added = false
  let maxActive = 8
  let updated = false
  await page.route('**/api/torrents', async (route) => {
    const q = route.request().postDataJSON() as { Op: string; Dir: string; Selected: number[]; MaxActive: number }
    if (q.Op === 'slots') maxActive = q.MaxActive
    if (q.Op === 'update') {
      expect(q).toMatchObject({ ID: 'demo', Selected: [2], Priority: 1, Sequential: true })
      updated = true
    }
    if (q.Op === 'list') return route.fulfill({ json: { maxActive, powered: false, jobs: added ? [job] : [] } })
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
  const modal = page.getByRole('dialog')
  const list = modal.locator('.file-list')
  await expect(list.getByRole('checkbox')).toHaveCount(4)
  const folder = list.getByRole('checkbox', { name: /Disc\/ 2/ })
  await folder.uncheck()
  await expect(list.getByRole('checkbox', { name: /C.flac/ })).not.toBeChecked()
  await list.getByRole('checkbox', { name: /C.flac/ }).check()
  await expect(list.getByRole('checkbox').nth(1)).toHaveJSProperty('indeterminate', true)
  await list.getByRole('checkbox').nth(1).check()
  expect(
    await list.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth &&
        [...el.querySelectorAll('input')].every((input) => {
          const box = input.getBoundingClientRect()
          return box.left >= el.getBoundingClientRect().left && box.right <= el.getBoundingClientRect().right
        }),
    ),
  ).toBe(true)
  await modal.getByRole('searchbox').fill('FLAC')
  const all = modal.locator('.file-row').first().getByRole('checkbox')
  await all.uncheck()
  await modal.getByRole('searchbox').clear()
  await expect(all).toHaveJSProperty('indeterminate', true)
  await page.getByText(/Start download|Начать загрузку/).click()
  const item = page.locator('article').filter({ hasText: 'Album' })
  await expect(item).toBeVisible()
  const search = page.locator('main').getByRole('searchbox')
  await search.fill('missing')
  await expect(item).toHaveCount(0)
  await search.fill('album')
  await expect(item).toBeVisible()
  const slots = page.getByRole('combobox', { name: /Concurrent downloads|Одновременные загрузки/ })
  await slots.selectOption('2')
  await expect(slots).toHaveValue('2')
  expect(maxActive).toBe(2)
  await item.locator('summary').click()
  await item.getByRole('button', { name: /Files and priority|Файлы и приоритет/ }).click()
  await modal.getByRole('combobox').selectOption('1')
  await modal.getByRole('checkbox', { name: /one at a time|по очереди/ }).check()
  await list.getByRole('checkbox').first().uncheck()
  await list.getByRole('checkbox', { name: /C.flac/ }).check()
  await modal.getByRole('button', { name: /Save|Сохранить/ }).click()
  await expect(modal).not.toBeVisible()
  expect(updated).toBe(true)
  await item.locator('summary').click()
  await item.getByRole('button', { name: /Pause|Пауза/ }).click()
  await expect(item.getByText(/Resume|Возобновить/)).toBeVisible()
  page.on('dialog', (dialog) => void dialog.accept())
  await item.locator('summary').click()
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
