import { expect } from '@playwright/test'
import { test } from './fixtures'
import { english } from './helpers'

test('only regenerating playlists carry the Auto badge', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const paths = ['/Music/B.mp3', '/Music/A.mp3', '/Music/B.mp3']
  const playlists = [
    { id: 'gen-day', name: 'Day', paths, generated: true, mixId: 'day' },
    { id: 'saved', name: 'Day (Saved)', paths: [] },
    { id: 'saved-ru', name: 'Day (Сохранён)', paths: [] },
  ]
  let saved = playlists
  await page.route('**/api/host/state', (route) => {
    if (route.request().method() === 'PUT')
      saved = (route.request().postDataJSON() as { playlists: typeof playlists }).playlists
    return route.fulfill({ json: { version: 1, playlists: saved } })
  })
  await page.goto('/#/playlists')
  const badge = page.getByText(/^(Auto|Авто)$/)
  await expect(page.locator('article').filter({ hasText: 'Day (Saved)' })).toBeVisible()
  await expect(badge).toHaveCount(1)
  await expect(page.locator('article').filter({ has: badge }).getByRole('heading')).toHaveText('Day')
  await page.locator('article').filter({ has: badge }).getByRole('link').click()
  const save = page.getByRole('button', { name: /Save copy|Сохранить копию/ })
  await save.click()
  await expect(page.getByRole('heading', { name: /Day \(Saved|Сохранён/ })).toHaveText(/\) 2$/)
  await expect(save).toHaveCount(0)
  expect(saved).toHaveLength(4)
  expect(saved[0]).toMatchObject({ generated: true, mixId: 'day', paths })
  expect(saved[3]?.paths).toEqual(paths)
  expect(saved[3]?.generated).toBeUndefined()
  expect(saved[3]?.mixId).toBeUndefined()
})

test('Host playlist cards, track menu and explicit track picker', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const entries = ['Sunset', 'Moonlight', 'Daylight'].map((name) => ({
    name: name + '.mp3',
    path: '/Music/' + name + '.mp3',
    size: 512,
    mtime: 1700000000,
    is_dir: false,
  }))
  await page.route('**/api/manifest*', (route) => route.fulfill({ json: { entries, root: '/', truncated: false } }))
  await page.route('**/files/**', (route) => route.fulfill({ body: Buffer.alloc(512) }))
  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled: false } }))
  let paths: string[] = []
  await page.route('**/api/host/state', (route) => {
    if (route.request().method() === 'PUT') {
      const data = route.request().postDataJSON() as { playlists: { name: string; paths: string[] }[] }
      paths = data.playlists.find((pl) => pl.name === 'Sky')?.paths ?? []
    }
    return route.fulfill({ json: {} })
  })
  await english(page)
  await page.goto('/#/tracks')
  await page
    .getByRole('button', { name: /Track actions: .*Sunset/ })
    .first()
    .click()
  await page.getByRole('menuitem', { name: 'Add to playlist' }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('textbox').fill('Sky')
  await modal.getByRole('button', { name: 'Create' }).click()
  await expect.poll(() => paths.length).toBe(1)
  await page.locator('main nav a[href="#/playlists"]').click()
  await page.getByRole('link', { name: 'Open Sky' }).click()
  await expect(page.getByRole('heading', { name: 'Sky', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Add track', exact: true }).click()
  await expect(modal.getByRole('checkbox')).toHaveCount(0)
  await modal.getByRole('searchbox').fill('light')
  await expect(modal.getByRole('checkbox')).toHaveCount(2)
  await modal.getByRole('checkbox').first().check()
  await modal.getByRole('checkbox').last().check()
  await modal.getByRole('button', { name: /Add to playlist/ }).click()
  await expect.poll(() => paths.length).toBe(3)
  await expect(page.getByRole('button', { name: 'Remove from playlist' })).toHaveCount(3)
  await page
    .getByRole('button', { name: /Track actions: .*Sunset/ })
    .first()
    .click()
  await page.getByRole('menuitem', { name: 'Add to playlist' }).click()
  await expect(modal.getByRole('button', { name: /Sky/ })).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.locator('main nav a[href="#/playlists"]').click()
  await page.getByRole('button', { name: 'New playlist' }).click()
  await modal.getByRole('textbox').fill('Evening')
  await modal.getByRole('button', { name: 'Create' }).click()
  await expect(page.getByRole('heading', { name: 'Evening', exact: true })).toBeVisible()
  await expect(page.getByText('No tracks yet')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  )
})
