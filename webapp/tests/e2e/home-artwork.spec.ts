import { expect } from '@playwright/test'
import { test } from './fixtures'
import { external, watchErrors } from './helpers'

test.skip(external, 'Uses fictional covers from the mock gateway')

test('Home keeps a square sleeve separate from the controls in either theme', async ({ page }) => {
  const errors = watchErrors(page)
  // Wide scan with a blue centre and red borders outside the square crop.
  const scan = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 120
    canvas.height = 60
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error('Missing canvas')
    ctx.fillStyle = '#ff0000'
    ctx.fillRect(0, 0, 120, 60)
    ctx.fillStyle = '#2255aa'
    ctx.fillRect(30, 0, 60, 60)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(30, 0, 60, 15)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
    if (!blob) throw Error('Missing image')
    return Array.from(new Uint8Array(await blob.arrayBuffer()))
  })
  await page.route('**/api/media/cover/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: Buffer.from(scan) }),
  )
  await page.goto('/#/')
  const wave = page.getByRole('region', { name: /^(My Wave|Моя волна)$/ })
  const sleeve = wave.locator('canvas')
  await expect(sleeve).toHaveAttribute('data-cover', 'album')
  await expect(wave.locator('.home-backdrop')).toHaveCSS('--cover-a', '#2255aa')
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme)
    const art = await sleeve.boundingBox()
    const copy = await wave.locator('.wave-copy').boundingBox()
    if (!art || !copy) throw Error('Missing Wave artwork or controls')
    expect(art.width).toBeCloseTo(art.height, 0)
    expect(art.y + art.height <= copy.y || copy.x + copy.width <= art.x).toBe(true)
    const pixel = await sleeve.evaluate((canvas: HTMLCanvasElement) =>
      Array.from(canvas.getContext('2d')?.getImageData(canvas.width / 8, canvas.height / 2, 1, 1).data ?? []),
    )
    expect(pixel).toEqual([34, 85, 170, 255])
  }
  expect(errors).toEqual([])
})

for (const state of ['missing', 'broken', 'blank']) {
  test(`Home paints the illustrated sleeve for a ${state} cover`, async ({ page }) => {
    const errors = watchErrors(page)
    await page.route('**/api/media/cover/**', (route) => {
      if (state === 'missing') return route.fulfill({ status: 204 })
      if (state === 'broken') return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from([255, 216, 255]) })
      return route.fulfill({ contentType: 'image/png', path: 'tests/e2e/fixtures/cover.png' })
    })
    await page.goto('/#/')
    await expect(page.getByTestId('recent-albums')).toBeVisible()
    const sleeve = page.locator('.home-backdrop canvas')
    await expect(sleeve).toHaveAttribute('data-cover', 'wave')
    const painted = await sleeve.evaluate((canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext('2d')
      if (!ctx) return false
      const sky = ctx.getImageData(10, 10, 1, 1).data
      const sea = ctx.getImageData(10, canvas.height - 10, 1, 1).data
      return sky[3] === 255 && sea[3] === 255 && sky[0] > sea[0]
    })
    expect(painted).toBe(true)
    await expect(page.locator('.wave-start')).toBeEnabled()
    expect(errors).toEqual([])
  })
}
