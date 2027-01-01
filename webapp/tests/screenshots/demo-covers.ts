/**
 * Shared fixtures for the screenshot specs: the reference demo's fictional covers, drawn from
 * tests/e2e/fixtures/demo-covers into the folder the mock gateway serves them from.
 */
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import type { Browser } from '@playwright/test'
import { COVERS } from './playwright.config'

export const DEMO_COVERS_SOURCE = 'tests/e2e/fixtures/demo-covers'

export async function prepareDemoCovers(browser: Browser): Promise<void> {
  mkdirSync(COVERS, { recursive: true })
  // Drawn the same for every project: one CSS pixel a pixel, no phone viewport.
  const page = await browser.newPage({
    viewport: { width: 600, height: 600 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  })
  try {
    for (const name of readdirSync(DEMO_COVERS_SOURCE).filter((file) => file.endsWith('.svg'))) {
      const svg = readFileSync(`${DEMO_COVERS_SOURCE}/${name}`, 'utf8').replace(
        '<svg ',
        '<svg width="600" height="600" ',
      )
      await page.setContent(`<body style="margin:0">${svg}</body>`)
      await page.screenshot({
        path: `${COVERS}/${name.replace('.svg', '.png')}`,
        clip: { x: 0, y: 0, width: 600, height: 600 },
      })
    }
  } finally {
    await page.close()
  }
}
