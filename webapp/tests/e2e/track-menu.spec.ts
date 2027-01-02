/**
 * The track actions menu on short screens: a bottom sheet up to 700px and a
 * popover anchored to the row's "⋯" above it. The Host adds the card actions,
 * so the list is taller than a short viewport: the dialog stays inside the
 * viewport, its own list scrolls to the last action, and the keyboard moves
 * through and closes it.
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'

import { test } from './fixtures'
import { MockHost } from './fixtures/hostFiles'
import { taggedWav } from './fixtures/synthetic'

const TITLE = 'Short Screen'

async function setupHost(page: Page, baseURL: string | undefined): Promise<void> {
  if (!baseURL) throw new Error('baseURL missing')
  const host = new MockHost(readFileSync(new URL('./fixtures/cover.png', import.meta.url)))
  host.writeFile(`/Music/${TITLE}.wav`, taggedWav({ title: TITLE, artist: 'Northline', album: 'Small Hours' }))
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route(/\/files(\/|\?|$)/, (route) => {
    const request = route.request()
    const url = new URL(request.url())
    return route.fulfill(host.handle(request.method(), url, request.headers(), request.postDataBuffer()))
  })
  await page.route('**/api/manifest*', (route) =>
    route.fulfill({
      json: { entries: host.manifestEntries(), root: '/', truncated: false, revision: String(host.version) },
    }),
  )
  await page.route('**/api/host/state', (route) =>
    route.fulfill({
      json:
        route.request().method() === 'PUT'
          ? { ok: true }
          : { version: 1, settings: {}, likes: [], playlists: [], updatedAt: 0 },
    }),
  )
  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled: false } }))
  await page.route('**/api/stock-db/**', (route) => {
    const pathname = new URL(route.request().url()).pathname
    return route.fulfill({ json: pathname.endsWith('/favorites') ? { favorites: [] } : { playlists: [] } })
  })
  await page.route('**/api/library/**', (route) => route.fulfill({ status: 404, body: 'No shared index\n' }))
}

async function openTracks(page: Page): Promise<void> {
  await page.goto('/#/tracks')
  await expect(page.getByRole('heading', { name: 'Tracks', level: 1 })).toBeVisible()
}

async function openTrackMenu(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: `Track actions: ${TITLE}`, exact: true }).click()
  const menu = page.getByRole('dialog', { name: 'Track actions' })
  await expect(menu).toBeVisible()
  return menu
}

async function expectInsideViewport(menu: Locator, width: number, height: number): Promise<void> {
  const box = await menu.boundingBox()
  if (!box) throw new Error('The track menu has no box')
  expect(box.x, 'menu left edge').toBeGreaterThanOrEqual(-0.5)
  expect(box.y, 'menu top edge').toBeGreaterThanOrEqual(-0.5)
  expect(box.x + box.width, 'menu right edge').toBeLessThanOrEqual(width + 0.5)
  expect(box.y + box.height, 'menu bottom edge').toBeLessThanOrEqual(height + 0.5)
}

async function expectListScrollsToLast(menu: Locator): Promise<void> {
  const list = menu.locator('.track-menu__scroll')
  const overflow = await list.evaluate((el) => el.scrollHeight - el.clientHeight)
  expect(overflow, 'menu list scrolls').toBeGreaterThan(0)
  const last = menu.getByRole('menuitem').last()
  await expect(last).toHaveText('Delete track')
  await list.evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
  await expect(last).toBeVisible()
  await expect(last).toBeInViewport()
}

test.describe('Track actions menu on short screens', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')

  test('keeps the bottom sheet inside a short narrow screen, scrolls to the last action and closes on Escape', async ({
    page,
    baseURL,
  }) => {
    await setupHost(page, baseURL)
    await openTracks(page)
    for (const { width, height } of [
      { width: 412, height: 480 },
      { width: 360, height: 480 },
    ]) {
      await page.setViewportSize({ width, height })
      const menu = await openTrackMenu(page)
      await expectInsideViewport(menu, width, height)
      await expect(menu.getByRole('button', { name: 'Close', exact: true })).toBeVisible()
      await expect(menu.getByText(TITLE, { exact: true })).toBeVisible()
      await expectListScrollsToLast(menu)
      // The header and its close button stay put while the actions scroll under them.
      await expect(menu.getByRole('button', { name: 'Close', exact: true })).toBeInViewport()
      await expectInsideViewport(menu, width, height)
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
    }
  })

  test('keeps the popover inside a short wide screen, scrolls to the last action and follows the keyboard', async ({
    page,
    baseURL,
  }) => {
    await setupHost(page, baseURL)
    await openTracks(page)
    const width = 1000
    const height = 420
    await page.setViewportSize({ width, height })
    const menu = await openTrackMenu(page)
    await expectInsideViewport(menu, width, height)
    // Limited by max-height (or flipped up), the menu stays within the viewport height.
    const box = await menu.boundingBox()
    expect(box && box.height).toBeLessThanOrEqual(height - 24 + 0.5)
    await expectListScrollsToLast(menu)
    await expectInsideViewport(menu, width, height)
    // Arrow keys move focus through the actions, Enter chooses the focused one; Escape closes.
    const items = menu.getByRole('menuitem')
    await expect(items.first()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(items.nth(1)).toBeFocused()
    await menu.getByRole('menuitem', { name: 'Edit artist / album', exact: true }).focus()
    await page.keyboard.press('Enter')
    await expect(menu.getByLabel('Artist')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
  })
})
