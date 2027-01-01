import { expect } from '@playwright/test'
import { test } from './fixtures'

test.beforeEach(async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
})

test('a gateway advertising pairing still plays in the browser without a popup', async ({ page }) => {
  await page.goto('/#/album/Inner%20Space/Forma')
  await page.getByRole('button', { name: 'Play Weightless', exact: true }).click()
  await expect(page.getByTestId('toggle')).toHaveAccessibleName('Pause')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'DISC connection', includeHidden: true })).toHaveCount(0)
  await expect(page.getByText('Connect your DISC', { exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Serial number', { exact: true })).toHaveCount(0)
})

test('a reachable Host plays a track without opening a connection dialog', async ({ page, request }) => {
  await page.route(/\/$/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const path = '/Music/Test.wav'
  const listing = await request.get('/api/data/tracks?limit=1')
  const { columns, rows } = (await listing.json()) as { columns: string[]; rows: string[][] }
  const fixture = rows[0][columns.indexOf('PATH')].split('/').map(encodeURIComponent).join('/')
  await page.route('**/files/Music/Test.wav', async (route) => {
    await route.fulfill({
      response: await route.fetch({ url: new URL(`/api/media/audio${fixture}`, route.request().url()).href }),
    })
  })
  await page.route('**/api/manifest*', (route) =>
    route.fulfill({
      json: {
        entries: [{ path, name: 'Test.wav', size: 240044, mtime: 1, is_dir: false }],
        root: '/',
        truncated: false,
      },
    }),
  )

  await page.goto('/#/tracks')
  await page.getByRole('button', { name: 'Play Test', exact: true }).click()
  await expect(page.getByTestId('toggle')).toHaveAccessibleName('Pause')
  await expect(page.getByRole('button', { name: 'DISC connection', includeHidden: true })).toHaveCount(0)
  await expect(page.getByText('Connect your DISC', { exact: true })).toHaveCount(0)
})

test('a missing gateway offers retry without offering pairing', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  let releaseHealth!: () => void
  const healthPending = new Promise<void>((resolve) => (releaseHealth = resolve))
  await page.route('**/api/health', async (route) => {
    await healthPending
    await route.fulfill({ status: 404 })
  })

  await page.goto('/#/tracks')
  await expect(page.getByRole('main')).toBeVisible()
  const connection = page.getByRole('button', { name: 'DISC connection', includeHidden: true })
  try {
    await expect(connection).toHaveCount(0)
  } finally {
    releaseHealth()
  }

  await expect(page.getByRole('heading', { name: 'The DISC service does not answer.' })).toBeVisible()
  await expect(connection).toHaveCount(0)
  const retryResponse = page.waitForResponse('**/api/health')
  await page.getByRole('button', { name: 'Try again' }).click()
  expect((await retryResponse).status()).toBe(404)
  await expect(page.getByText('Connect your DISC', { exact: true })).toHaveCount(0)
})
