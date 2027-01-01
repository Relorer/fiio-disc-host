import { expect } from '@playwright/test'
import { test } from './fixtures'
import { english } from './helpers'

for (const enabled of [false, true]) {
  test(
    'YouTube in Music and global search when ' + (enabled ? 'configured' : 'disabled'),
    async ({ page, isMobile, baseURL }) => {
      test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
      const mirror = new URL('/', baseURL).origin
      await page.route(mirror + '/', async (route) => {
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
      })
      const queries: string[] = []
      const video = {
        type: 'video',
        videoId: 'abcdef12345',
        title: 'Demo result',
        author: 'Example',
        lengthSeconds: 220,
      }
      const playlist = {
        type: 'playlist',
        playlistId: 'PLtest123456',
        title: 'My collection of songs',
        author: 'Example',
        videoCount: 1,
      }
      await page.route(mirror + '/api/v1/playlists/' + playlist.playlistId, (r) =>
        r.fulfill({ json: { ...playlist, videos: [{ ...video, title: 'Long track title '.repeat(12) }] } }),
      )
      await page.route('**/api/host/state', (r) =>
        r.fulfill({ json: { version: 1, settings: { invidiousMirrors: enabled ? [mirror] : [] } } }),
      )
      await page.route(mirror + '/api/v1/search?*', (r) => {
        queries.push(new URL(r.request().url()).searchParams.get('q') || '')
        return r.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          json: [video, playlist],
        })
      })
      await english(page)
      await page.goto('/#/albums')
      await expect(page.getByRole('heading', { name: 'Albums', level: 1 })).toBeVisible()
      const tab = page.locator('main nav a[href="#/youtube"]')
      await expect(tab).toHaveCount(enabled ? 1 : 0)
      await expect(page.locator('aside a[href="#/youtube"]')).toHaveCount(0)
      const term = isMobile ? 'Blue & Gold' : 'Northline'
      if (!isMobile) {
        await page.keyboard.press('/')
        const palette = page.getByTestId('search-palette')
        const field = palette.getByRole('combobox')
        await expect(palette.getByRole('option', { name: 'Go to YouTube' })).toHaveCount(enabled ? 1 : 0)
        await field.fill(term)
        const result = palette.getByRole('option', { name: /Search YouTube for/ })
        await expect(result).toHaveCount(enabled ? 1 : 0)
        expect(queries).toEqual([])
        if (enabled) {
          await field.press('ArrowDown')
          await expect(result).toHaveAttribute('aria-selected', 'true')
          await field.press('Enter')
        } else await field.press('Escape')
      } else {
        await page.goto('/#/search')
        await page.getByTestId('search-field').fill(term)
        const result = page.getByRole('link', { name: /Search YouTube for/ })
        await expect(result).toHaveCount(enabled ? 1 : 0)
        expect(queries).toEqual([])
        if (enabled) await result.click()
      }
      if (!enabled) return
      await expect(tab).toHaveAttribute('aria-current', 'page')
      await expect(page.getByRole('heading', { name: 'YouTube', level: 1 })).toBeVisible()
      await expect(page.locator('main input')).toHaveValue(term)
      await expect(page.getByText('Demo result', { exact: true })).toBeVisible()
      const main = page.locator('main')
      const checkActions = async () => {
        await expect(main.getByRole('button', { name: /Preview|^Play$|^Pause$/ })).toHaveCount(0)
        await expect(main.getByRole('button', { name: /Download to player/ })).toBeVisible()
        await expect(main.getByRole('link', { name: /Open on YouTube/ }).first()).toBeVisible()
        expect(await main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      }
      await checkActions()
      await main.getByRole('button', { name: 'Playlists', exact: true }).click()
      await expect(main.getByText('Demo result')).toHaveCount(0)
      await main.getByRole('button', { name: /Open playlist/ }).click()
      await expect(main.getByRole('button', { name: 'Download playlist' })).toBeVisible()
      await checkActions()
      await main.getByRole('button', { name: 'Search results' }).click()
      await main.getByRole('button', { name: 'All', exact: true }).click()
      await expect(main.getByText('Demo result')).toBeVisible()
      expect(queries).toEqual([term])
      await page.goto('/#/search?q=Radioactive')
      await page.getByRole('link', { name: /Search YouTube for/ }).click()
      await expect.poll(() => queries).toEqual([term, 'Radioactive'])
    },
  )
}
