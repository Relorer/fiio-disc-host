import { expect } from '@playwright/test'
import { test } from './fixtures'
import { external } from './helpers'

test.skip(() => external, 'Generated mixes need the mock gateway without external lists')

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await page.route('**/api/health*', async (route) => {
    const response = await route.fetch()
    const health = (await response.json()) as Record<string, unknown>
    await route.fulfill({ response, json: { ...health, externalLists: false } })
  })
  await page.goto('/#/')
})

test('pages through generated mixes on Home and opens a mix', async ({ page }) => {
  const previous = page.getByRole('button', { name: 'Previous mixes' })
  const first = page.getByRole('link', { name: 'Open For You', exact: true })
  await expect(previous).toBeDisabled()
  await expect(first).toBeInViewport()
  await page.getByRole('button', { name: 'Next mixes' }).click()
  await expect(first).not.toBeInViewport()
  await previous.click()
  await expect(previous).toBeDisabled()
  await expect(first).toBeInViewport()
  await first.click()
  await expect(page).toHaveURL(/#\/mix\//)
  await expect(page.getByRole('heading', { level: 1, name: 'For You' })).toBeVisible()
})

test('playing a generated mix in place restores the Wave preview', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'Touch devices open the mix to play it')
  const wave = page.getByRole('region', { name: 'My Wave', exact: true })
  const start = wave.getByRole('button', { name: 'Play My Wave' })
  await start.click()
  await expect(wave.getByRole('button', { name: 'Pause' })).toBeVisible()
  await page.getByRole('link', { name: 'Open For You', exact: true }).hover()
  await page.getByRole('button', { name: 'Play For You', exact: true }).click()
  await expect(start).toBeVisible()
  await expect(wave.locator('.wave-track')).toHaveText(/\S/)
  await expect(page).toHaveURL(/#\/$/)
})
