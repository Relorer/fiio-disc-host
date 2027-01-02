/**
 * The bottom player in a narrow window: 541–800px is the app's rail band, a
 * small desktop window or one half of a split screen. The bar is fixed to the
 * window and never scrolls sideways, so a grid column narrower than its
 * controls cuts them off outside the window instead of wrapping them
 * (owner, 2026-12-25). Every control stays inside, the queue and lyrics
 * buttons among them; the two conveniences of the right block — the
 * visualizer and the mini player — give way below 600px, as on a phone.
 */
import { expect, type Page } from '@playwright/test'
import { test } from './fixtures'
import { connectAndPair, disconnect, english, external, SERIAL, switchSide, watchErrors } from './helpers'

test.describe.configure({ mode: 'serial' })
test.skip(() => !SERIAL || external, 'Needs the mock gateway and a serial number')

/** The widest rail and the narrowest one, above the phone's 540px. */
const WIDTHS = [760, 700, 640, 600, 560, 541]

/** Buttons of the player bar cut off by the window's left or right edge. */
const cutOff = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const bar = document.querySelector('[data-testid=toggle]')?.closest('section')
    if (!bar) return ['the player bar is gone']
    return [...bar.querySelectorAll('button')]
      .filter((button) => {
        const box = button.getBoundingClientRect()
        return box.width > 0 && (box.right > innerWidth + 1 || box.left < -1)
      })
      .map(
        (button) =>
          `${button.getAttribute('aria-label') ?? button.dataset.testid ?? 'button'} at ${Math.round(button.getBoundingClientRect().right)}px of ${innerWidth}px`,
      )
  })

test('keeps every player control inside a narrow window', async ({ page }) => {
  const errors = watchErrors(page)
  await english(page)
  await connectAndPair(page)
  await switchSide(page, 'browser')
  await page.goto('/#/album/Blue%20Hours/Mira%20Sol')
  await page.getByRole('button', { name: 'Play album' }).click()
  const bar = page.getByRole('region', { name: 'Player' })
  await expect(bar.getByTestId('toggle')).toHaveAttribute('aria-label', 'Pause', { timeout: 10_000 })

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 640 })
    await expect(bar.getByRole('button', { name: 'Open queue' })).toBeVisible()
    // The bar's own controls, and the window: nothing cut off, no sideways scroll.
    expect(await cutOff(page)).toEqual([])
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), {
        message: `the window scrolls sideways at ${width}px`,
      })
      .toBe(true)
    // The visualizer and mini player stay where the hand has room (601px and
    // up); below that the phone's rule keeps the transport and the queue.
    for (const testid of ['visualizer-open', 'mini-player-open'])
      await (width > 600 ? expect(bar.getByTestId(testid)).toBeVisible() : expect(bar.getByTestId(testid)).toBeHidden())
  }

  await page.setViewportSize({ width: 1280, height: 720 })
  await disconnect(page)
  expect(errors).toEqual([])
})
