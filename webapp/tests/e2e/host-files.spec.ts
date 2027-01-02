import { expect, type Locator, type Page } from '@playwright/test'
import { test } from './fixtures'
import { readFileSync } from 'node:fs'

import { MockHost, decodeUrlPath } from './fixtures/hostFiles'

const TOGGLE = process.platform === 'darwin' ? 'Meta' : 'Control'
const SELECT_ALL = process.platform === 'darwin' ? 'Meta+a' : 'Control+a'

type DropZone = 'top' | 'bottom' | 'left' | 'right' | 'center'
type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>

interface RecordedRequest {
  method: string
  path: string
  headers: Record<string, string>
}

function effectiveZone(zone: DropZone, narrow: boolean): DropZone {
  if (!narrow) return zone
  if (zone === 'left') return 'top'
  if (zone === 'right') return 'bottom'
  return zone
}

function isNarrow(page: Page): boolean {
  return (page.viewportSize()?.width ?? 0) <= 700
}

async function setup(page: Page, baseURL: string | undefined, language = 'en', theme: 'light' | 'dark' = 'light') {
  if (!baseURL) throw new Error('baseURL missing')
  const origin = new URL(baseURL).origin
  const requests: RecordedRequest[] = []
  const host = Object.assign(new MockHost(readFileSync(new URL('./fixtures/cover.png', import.meta.url))), { requests })
  await page.emulateMedia({ colorScheme: theme })
  await page.addInitScript((lang) => localStorage.setItem('disc-player.language', lang), language)
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route(/\/files(\/|\?|$)/, (route) => {
    const req = route.request()
    const url = new URL(req.url())
    requests.push({ method: req.method(), path: decodeUrlPath(url), headers: req.headers() })
    return route.fulfill(host.handle(req.method(), url, req.headers(), req.postDataBuffer()))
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
  return { host, origin, requests }
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(1)
}

async function expectUsableListbox(pane: Locator): Promise<Locator> {
  await expect(pane).toBeVisible()
  const listbox = pane.locator('[role="listbox"]:visible')
  await expect(listbox).toBeVisible()
  await pane.scrollIntoViewIfNeeded()
  await listbox.scrollIntoViewIfNeeded()
  const metrics = await listbox.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const paneElement = element.closest<HTMLElement>('[data-host-pane-id]')
    if (!paneElement) throw new Error('Listbox is outside a pane')
    const paneRect = paneElement.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return {
      width: rect.width,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      paneLeft: paneRect.left,
      paneRight: paneRect.right,
      paneTop: paneRect.top,
      paneBottom: paneRect.bottom,
      inside: element.contains(hit),
    }
  })
  expect(metrics.width, 'listbox width').toBeGreaterThanOrEqual(80)
  expect(metrics.height, 'listbox height').toBeGreaterThanOrEqual(40)
  expect(metrics.left, 'listbox left edge').toBeGreaterThanOrEqual(metrics.paneLeft - 1)
  expect(metrics.right, 'listbox right edge').toBeLessThanOrEqual(metrics.paneRight + 1)
  expect(metrics.top, 'listbox top edge').toBeGreaterThanOrEqual(metrics.paneTop - 1)
  expect(metrics.bottom, 'listbox bottom edge').toBeLessThanOrEqual(metrics.paneBottom + 1)
  expect(metrics.inside, 'listbox center is reachable').toBe(true)
  return listbox
}

function zonePoint(paneBox: Box, zone: DropZone): { x: number; y: number } {
  const cx = paneBox.x + paneBox.width / 2
  const cy = paneBox.y + paneBox.height / 2
  const marginX = Math.max(8, paneBox.width * 0.08)
  const marginY = Math.max(8, paneBox.height * 0.08)
  const points: Record<DropZone, { x: number; y: number }> = {
    center: { x: cx, y: cy },
    left: { x: paneBox.x + marginX, y: cy },
    right: { x: paneBox.x + paneBox.width - marginX, y: cy },
    top: { x: cx, y: paneBox.y + marginY },
    bottom: { x: cx, y: paneBox.y + paneBox.height - marginY },
  }
  return points[zone]
}

async function visibleDragPoints(
  page: Page,
  source: Locator,
  target: Locator,
  targetPoint: (box: Box) => { x: number; y: number },
): Promise<{ start: { x: number; y: number }; end: { x: number; y: number } }> {
  const bounds = await page.evaluate(() => {
    const margin = 12
    let top = margin
    let bottom = window.innerHeight - margin
    const topbar = document.querySelector('.app-topbar')
    if (topbar) {
      const style = getComputedStyle(topbar)
      if (style.position === 'sticky' || style.position === 'fixed') {
        top = Math.max(top, topbar.getBoundingClientRect().bottom + margin)
      }
    }
    const player = document.querySelector('[aria-label="Player"]')
    if (player) {
      const style = getComputedStyle(player)
      const rect = player.getBoundingClientRect()
      if ((style.position === 'sticky' || style.position === 'fixed') && rect.height > 0) {
        bottom = Math.min(bottom, rect.top - margin)
      }
    }
    return { top, bottom, height: window.innerHeight }
  })
  for (let attempt = 0; attempt < 4; ++attempt) {
    const sourceBox = await source.boundingBox()
    const targetBox = await target.boundingBox()
    if (!sourceBox || !targetBox) throw new Error('Drag endpoint is not visible')
    const start = { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 }
    const end = targetPoint(targetBox)
    const minY = Math.min(start.y, end.y)
    const maxY = Math.max(start.y, end.y)
    if (minY >= bounds.top && maxY <= bounds.bottom) return { start, end }
    if (maxY - minY > bounds.bottom - bounds.top) {
      throw new Error(
        `Drag endpoints span ${Math.round(maxY - minY)}px, safe viewport is ${Math.round(bounds.bottom - bounds.top)}px`,
      )
    }
    const delta = (minY + maxY) / 2 - (bounds.top + bounds.bottom) / 2
    await page.evaluate((amount) => window.scrollBy(0, amount), delta)
    await page.waitForTimeout(50)
  }
  throw new Error('Could not bring both drag endpoints into view')
}

async function dragTab(page: Page, tab: Locator, targetPane: Locator, zone: DropZone): Promise<void> {
  await targetPane.scrollIntoViewIfNeeded()
  await tab.scrollIntoViewIfNeeded()
  const { start, end: target } = await visibleDragPoints(page, tab, targetPane, (box) => zonePoint(box, zone))
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  try {
    await page.mouse.move(start.x + 10, start.y + 8, { steps: 4 })
    await page.mouse.move(target.x, target.y, { steps: 14 })
    await expect(page.getByTestId('host-tab-ghost')).toBeVisible()
    const preview = page.getByTestId('host-drop-preview')
    await expect(preview).toBeVisible()
    await expect(preview).toHaveAttribute('data-zone', effectiveZone(zone, isNarrow(page)))
    const shape = await preview.evaluate((element) => {
      const style = getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      const pane = element.closest('[data-host-pane-id]')?.getBoundingClientRect()
      return {
        borders: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth],
        radius: Number.parseFloat(style.borderTopLeftRadius),
        inside:
          pane !== undefined &&
          rect.left >= pane.left - 1 &&
          rect.top >= pane.top - 1 &&
          rect.right <= pane.right + 1 &&
          rect.bottom <= pane.bottom + 1,
      }
    })
    expect(shape.borders).toEqual(['2px', '2px', '2px', '2px'])
    expect(shape.radius).toBeGreaterThan(0)
    expect(shape.inside).toBe(true)
  } finally {
    await page.mouse.up()
  }
}

async function dragPointer(
  page: Page,
  source: Locator,
  target: Locator,
  options: {
    copy?: boolean
    point?: (box: Box) => { x: number; y: number }
    onOver?: () => Promise<void>
  } = {},
): Promise<void> {
  await source.scrollIntoViewIfNeeded()
  await target.scrollIntoViewIfNeeded()
  const { start, end } = await visibleDragPoints(
    page,
    source,
    target,
    options.point ?? ((box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })),
  )
  if (options.copy) await page.keyboard.down('Alt')
  try {
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    try {
      await page.mouse.move(start.x - 14, start.y + 6, { steps: 5 })
      await page.mouse.move(start.x - 26, start.y + 12, { steps: 4 })
      await page.mouse.move(end.x, end.y, { steps: 14 })
      await page.mouse.move(end.x + 2, end.y + 2, { steps: 3 })
      await page.waitForTimeout(30)
      if (options.onOver) await options.onOver()
    } finally {
      await page.mouse.up()
    }
  } finally {
    if (options.copy) await page.keyboard.up('Alt')
  }
}

async function dragDivider(page: Page, divider: Locator, dx: number, dy: number): Promise<void> {
  await divider.scrollIntoViewIfNeeded()
  const box = await divider.boundingBox()
  if (!box) throw new Error('Divider is not visible')
  const startX = box.x + box.width / 2
  const startY = box.y + box.height / 2
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  try {
    await page.mouse.move(startX + dx, startY + dy, { steps: 10 })
  } finally {
    await page.mouse.up()
  }
}

async function dividerValue(divider: Locator): Promise<number> {
  return Number(await divider.getAttribute('aria-valuenow'))
}

async function orderedPaths(pane: Locator): Promise<string[]> {
  return pane.locator('[role="option"]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-path') ?? ''))
}

type SortKey = 'name' | 'size' | 'modified'
const SORT_KEY_NAMES: Record<SortKey, string> = { name: 'Name', size: 'Size', modified: 'Modified' }
const SORT_DIRECTION_NAMES = { asc: 'Ascending', desc: 'Descending' } as const

async function openPaneSearch(pane: Locator): Promise<Locator> {
  const toggle = pane.locator('[data-testid="host-search-toggle"]:visible')
  if ((await toggle.count()) > 0 && (await toggle.isVisible())) {
    await toggle.click()
    await expect(pane.locator('[data-testid="host-file-tab"]:visible')).toHaveClass(/host-search-open/)
  }
  return pane.locator('input[type="search"]:visible')
}

async function closePaneSearch(pane: Locator): Promise<void> {
  const close = pane.locator('.host-search-close:visible')
  if (await close.count()) {
    await close.click()
    await expect(pane.locator('[data-testid="host-file-tab"]:visible')).not.toHaveClass(/host-search-open/)
  }
}

async function setPaneFilter(pane: Locator, value: string): Promise<void> {
  const search = await openPaneSearch(pane)
  await search.fill(value)
  await closePaneSearch(pane)
}

async function expectPaneFilter(pane: Locator, value: string): Promise<void> {
  const search = await openPaneSearch(pane)
  await expect(search).toHaveValue(value)
  await closePaneSearch(pane)
}

async function chooseSortKey(pane: Locator, key: SortKey): Promise<void> {
  const menu = pane.locator('[data-testid="host-sort-menu"]:visible')
  if ((await menu.count()) > 0 && (await menu.isVisible())) {
    await menu.click()
    await pane.getByRole('menu').getByRole('menuitemradio', { name: SORT_KEY_NAMES[key] }).click()
  } else {
    await pane.locator('select[aria-label="Sort by"]:visible').selectOption(key)
  }
}

async function chooseSortDirection(pane: Locator, direction: 'asc' | 'desc'): Promise<void> {
  const menu = pane.locator('[data-testid="host-sort-menu"]:visible')
  const label = SORT_DIRECTION_NAMES[direction]
  if ((await menu.count()) > 0 && (await menu.isVisible())) {
    await menu.click()
    await pane.getByRole('menu').getByRole('menuitemradio', { name: label }).click()
  } else {
    const button = pane.locator('button.host-toolbar-sort-dir:visible')
    const current = await button.getAttribute('aria-label')
    if (!current?.includes(label)) await button.click()
  }
}

async function expectSortKey(pane: Locator, key: SortKey): Promise<void> {
  const menu = pane.locator('[data-testid="host-sort-menu"]:visible')
  if ((await menu.count()) > 0 && (await menu.isVisible())) {
    await expect(menu).toHaveAttribute('aria-label', new RegExp(SORT_KEY_NAMES[key]))
  } else {
    await expect(pane.locator('select[aria-label="Sort by"]:visible')).toHaveValue(key)
  }
}

async function expectSortDirection(pane: Locator, direction: 'asc' | 'desc'): Promise<void> {
  const label = SORT_DIRECTION_NAMES[direction]
  const menu = pane.locator('[data-testid="host-sort-menu"]:visible')
  if ((await menu.count()) > 0 && (await menu.isVisible())) {
    await expect(menu).toHaveAttribute('aria-label', new RegExp(label))
  } else {
    await expect(pane.locator('button.host-toolbar-sort-dir:visible')).toHaveAttribute('aria-label', new RegExp(label))
  }
}

async function expectSingleRowToolbar(pane: Locator): Promise<void> {
  const toolbar = pane.getByTestId('host-tab-toolbar')
  await expect(toolbar).toBeVisible()
  const metrics = await toolbar.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const paneRect = element.closest('[data-host-pane-id]')?.getBoundingClientRect()
    const children = [...element.children]
      .filter((child) => {
        const style = getComputedStyle(child)
        const childRect = child.getBoundingClientRect()
        return style.display !== 'none' && style.visibility !== 'hidden' && childRect.width > 0 && childRect.height > 0
      })
      .map((child) => {
        const childRect = child.getBoundingClientRect()
        return {
          left: childRect.left,
          right: childRect.right,
          top: childRect.top,
          bottom: childRect.bottom,
          height: childRect.height,
        }
      })
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      paneLeft: paneRect?.left ?? rect.left,
      paneRight: paneRect?.right ?? rect.right,
      children,
    }
  })
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1)
  expect(metrics.height).toBeLessThanOrEqual(34)
  expect(metrics.children.length).toBeGreaterThanOrEqual(5)
  for (const child of metrics.children) {
    expect(child.left).toBeGreaterThanOrEqual(metrics.paneLeft - 1)
    expect(child.right).toBeLessThanOrEqual(metrics.paneRight + 1)
    expect(child.top).toBeGreaterThanOrEqual(metrics.top - 1)
    expect(child.bottom).toBeLessThanOrEqual(metrics.bottom + 1)
    expect(child.height).toBeLessThanOrEqual(metrics.height + 1)
  }
}

async function expectSearchFocusOutlineUnclipped(search: Locator): Promise<void> {
  await search.focus()
  await expect(search).toBeFocused()
  const metrics = await search.evaluate((element) => {
    const input = element as HTMLInputElement
    const style = getComputedStyle(input)
    const rect = input.getBoundingClientRect()
    const toolbar = input.closest('[data-testid="host-tab-toolbar"]')?.getBoundingClientRect()
    const pane = input.closest('[data-host-pane-id]')?.getBoundingClientRect()
    const outlineWidth = Number.parseFloat(style.outlineWidth)
    const outlineOffset = Number.parseFloat(style.outlineOffset)
    const outlineTop = rect.top - outlineOffset - outlineWidth
    const outlineBottom = rect.bottom + outlineOffset + outlineWidth
    const outlineLeft = rect.left - outlineOffset - outlineWidth
    const outlineRight = rect.right + outlineOffset + outlineWidth
    return {
      focusVisible: input.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth,
      outlineOffset,
      outlineColor: style.outlineColor,
      rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
      outline: { top: outlineTop, bottom: outlineBottom, left: outlineLeft, right: outlineRight },
      toolbar: toolbar ? { top: toolbar.top, bottom: toolbar.bottom, left: toolbar.left, right: toolbar.right } : null,
      pane: pane ? { top: pane.top, bottom: pane.bottom, left: pane.left, right: pane.right } : null,
    }
  })
  expect(metrics.focusVisible).toBe(true)
  expect(metrics.outlineStyle).toBe('solid')
  expect(metrics.outlineWidth).toBeGreaterThanOrEqual(2)
  expect(metrics.outlineOffset).toBeLessThanOrEqual(-2)
  expect(metrics.outlineColor).not.toBe('rgba(0, 0, 0, 0)')
  expect(metrics.outline.top).toBeGreaterThanOrEqual(metrics.rect.top - 0.5)
  expect(metrics.outline.bottom).toBeLessThanOrEqual(metrics.rect.bottom + 0.5)
  expect(metrics.outline.left).toBeGreaterThanOrEqual(metrics.rect.left - 0.5)
  expect(metrics.outline.right).toBeLessThanOrEqual(metrics.rect.right + 0.5)
  if (metrics.toolbar) {
    expect(metrics.outline.top).toBeGreaterThanOrEqual(metrics.toolbar.top - 0.5)
    expect(metrics.outline.bottom).toBeLessThanOrEqual(metrics.toolbar.bottom + 0.5)
    expect(metrics.outline.left).toBeGreaterThanOrEqual(metrics.toolbar.left - 0.5)
    expect(metrics.outline.right).toBeLessThanOrEqual(metrics.toolbar.right + 0.5)
  }
  if (metrics.pane) {
    expect(metrics.outline.top).toBeGreaterThanOrEqual(metrics.pane.top - 0.5)
    expect(metrics.outline.bottom).toBeLessThanOrEqual(metrics.pane.bottom + 0.5)
    expect(metrics.outline.left).toBeGreaterThanOrEqual(metrics.pane.left - 0.5)
    expect(metrics.outline.right).toBeLessThanOrEqual(metrics.pane.right + 0.5)
  }
}

test('Host files: folder double-click is stable and multiple files download as one archive', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await setup(page, baseURL, 'en')
  await page.goto('/#/card/files')
  await expect(page.getByTestId('host-file-manager')).toBeVisible()
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Notes"]')).toBeVisible()
  await expect(pane.locator('input[type="checkbox"]')).toHaveCount(0)

  await pane.locator('[data-path="/Notes"]').dblclick()
  await expect(pane.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await expect(pane.locator('[data-path="/Notes/plan.md"]')).toBeVisible()
  await expect(pane.locator('[data-path="/Notes"]')).toHaveCount(0)

  await pane.locator('[data-path="/Notes/readme.txt"]').click()
  await pane.locator('[data-path="/Notes/plan.md"]').click({ modifiers: [TOGGLE] })
  await expect(pane.locator('[data-path="/Notes/readme.txt"]')).toHaveAttribute('aria-selected', 'true')
  await expect(pane.locator('[data-path="/Notes/plan.md"]')).toHaveAttribute('aria-selected', 'true')

  const download = page.waitForEvent('download')
  await page.getByTestId('host-download').click()
  const archive = await download
  expect(archive.suggestedFilename()).toBe('Card.tar')
  const contents = readFileSync(await archive.path(), 'utf8')
  expect(contents).toContain('Card/plan.md')
  expect(contents).toContain('Card/readme.txt')
  expect(contents).toContain('Hello from the card')
})

test('Host files: default grid, list switching, selection and filter/sort', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await setup(page, baseURL, 'en')
  await page.goto('/#/card/files')
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Notes"]')).toBeVisible()
  const tab = pane.getByTestId('host-file-tab')
  const listbox = pane.locator('[role="listbox"]:visible')
  await expect(tab).toHaveAttribute('data-view', 'grid')
  await expect(listbox).toHaveAttribute('data-view', 'grid')
  expect(Number(await listbox.getAttribute('data-columns'))).toBeGreaterThan(1)
  await expect(pane.getByTestId('host-view-grid')).toHaveAttribute('aria-pressed', 'true')
  await expect(pane.getByTestId('host-view-list')).toHaveAttribute('aria-pressed', 'false')
  await expect(pane.locator('input[type="checkbox"]')).toHaveCount(0)

  await pane.locator('[data-path="/Notes"]').dblclick()
  const readme = pane.locator('[data-path="/Notes/readme.txt"]')
  const plan = pane.locator('[data-path="/Notes/plan.md"]')
  await expect(readme).toBeVisible()
  await expect(plan).toBeVisible()

  const selectedPaths = () =>
    pane
      .locator('[role="option"][aria-selected="true"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-path')))

  await readme.click()
  expect(await selectedPaths()).toEqual(['/Notes/readme.txt'])
  await expect(readme).toHaveClass(/bg-selected/)
  await expect(plan).not.toHaveClass(/bg-selected/)

  await plan.click({ modifiers: ['Shift'] })
  expect(await selectedPaths()).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])

  await readme.click({ modifiers: [TOGGLE] })
  expect(await selectedPaths()).toEqual(['/Notes/plan.md'])

  await readme.focus()
  await page.keyboard.press('Space')
  expect(await selectedPaths()).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])

  await page.keyboard.press('Escape')
  expect(await selectedPaths()).toEqual([])

  await readme.focus()
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedPaths()).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedPaths()).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])
  await expect(pane.getByTestId('host-select-all')).toHaveCount(0)

  await setPaneFilter(pane, 'readme')
  await expect(readme).toBeVisible()
  await expect(plan).toHaveCount(0)
  await chooseSortKey(pane, 'modified')
  await expectSortKey(pane, 'modified')
  await chooseSortDirection(pane, 'desc')
  await expectSortDirection(pane, 'desc')
  await setPaneFilter(pane, '')
  await expect.poll(() => orderedPaths(pane)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])

  await readme.click()
  await pane.getByTestId('host-view-list').click()
  await expect(tab).toHaveAttribute('data-view', 'list')
  await expect(listbox).toHaveAttribute('data-view', 'list')
  await expect(listbox).toHaveAttribute('data-columns', '1')
  await expect(pane.getByTestId('host-view-list')).toHaveAttribute('aria-pressed', 'true')
  await expect(pane.getByTestId('host-view-grid')).toHaveAttribute('aria-pressed', 'false')
  await expect(readme).toHaveAttribute('aria-selected', 'true')

  await pane.getByTestId('host-view-grid').click()
  await expect(tab).toHaveAttribute('data-view', 'grid')
  await expect(listbox).toHaveAttribute('data-view', 'grid')
  await expect(readme).toHaveAttribute('aria-selected', 'true')
})

test('Host files: nested tab drag, both-axis resize, merge, close and retained tab state', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(120_000)
  const { host } = await setup(page, baseURL, 'en')
  host.mkdir('/Scroll')
  for (let index = 0; index < 30; ++index) {
    host.writeFile(`/Scroll/item-${String(index).padStart(2, '0')}.txt`, `item ${index}\n`)
  }
  await page.goto('/#/card/files')
  const panes = page.getByTestId('host-panes')
  await expect(panes).toHaveAttribute('data-pane-count', '1')
  await expect(panes).toHaveAttribute('data-split', 'single')
  const narrow = isNarrow(page)
  const pane1 = page.getByTestId('host-pane-1')
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()

  // Prepare a tab with folder, filter, sort, view, selection and history state.
  await pane1.locator('[data-path="/Notes"]').dblclick()
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await setPaneFilter(pane1, 'readme')
  await pane1.locator('[data-path="/Notes/readme.txt"]').click()
  await chooseSortKey(pane1, 'size')
  await chooseSortDirection(pane1, 'desc')
  await pane1.locator('[data-testid="host-view-list"]:visible').click()
  await expect(pane1.locator('[role="listbox"]:visible')).toHaveAttribute('data-view', 'list')

  // A second tab with a scrolled list that will be moved into a new pane.
  await pane1.getByTestId('host-new-tab').click()
  await expect(pane1.locator('[data-path="/Scroll"]')).toBeVisible()
  await pane1.locator('[data-testid="host-view-list"]:visible').click()
  await pane1.locator('[data-path="/Scroll"]').dblclick()
  await expect(pane1.locator('[data-path="/Scroll/item-00.txt"]')).toBeVisible()
  const scrollList = pane1.getByRole('listbox')
  await scrollList.evaluate((element) => {
    element.scrollTop = 420
    element.dispatchEvent(new Event('scroll'))
  })
  await expect.poll(() => scrollList.evaluate((element) => element.scrollTop)).toBeGreaterThan(400)

  await dragTab(page, pane1.getByRole('tab', { name: 'Scroll' }), pane1, 'right')
  await expect(panes).toHaveAttribute('data-pane-count', '2')
  await expect(panes).toHaveAttribute('data-split', narrow ? 'stacked' : 'side')
  const pane2 = page.getByTestId('host-pane-2')
  await expect(pane2).toBeVisible()

  // The moved tab kept its folder, view and scroll position.
  await expect(pane2.getByRole('tab', { name: 'Scroll' })).toHaveAttribute('aria-selected', 'true')
  await expect(pane2.locator('[role="listbox"]:visible')).toHaveAttribute('data-view', 'list')
  await expect(pane2.locator('[data-path="/Scroll/item-00.txt"]')).toBeVisible()
  await expect
    .poll(() => pane2.locator('[role="listbox"]:visible').evaluate((element) => element.scrollTop))
    .toBeGreaterThan(400)
  await expect(pane2.getByTestId('host-view-list')).toHaveAttribute('aria-pressed', 'true')

  // The remaining tab kept its own state and history.
  await expect(pane1.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true')
  await expectPaneFilter(pane1, 'readme')
  await expectSortKey(pane1, 'size')
  await expectSortDirection(pane1, 'desc')
  await expect(pane1.locator('[data-testid="host-view-list"]:visible')).toHaveAttribute('aria-pressed', 'true')
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toHaveAttribute('aria-selected', 'true')

  // Split the right/bottom pane again to build three nested panes.
  await pane2.getByTestId('host-new-tab').click()
  await dragTab(page, pane2.getByRole('tab', { name: 'SD Card' }), pane2, 'bottom')
  await expect(panes).toHaveAttribute('data-pane-count', '3')
  const pane3 = page.getByTestId('host-pane-3')
  await expect(pane3).toBeVisible()
  await expect(pane2.getByRole('tab', { name: 'Scroll' })).toHaveAttribute('aria-selected', 'true')
  await expect
    .poll(() => pane2.locator('[role="listbox"]:visible').evaluate((element) => element.scrollTop))
    .toBeGreaterThan(400)
  await expect(page.locator('[data-split-id="split-1"]')).toHaveAttribute('data-axis', narrow ? 'column' : 'row')
  await expect(page.locator('[data-split-id="split-2"]')).toHaveAttribute('data-axis', 'column')
  await expect(page.getByRole('separator')).toHaveCount(2)
  const paneBoxes = await Promise.all([pane1, pane2, pane3].map((pane) => pane.boundingBox()))
  if (paneBoxes.some((box) => !box)) throw new Error('Nested panes are not visible')
  const [box1, box2, box3] = paneBoxes as Box[]
  if (narrow) {
    expect(Math.abs(box2.x - box1.x)).toBeLessThan(2)
    expect(Math.abs(box3.x - box2.x)).toBeLessThan(2)
    expect(box2.y).toBeGreaterThan(box1.y + box1.height - 20)
    expect(box3.y).toBeGreaterThan(box2.y + box2.height - 20)
  } else {
    expect(box2.x).toBeGreaterThan(box1.x + box1.width - 1)
    expect(Math.abs(box2.x - box3.x)).toBeLessThan(2)
    expect(Math.abs(box2.width - box3.width)).toBeLessThan(2)
    expect(box3.y).toBeGreaterThan(box2.y + box2.height - 20)
  }
  const divider1 = page.getByTestId('host-split-divider-split-1')
  const divider2 = page.getByTestId('host-split-divider-split-2')
  await expect(divider1).toHaveAttribute('role', 'separator')
  await expect(divider2).toHaveAttribute('role', 'separator')
  await expect(divider1).toHaveAttribute('aria-orientation', narrow ? 'horizontal' : 'vertical')
  await expect(divider2).toHaveAttribute('aria-orientation', 'horizontal')

  // Every nested pane has a real, clickable listbox.
  for (const pane of [pane1, pane2, pane3]) {
    const listbox = await expectUsableListbox(pane)
    const row =
      pane === pane2 ? listbox.locator('[data-path="/Scroll/item-09.txt"]') : listbox.locator('[role="option"]').first()
    await row.click()
    await expect(row).toHaveAttribute('aria-selected', 'true')
  }
  await expectNoHorizontalOverflow(page)

  // Resize the first axis (root divider) with the pointer, then restore it so
  // the nested panes keep enough room for their own divider on a phone stack.
  expect(await dividerValue(divider1)).toBe(50)
  await dragDivider(page, divider1, narrow ? 0 : 60, narrow ? 28 : 0)
  expect(await dividerValue(divider1)).toBeGreaterThan(50)
  await divider1.dblclick()
  await expect(divider1).toHaveAttribute('aria-valuenow', '50')

  // Resize the nested axis (divider) with the pointer.
  expect(await dividerValue(divider2)).toBe(50)
  await dragDivider(page, divider2, 0, 22)
  expect(await dividerValue(divider2)).toBeGreaterThan(50)

  for (const pane of [pane1, pane2, pane3]) await expectUsableListbox(pane)
  await expectNoHorizontalOverflow(page)

  // Keyboard resize and double-click reset work on the nested divider.
  const beforeKey = await dividerValue(divider2)
  await divider2.focus()
  await page.keyboard.press('ArrowUp')
  expect(await dividerValue(divider2)).toBeLessThan(beforeKey)
  await divider2.dblclick()
  await expect(divider2).toHaveAttribute('aria-valuenow', '50')

  // Drag the single tab of pane 3 into a visible neighboring pane to merge and
  // collapse the empty branch. On a phone stack, pane 2 is the reachable neighbor.
  const mergePane = narrow ? pane2 : pane1
  await dragTab(page, pane3.getByRole('tab', { name: 'SD Card' }), mergePane, 'center')
  await expect(panes).toHaveAttribute('data-pane-count', '2')
  await expect(page.getByTestId('host-pane-3')).toHaveCount(0)
  await expect(page.locator('[data-split-id="split-2"]')).toHaveCount(0)
  await expect(mergePane.getByRole('tab', { name: 'SD Card' })).toHaveAttribute('aria-selected', 'true')
  await expect(mergePane.locator('[data-path="/Archive"]')).toBeVisible()

  await pane1.getByRole('tab', { name: 'Notes' }).click()
  await expectPaneFilter(pane1, 'readme')
  await expectSortKey(pane1, 'size')
  await expectSortDirection(pane1, 'desc')
  await expect(pane1.locator('[data-testid="host-view-list"]:visible')).toHaveAttribute('aria-pressed', 'true')
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toHaveAttribute('aria-selected', 'true')
  if (narrow) await pane2.getByRole('tab', { name: 'Scroll' }).click()
  await expect(pane2.getByRole('tab', { name: 'Scroll' })).toHaveAttribute('aria-selected', 'true')
  await expect
    .poll(() => pane2.locator('[role="listbox"]:visible').evaluate((element) => element.scrollTop))
    .toBeGreaterThan(400)

  // Closing a tab keeps the pane; closing the last tab of a pane collapses it.
  const sdTab = mergePane.getByRole('tab', { name: 'SD Card' })
  await sdTab.locator('..').getByRole('button', { name: 'Close tab' }).click()
  await expect(mergePane.getByRole('tab', { name: 'SD Card' })).toHaveCount(0)
  await expect(panes).toHaveAttribute('data-pane-count', '2')
  await expect(pane1.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true')

  await pane2.getByRole('tab', { name: 'Scroll' }).locator('..').getByRole('button', { name: 'Close tab' }).click()
  await expect(panes).toHaveAttribute('data-pane-count', '1')
  await expect(panes).toHaveAttribute('data-split', 'single')
  await expect(page.getByTestId('host-pane-2')).toHaveCount(0)
  await expect(page.locator('[data-split-id="split-1"]')).toHaveCount(0)
  await expectPaneFilter(pane1, 'readme')
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toHaveAttribute('aria-selected', 'true')
  await expectUsableListbox(pane1)

  // History survives all layout changes: clear the filter and go back to the root.
  await setPaneFilter(pane1, '')
  await pane1.getByRole('button', { name: 'Back' }).click()
  await expect(pane1.locator('[data-path="/Scroll"]')).toBeVisible()
  await expect(pane1.getByRole('tab', { name: 'SD Card' })).toHaveAttribute('aria-selected', 'true')
})

test('Host files: real file drag moves across panes and tabs and blocks forbidden drops', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(90_000)
  const { host, requests } = await setup(page, baseURL, 'en')
  const dialogs: string[] = []
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message())
    void dialog.dismiss()
  })
  await page.goto('/#/card/files')
  const pane1 = page.getByTestId('host-pane-1')
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()
  await pane1.locator('[data-path="/Notes"]').dblclick()
  await pane1.getByTestId('host-new-tab').click()
  await dragTab(page, pane1.getByRole('tab', { name: 'SD Card' }), pane1, 'right')
  const panes = page.getByTestId('host-panes')
  await expect(panes).toHaveAttribute('data-pane-count', '2')
  const pane2 = page.getByTestId('host-pane-2')
  await expect(pane2.locator('[data-path="/Archive"]')).toBeVisible()
  const transferCount = () =>
    requests.filter((request) => request.method === 'MOVE' || request.method === 'COPY').length

  // Valid pane/root target: show the check mark and move the file.
  await dragPointer(page, pane1.locator('[data-path="/Notes/plan.md"]'), pane2.getByTestId('host-file-tab'), {
    point: (box) => ({ x: box.x + box.width / 2, y: box.y + 16 }),
    onOver: async () => {
      await expect(pane2.getByTestId('host-file-tab')).toHaveAttribute('data-drop-state', 'valid')
      await expect(pane2.getByTestId('host-file-tab').locator('[data-drop-icon="check"]')).toBeVisible()
    },
  })
  await expect.poll(() => host.nodes.has('/plan.md')).toBe(true)
  expect(host.nodes.has('/Notes/plan.md')).toBe(false)
  await expect(pane1.locator('[data-path="/Notes/plan.md"]')).toHaveCount(0)
  await expect(pane2.locator('[data-path="/plan.md"]')).toBeVisible()
  expect(
    requests.some(
      (request) => request.method === 'MOVE' && request.path === '/Notes/plan.md' && request.headers.destination,
    ),
  ).toBe(true)
  await expect(page.getByTestId('host-error')).toHaveCount(0)

  // Valid tab target: dropping on another tab in the same pane moves into that tab's folder.
  await pane1.getByTestId('host-new-tab').click()
  await pane1.getByRole('tab', { name: 'Notes' }).click()
  const rootTab = pane1.getByRole('tab', { name: 'SD Card' }).locator('..')
  await dragPointer(page, pane1.locator('[data-path="/Notes/readme.txt"]'), rootTab, {
    onOver: async () => {
      await expect(rootTab).toHaveAttribute('data-drop-state', 'valid')
      await expect(rootTab.locator('[data-drop-icon="check"]')).toBeVisible()
    },
  })
  await expect.poll(() => host.nodes.has('/readme.txt')).toBe(true)
  expect(host.nodes.has('/Notes/readme.txt')).toBe(false)
  expect(
    requests.some(
      (request) =>
        request.method === 'MOVE' &&
        request.path === '/Notes/readme.txt' &&
        request.headers.destination.includes('/readme.txt'),
    ),
  ).toBe(true)

  // Forbidden target: dragging a folder onto itself shows the ban mark and does nothing.
  const archiveRow = pane2.locator('[data-path="/Archive"]')
  await archiveRow.click()
  const beforeInvalid = transferCount()
  await dragPointer(page, archiveRow, archiveRow, {
    onOver: async () => {
      await expect(archiveRow).toHaveAttribute('data-drop-state', 'invalid')
      await expect(archiveRow.locator('[data-drop-icon="ban"]')).toBeVisible()
      await expect(archiveRow).toHaveClass(/ring-notice/)
    },
  })
  await expect.poll(() => archiveRow.getAttribute('data-drop-state')).toBeNull()
  expect(transferCount()).toBe(beforeInvalid)
  expect(host.nodes.has('/Archive')).toBe(true)
  await expect(page.getByTestId('host-error')).toHaveCount(0)
  await expect(page.getByTestId('host-file-manager').getByRole('alert')).toHaveCount(0)

  // Forbidden tab target: dropping a root folder on the root tab is also blocked.
  const pane2RootTab = pane2.getByRole('tab', { name: 'SD Card' }).locator('..')
  await archiveRow.click()
  const beforeTabInvalid = transferCount()
  await dragPointer(page, archiveRow, pane2RootTab, {
    onOver: async () => {
      await expect(pane2RootTab).toHaveAttribute('data-drop-state', 'invalid')
      await expect(pane2RootTab.locator('[data-drop-icon="ban"]')).toBeVisible()
    },
  })
  await expect.poll(() => pane2RootTab.getAttribute('data-drop-state')).toBeNull()
  expect(transferCount()).toBe(beforeTabInvalid)
  expect(host.nodes.has('/Archive')).toBe(true)
  await expect(page.getByTestId('host-error')).toHaveCount(0)
  await expect(page.getByTestId('host-file-manager').getByRole('alert')).toHaveCount(0)
  expect(dialogs).toEqual([])
})

test('Host files: modifier copy and folder drop show valid feedback and block forbidden folder drops', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(90_000)
  const { host, requests } = await setup(page, baseURL, 'en')
  host.mkdir('/Notes/Target')
  const dialogs: string[] = []
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message())
    void dialog.dismiss()
  })
  await page.goto('/#/card/files')
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Notes"]')).toBeVisible()
  await pane.locator('[data-path="/Notes"]').dblclick()
  const target = pane.locator('[data-path="/Notes/Target"]')
  await expect(target).toBeVisible()
  const transferCount = () =>
    requests.filter((request) => request.method === 'MOVE' || request.method === 'COPY').length

  // Modifier copy into a folder shows the check mark and copies instead of moving.
  await dragPointer(page, pane.locator('[data-path="/Notes/readme.txt"]'), target, {
    copy: true,
    onOver: async () => {
      await expect(target).toHaveAttribute('data-drop-state', 'valid')
      await expect(target.locator('[data-drop-icon="check"]')).toBeVisible()
    },
  })
  await expect.poll(() => host.nodes.has('/Notes/Target/readme.txt')).toBe(true)
  expect(host.nodes.has('/Notes/readme.txt')).toBe(true)
  expect(
    requests.some(
      (request) =>
        request.method === 'COPY' &&
        request.path === '/Notes/readme.txt' &&
        request.headers.destination.includes('/Notes/Target/readme.txt'),
    ),
  ).toBe(true)

  // Valid folder target moves the file into the folder.
  await dragPointer(page, pane.locator('[data-path="/Notes/plan.md"]'), target, {
    onOver: async () => {
      await expect(target).toHaveAttribute('data-drop-state', 'valid')
      await expect(target.locator('[data-drop-icon="check"]')).toBeVisible()
    },
  })
  await expect.poll(() => host.nodes.has('/Notes/Target/plan.md')).toBe(true)
  expect(host.nodes.has('/Notes/plan.md')).toBe(false)
  expect(
    requests.some(
      (request) =>
        request.method === 'MOVE' &&
        request.path === '/Notes/plan.md' &&
        request.headers.destination.includes('/Notes/Target/plan.md'),
    ),
  ).toBe(true)

  // Forbidden target: dragging a folder onto itself shows the ban mark and sends nothing.
  const beforeInvalid = transferCount()
  await dragPointer(page, target, target, {
    onOver: async () => {
      await expect(target).toHaveAttribute('data-drop-state', 'invalid')
      await expect(target.locator('[data-drop-icon="ban"]')).toBeVisible()
      await expect(target).toHaveClass(/ring-notice/)
    },
  })
  await expect.poll(() => target.getAttribute('data-drop-state')).toBeNull()
  expect(transferCount()).toBe(beforeInvalid)
  expect(host.nodes.has('/Notes/Target/plan.md')).toBe(true)
  await expect(page.getByTestId('host-error')).toHaveCount(0)
  await expect(page.getByTestId('host-file-manager').getByRole('alert')).toHaveCount(0)
  expect(dialogs).toEqual([])
})

test('Host files: preview conditional save and guard, create/rename, conflict, recursive delete, dropped upload', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(90_000)
  const { host } = await setup(page, baseURL, 'en')
  await page.goto('/#/card/files')
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Notes"]')).toBeVisible()

  // External drop of a file uses the background upload queue and refreshes the folder.
  await page.evaluate(() => {
    const target = [...document.querySelectorAll('[data-testid="host-file-tab"]')].find(
      (element) => (element as HTMLElement).offsetParent !== null,
    )
    if (!target) throw new Error('Active tab missing')
    const transfer = new DataTransfer()
    transfer.items.add(new File(['dropped text'], 'dropped.txt', { type: 'text/plain' }))
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  })
  await expect(pane.locator('[data-path="/dropped.txt"]')).toBeVisible()
  expect(host.nodes.has('/dropped.txt')).toBe(true)
  expect(host.requests.find((r) => r.path === '/dropped.txt' && r.method === 'PUT')?.headers['if-none-match']).toBe('*')

  await pane.locator('[data-path="/Notes"]').dblclick()
  await expect(pane.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()

  await pane.locator('[data-path="/Notes/readme.txt"] button').click()
  const preview = page.getByTestId('host-preview-dialog')
  await expect(preview).toBeVisible()
  const editor = preview.locator('textarea')
  await expect(editor).toHaveValue('Hello from the card\n')
  expect(
    host.requests.some(
      (request) =>
        request.method === 'GET' && request.path === '/Notes/readme.txt' && request.headers.accept === 'text/plain',
    ),
  ).toBe(true)

  await editor.fill('Updated from test')
  await preview.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(preview.getByText('Saved.')).toBeVisible()
  const saved = host.nodes.get('/Notes/readme.txt')
  expect(saved?.kind === 'file' ? saved.content.toString('utf8') : '').toBe('Updated from test')
  expect(
    host.requests.some(
      (request) =>
        request.method === 'PUT' &&
        request.path === '/Notes/readme.txt' &&
        request.headers['if-match'] === '"readme-v1"',
    ),
  ).toBe(true)

  host.writeFile('/Notes/readme.txt', 'Remote change\n', '"remote"')
  await editor.fill('Draft conflict')
  await preview.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(preview.getByText(/changed elsewhere/)).toBeVisible()
  await expect(editor).toHaveValue('Draft conflict')
  page.once('dialog', (dialog) => dialog.accept())
  await preview.getByRole('button', { name: 'Reload' }).click()
  await expect(editor).toHaveValue('Remote change\n')

  await editor.fill('Unsaved draft')
  page.once('dialog', (dialog) => {
    expect(dialog.message()).toContain('Discard unsaved changes?')
    void dialog.dismiss()
  })
  await preview.getByRole('button', { name: 'Close' }).click()
  await expect(preview).toBeVisible()
  page.once('dialog', (dialog) => dialog.accept())
  await preview.getByRole('button', { name: 'Close' }).click()
  await expect(preview).toBeHidden()

  await page.getByTestId('host-new-folder').click()
  const nameDialog = page.getByTestId('host-name-dialog')
  await expect(nameDialog).toBeVisible()
  await nameDialog.locator('input').fill('Fresh')
  await nameDialog.getByRole('button', { name: 'Create' }).click()
  await expect(pane.locator('[data-path="/Notes/Fresh"]')).toBeVisible()

  await page.getByTestId('host-new-file').click()
  await nameDialog.locator('input').fill('draft.txt')
  await nameDialog.getByRole('button', { name: 'Create' }).click()
  await expect(pane.locator('[data-path="/Notes/draft.txt"]')).toBeVisible()

  await pane.locator('[data-path="/Notes/draft.txt"]').click()
  await page.getByTestId('host-rename').click()
  await nameDialog.locator('input').fill('renamed.txt')
  await nameDialog.getByRole('button', { name: 'Rename' }).click()
  await expect(pane.locator('[data-path="/Notes/renamed.txt"]')).toBeVisible()
  await expect(pane.locator('[data-path="/Notes/draft.txt"]')).toHaveCount(0)

  // Non-drag move reports a conflict and keeps the failed selection.
  await pane.locator('[data-path="/Notes/plan.md"]').click()
  await page.getByTestId('host-move').click()
  const picker = page.getByRole('dialog')
  await expect(picker.getByRole('button', { name: 'Move here' })).toBeDisabled()
  await picker.getByRole('button', { name: 'SD Card' }).click()
  await picker.getByRole('button', { name: 'Conflicts' }).click()
  await picker.getByRole('button', { name: 'Move here' }).click()
  await expect(page.getByTestId('host-error')).toContainText('already exists')
  await expect(page.getByTestId('host-delete')).toHaveText('Delete (1)')
  await expect(pane.locator('[data-path="/Notes/plan.md"]')).toHaveAttribute('aria-selected', 'true')
  expect(host.nodes.has('/Notes/plan.md')).toBe(true)

  // Recursive permanent delete requires confirmation and sends Depth: infinity.
  await pane.getByRole('button', { name: 'SD Card', exact: true }).click()
  await expect(pane.locator('[data-path="/Archive"]')).toBeVisible()
  await pane.locator('[data-path="/Archive"]').click()
  await page.getByTestId('host-delete').click()
  const confirmDialog = page.getByTestId('host-confirm-dialog')
  await expect(confirmDialog).toBeVisible()
  await expect(confirmDialog).toContainText('Folders and all their contents will be permanently deleted')
  await confirmDialog.getByRole('button', { name: 'Delete permanently' }).click()
  await expect(pane.locator('[data-path="/Archive"]')).toHaveCount(0)
  expect(host.nodes.has('/Archive')).toBe(false)
  expect(host.nodes.has('/Archive/Inner/old.txt')).toBe(false)
  expect(
    host.requests.some(
      (request) => request.method === 'DELETE' && request.path === '/Archive' && request.headers.depth === 'infinity',
    ),
  ).toBe(true)
})

test('Host files: compact Russian phone toolbar keeps actions hidden until selected', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await setup(page, baseURL, 'ru')
  await page.setViewportSize({ width: 390, height: 845 })
  await page.goto('/#/card/files')
  await expect(page.getByTestId('host-file-manager')).toBeVisible()
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Notes"]')).toBeVisible()
  await expect(page.getByTestId('host-selection-actions')).toHaveCount(0)
  await expect(page.getByTestId('host-split-side')).toHaveCount(0)
  await expect(page.getByTestId('host-split-stacked')).toHaveCount(0)
  await expect(pane.getByTestId('host-pane-active')).toHaveCount(0)
  await expect(pane.getByTestId('host-view-grid')).toHaveAttribute('aria-label', 'Вид сеткой')
  await expect(pane.getByTestId('host-view-list')).toHaveAttribute('aria-label', 'Вид списком')
  await expect(pane.getByTestId('host-new-tab')).toHaveAttribute('aria-label', 'Новая вкладка')
  await expectSingleRowToolbar(pane)
  await expect(pane.getByTestId('host-select-all')).toHaveCount(0)
  const toolbar = page.getByTestId('host-toolbar')
  expect(await toolbar.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(96)
  expect(await toolbar.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  await expectNoHorizontalOverflow(page)

  await pane.locator('[data-path="/Notes"]').dblclick()
  await expect(pane.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await pane.locator('[data-path="/Notes/readme.txt"]').click()
  await expect(page.getByTestId('host-selection-actions')).toBeVisible()
  await expect(page.getByTestId('host-move')).toHaveAttribute('aria-label', 'Переместить…')
  expect(await toolbar.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(140)

  await page.getByTestId('host-new-tab').click()
  await expect(pane.getByRole('tab')).toHaveCount(2)
  await dragTab(page, pane.getByRole('tab', { name: 'SD-карта' }), pane, 'right')
  const panes = page.getByTestId('host-panes')
  await expect(panes).toHaveAttribute('data-pane-count', '2')
  await expect(panes).toHaveAttribute('data-split', 'stacked')
  const pane2 = page.getByTestId('host-pane-2')
  await expect(pane2).toHaveAttribute('data-active', 'true')
  await expect(pane.getByTestId('host-pane-active')).toHaveCount(0)
  await expect(pane2.getByTestId('host-pane-active')).toHaveCount(0)
  const divider = page.getByTestId('host-split-divider-split-1')
  await expect(divider).toHaveAttribute('aria-label', 'Изменить размер панелей')
  await expectUsableListbox(pane)
  await expectUsableListbox(pane2)
  await expectNoHorizontalOverflow(page)

  await pane.getByRole('tab', { name: 'Notes' }).click()
  await expect(pane).toHaveAttribute('data-active', 'true')
  await expect(page.getByTestId('host-selection-actions')).toBeVisible()
  await expect(page.getByTestId('host-move')).toHaveAttribute('aria-label', 'Переместить…')
  await expect(pane.locator('[data-path="/Notes/readme.txt"]')).toHaveAttribute('aria-selected', 'true')
})

test('Host files: workspace stays usable in light and dark themes on desktop and phone', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(90_000)
  await setup(page, baseURL, 'en')
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme })
    await page.goto('about:blank')
    await page.goto('/#/card/files')
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(page.getByTestId('host-file-manager')).toBeVisible()
    const pane1 = page.getByTestId('host-pane-1')
    await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()
    await expect(pane1.locator('[data-path="/Notes"] button')).toHaveCount(0)
    await expectSingleRowToolbar(pane1)
    const themeHeader = pane1.getByTestId('host-pane-header')
    expect(await themeHeader.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(24)
    const themeList = await pane1.locator('[role="listbox"]:visible').boundingBox()
    const themeArchive = await pane1.locator('[data-path="/Archive"]').boundingBox()
    if (themeList && themeArchive) {
      await page.mouse.move(themeList.x + 2, themeList.y + 2)
      await page.mouse.down()
      await page.mouse.move(themeArchive.x + themeArchive.width - 4, themeArchive.y + themeArchive.height - 4, {
        steps: 8,
      })
      await expect(page.getByTestId('host-marquee')).toBeVisible()
      await page.mouse.up()
      await expect(pane1.locator('[data-path="/Archive"]')).toHaveAttribute('aria-selected', 'true')
      await page.keyboard.press('Escape')
    }
    await pane1.locator('[data-path="/Notes"]').dblclick()
    await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
    await pane1.locator('[data-path="/Notes/readme.txt"]').click()
    await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toHaveClass(/bg-selected/)
    await pane1.locator('[data-testid="host-view-list"]:visible').click()
    await expect(pane1.locator('[role="listbox"]:visible')).toHaveAttribute('data-view', 'list')
    await pane1.getByTestId('host-new-tab').click()
    await dragTab(page, pane1.getByRole('tab', { name: 'SD Card' }), pane1, 'right')
    await expect(page.getByTestId('host-panes')).toHaveAttribute('data-pane-count', '2')
    await expectUsableListbox(pane1)
    await expectUsableListbox(page.getByTestId('host-pane-2'))
    await expectNoHorizontalOverflow(page)
  }
})

test('Host files: compact headers, remaining viewport height, empty placeholder and split state', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(90_000)
  const narrow = isNarrow(page)
  await setup(page, baseURL, 'en')
  if (!narrow) await page.setViewportSize({ width: 1280, height: 1200 })
  await page.goto('/#/card/files')
  const panes = page.getByTestId('host-panes')
  const pane1 = page.getByTestId('host-pane-1')
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()
  await expect(pane1.locator('[data-path="/Conflicts"] button')).toHaveCount(0)
  await pane1.getByTestId('host-view-list').click()
  await expect(pane1.locator('[role="listbox"]:visible')).toHaveAttribute('data-view', 'list')
  await expect(pane1.locator('[data-path="/Conflicts"] button')).toHaveCount(0)
  await pane1.getByTestId('host-view-grid').click()

  const height = await page.evaluate(() => {
    const element = document.querySelector<HTMLElement>('[data-testid="host-panes"]')
    if (!element) throw new Error('Missing panes')
    const rect = element.getBoundingClientRect()
    const inset = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--player')) || 0
    return { top: rect.top, bottom: rect.bottom, height: rect.height, innerHeight: window.innerHeight, inset }
  })
  expect(height.top).toBeGreaterThan(0)
  expect(height.bottom).toBeLessThanOrEqual(height.innerHeight - height.inset + 1)
  expect(Math.abs(height.bottom - (height.innerHeight - height.inset - 8))).toBeLessThanOrEqual(2)
  if (!narrow) expect(height.height).toBeGreaterThan(700)

  // Toggling the player bar changes the workspace to the remaining visible height.
  const playerState = await page.evaluate(() => document.documentElement.dataset.player ?? 'hidden')
  const nextPlayer = playerState === 'hidden' ? 'shown' : 'hidden'
  await page.evaluate((next) => {
    document.documentElement.dataset.player = next
  }, nextPlayer)
  await expect.poll(async () => Number(await panes.getAttribute('data-workspace-height'))).not.toBe(height.height)
  await page.evaluate((previous) => {
    document.documentElement.dataset.player = previous
  }, playerState)
  const originalViewport = page.viewportSize()
  if (originalViewport) {
    await page.setViewportSize({ width: originalViewport.width, height: originalViewport.height - 80 })
    await expect.poll(async () => Number(await panes.getAttribute('data-workspace-height'))).toBeLessThan(height.height)
    await page.setViewportSize(originalViewport)
  }

  const panel = pane1.getByTestId('host-pane-header')
  expect(await panel.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(24)
  await expect(panel).not.toContainText('Pane 1')
  await expect(pane1.getByTestId('host-pane-active')).toHaveCount(0)
  await expect(pane1).not.toHaveClass(/ring-accent/)
  expect(await pane1.evaluate((element) => getComputedStyle(element).boxShadow)).toBe('none')

  await pane1.locator('[data-path="/Empty"]').focus()
  await page.keyboard.press('Enter')
  const placeholder = pane1.locator('.ui-empty')
  await expect(placeholder).toHaveText('This folder is empty.')
  const empty = await pane1.evaluate((pane) => {
    const area = pane.querySelector<HTMLElement>('[data-host-file-area]')
    const message = pane.querySelector<HTMLElement>('.ui-empty')
    if (!area || !message) throw new Error('Missing empty state')
    const areaRect = area.getBoundingClientRect()
    const messageRect = message.getBoundingClientRect()
    const style = getComputedStyle(message)
    return {
      widthDelta: Math.abs(areaRect.width - messageRect.width),
      heightDelta: Math.abs(areaRect.height - messageRect.height),
      centerDelta: Math.abs(areaRect.top + areaRect.height / 2 - (messageRect.top + messageRect.height / 2)),
      align: style.alignItems,
      justify: style.justifyContent,
    }
  })
  expect(empty.widthDelta).toBeLessThanOrEqual(3)
  expect(empty.heightDelta).toBeLessThanOrEqual(3)
  expect(empty.centerDelta).toBeLessThanOrEqual(2)
  expect(empty.align).toBe('center')
  expect(empty.justify).toBe('center')

  await pane1.getByRole('button', { name: 'Up' }).click()
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()
  await pane1.locator('[data-path="/Notes"]').dblclick()
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await pane1.getByTestId('host-new-tab').click()
  await dragTab(page, pane1.getByRole('tab', { name: 'SD Card' }), pane1, 'right')
  await expect(panes).toHaveAttribute('data-pane-count', '2')
  const pane2 = page.getByTestId('host-pane-2')
  for (const pane of [pane1, pane2]) {
    await expect(pane).toBeVisible()
    const header = pane.getByTestId('host-pane-header')
    expect(await header.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(22)
    await expect(header).not.toContainText('Pane')
    await expect(header).not.toContainText('Active')
    await expect(pane.getByTestId('host-pane-active')).toHaveCount(0)
    await expect(pane).not.toHaveClass(/ring-accent/)
    expect(await pane.evaluate((element) => getComputedStyle(element).boxShadow)).toBe('none')
  }
  await pane2.click()
  await expect(pane2).toHaveAttribute('data-active', 'true')
  await expect(pane1).toHaveAttribute('data-active', 'false')
  await pane1.click()
  await expect(pane1).toHaveAttribute('data-active', 'true')
  await expect(pane2).toHaveAttribute('data-active', 'false')
})

test('Host files: mouse marquee selects grid and list items with additive selection and preserves item drag', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(120_000)
  const { host } = await setup(page, baseURL, 'en')
  host.mkdir('/Many')
  for (let index = 0; index < 24; ++index) {
    host.writeFile(`/Many/item-${String(index).padStart(2, '0')}.txt`, `item ${index}\n`)
  }
  await page.goto('/#/card/files')
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Archive"]')).toBeVisible()
  const listbox = pane.locator('[role="listbox"]:visible')
  const selectedPaths = () =>
    pane
      .locator('[role="option"][aria-selected="true"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-path') ?? '').sort())

  // Grid marquee starts in the top-left padding and selects the first two folder tiles.
  const gridBox = await listbox.boundingBox()
  const archiveBox = await pane.locator('[data-path="/Archive"]').boundingBox()
  const conflictsBox = await pane.locator('[data-path="/Conflicts"]').boundingBox()
  if (!gridBox || !archiveBox || !conflictsBox) throw new Error('Missing grid targets')
  await page.mouse.move(gridBox.x + 2, gridBox.y + 2)
  await page.mouse.down()
  await page.mouse.move(conflictsBox.x + conflictsBox.width - 4, conflictsBox.y + conflictsBox.height - 4, {
    steps: 10,
  })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  expect(await selectedPaths()).toEqual(['/Archive', '/Conflicts'])
  await page.mouse.up()
  await expect(page.getByTestId('host-marquee')).toHaveCount(0)

  // Ctrl/Cmd marquee keeps a pre-existing selection outside the new rectangle.
  await pane.locator('[data-path="/Photos"]').click()
  expect(await selectedPaths()).toEqual(['/Photos'])
  await page.keyboard.down(TOGGLE)
  await page.mouse.move(gridBox.x + 2, gridBox.y + 2)
  await page.mouse.down()
  await page.mouse.move(archiveBox.x + archiveBox.width - 4, archiveBox.y + archiveBox.height - 4, { steps: 8 })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  await page.mouse.up()
  await page.keyboard.up(TOGGLE)
  expect(await selectedPaths()).toEqual(['/Archive', '/Photos'])

  // Dragging an item starts the existing item drag, not a marquee.
  const photosBox = await pane.locator('[data-path="/Photos"]').boundingBox()
  if (!photosBox) throw new Error('Missing Photos tile')
  await page.mouse.move(photosBox.x + photosBox.width / 2, photosBox.y + photosBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(photosBox.x + photosBox.width / 2 + 16, photosBox.y + photosBox.height / 2 + 12, {
    steps: 4,
  })
  await expect(page.getByTestId('host-marquee')).toHaveCount(0)
  await page.mouse.up()

  // Reverse-direction list marquee selects the last two rows from a blank strip.
  await pane.getByTestId('host-view-list').click()
  await expect(listbox).toHaveAttribute('data-view', 'list')
  await listbox.evaluate((element) => {
    element.scrollTop = element.scrollHeight
    element.dispatchEvent(new Event('scroll'))
  })
  const listBox = await listbox.boundingBox()
  const notesBox = await pane.locator('[data-path="/Notes"]').boundingBox()
  if (!listBox || !notesBox) throw new Error('Missing list targets')
  await page.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height - 5)
  await page.mouse.down()
  await page.mouse.move(listBox.x + listBox.width / 2, notesBox.y + 10, { steps: 10 })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  await page.mouse.up()
  expect(await selectedPaths()).toEqual(['/Notes', '/Photos'])

  // A filled list keeps a narrow side gutter usable from any scroll position.
  await pane.locator('[data-path="/Many"]').dblclick()
  await expect(pane.locator('[data-path="/Many/item-00.txt"]')).toBeVisible()
  await expect(pane.locator('[data-path="/Many/item-23.txt"]')).toHaveCount(0)
  await listbox.evaluate((element) => {
    element.scrollTop = 180
    element.dispatchEvent(new Event('scroll'))
  })
  await expect.poll(() => listbox.evaluate((element) => element.scrollTop)).toBeGreaterThan(150)
  const sideRow = pane.locator('[data-path="/Many/item-05.txt"]')
  await expect(sideRow).toBeVisible()
  await sideRow.click()
  expect(await selectedPaths()).toEqual(['/Many/item-05.txt'])
  const gutter = await listbox.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return {
      right: rect.left + element.clientLeft + element.clientWidth,
      bottom: rect.top + element.clientTop + element.clientHeight,
    }
  })
  const sideRowBox = await sideRow.boundingBox()
  if (!sideRowBox) throw new Error('Missing scrolled list row')
  const gutterX = gutter.right - 6
  await page.mouse.move(gutterX, sideRowBox.y + 8)
  await page.mouse.down()
  await page.mouse.move(gutterX - 4, sideRowBox.y + 20, { steps: 4 })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  await expect.poll(() => pane.locator('[role="option"][aria-selected="true"]').count()).toBe(0)
  await page.mouse.up()
  await expect(page.getByTestId('host-marquee')).toHaveCount(0)

  await page.mouse.move(gutterX, sideRowBox.y + 10)
  await page.mouse.down()
  await page.mouse.move(sideRowBox.x + sideRowBox.width / 2, sideRowBox.y + 30, { steps: 8 })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  expect(await selectedPaths()).toEqual(['/Many/item-05.txt'])
  await page.mouse.up()

  // Leaving the list clamps the marquee overlay and cannot grow scrollHeight.
  const scrollHeightBefore = await listbox.evaluate((element) => element.scrollHeight)
  await page.mouse.move(gutterX, sideRowBox.y + 10)
  await page.mouse.down()
  await page.mouse.move(gutter.right + 300, gutter.bottom + 300, { steps: 8 })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  const clamped = await page.getByTestId('host-marquee').evaluate((element) => {
    const style = (element as HTMLElement).style
    return {
      left: Number.parseFloat(style.left),
      top: Number.parseFloat(style.top),
      width: Number.parseFloat(style.width),
      height: Number.parseFloat(style.height),
    }
  })
  const listWidth = await listbox.evaluate((element) => element.clientWidth)
  expect(clamped.left).toBeGreaterThanOrEqual(0)
  expect(clamped.top).toBeGreaterThanOrEqual(0)
  expect(clamped.left + clamped.width).toBeLessThanOrEqual(listWidth)
  expect(clamped.top + clamped.height).toBeLessThanOrEqual(24 * 52 + 24)
  expect(await listbox.evaluate((element) => element.scrollHeight)).toBe(scrollHeightBefore)
  await page.mouse.up()

  // A filled list keeps a blank bottom strip reachable for marquee selection.
  await listbox.evaluate((element) => {
    element.scrollTop = element.scrollHeight
    element.dispatchEvent(new Event('scroll'))
  })
  await expect.poll(() => listbox.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await expect(pane.locator('[data-path="/Many/item-23.txt"]')).toBeVisible()
  const scrolledBox = await listbox.boundingBox()
  const lastBox = await pane.locator('[data-path="/Many/item-23.txt"]').boundingBox()
  const secondLastBox = await pane.locator('[data-path="/Many/item-22.txt"]').boundingBox()
  if (!scrolledBox || !lastBox || !secondLastBox) throw new Error('Missing filled list targets')
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(scrolledBox.y + scrolledBox.height - 4)
  await page.mouse.move(scrolledBox.x + scrolledBox.width / 2, scrolledBox.y + scrolledBox.height - 5)
  await page.mouse.down()
  await page.mouse.move(scrolledBox.x + scrolledBox.width / 2, secondLastBox.y + secondLastBox.height / 2, { steps: 8 })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  await page.mouse.up()
  expect(await selectedPaths()).toEqual(['/Many/item-22.txt', '/Many/item-23.txt'])

  // Escape cancels an in-progress marquee and restores the prior selection.
  await pane.locator('[data-path="/Many/item-23.txt"]').click()
  expect(await selectedPaths()).toEqual(['/Many/item-23.txt'])
  const itemBox = await listbox.boundingBox()
  if (!itemBox) throw new Error('Missing list box')
  await page.mouse.move(itemBox.x + 20, itemBox.y + itemBox.height - 5)
  await page.mouse.down()
  await page.mouse.move(itemBox.x + 60, itemBox.y + 80, { steps: 6 })
  await expect(page.getByTestId('host-marquee')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('host-marquee')).toHaveCount(0)
  await page.mouse.up()
  expect(await selectedPaths()).toEqual(['/Many/item-23.txt'])
})

test('Host files: folder drag image is rounded, themed and cleaned up in grid and list', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await setup(page, baseURL, 'en')
  await page.goto('/#/card/files')
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Notes"]')).toBeVisible()
  await page.evaluate(() => {
    const proto = DataTransfer.prototype
    // eslint-disable-next-line @typescript-eslint/unbound-method -- forwarded to the browser implementation below
    const original = proto.setDragImage
    const images: {
      className: string
      text: string
      path: string
      radius: number
      overflow: string
      background: string
      color: string
      borderWidth: string
      attached: boolean
    }[] = []
    Object.assign(window, { __dragImages: images })
    proto.setDragImage = function (image: Element, x: number, y: number): void {
      if (image instanceof HTMLElement) {
        const style = getComputedStyle(image)
        images.push({
          className: image.className,
          text: image.textContent,
          path: image.querySelector('svg path')?.getAttribute('d') ?? '',
          radius: Number.parseFloat(style.borderTopLeftRadius),
          overflow: style.overflow,
          background: style.backgroundColor,
          color: style.color,
          borderWidth: style.borderTopWidth,
          attached: document.body.contains(image),
        })
      }
      original.call(this, image, x, y)
    }
  })
  const dragFolder = async () => {
    const folder = pane.locator('[data-path="/Notes"]')
    const list = pane.locator('[role="listbox"]:visible')
    const folderBox = await folder.boundingBox()
    const listBox = await list.boundingBox()
    if (!folderBox || !listBox) throw new Error('Missing folder drag endpoints')
    await page.mouse.move(folderBox.x + folderBox.width / 2, folderBox.y + folderBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(folderBox.x + folderBox.width / 2 - 14, folderBox.y + folderBox.height / 2 + 6, {
      steps: 4,
    })
    await page.mouse.move(folderBox.x + folderBox.width / 2 - 24, folderBox.y + folderBox.height / 2 + 12, {
      steps: 4,
    })
    await page.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height - 8, { steps: 8 })
    await page.waitForTimeout(40)
    await page.mouse.up()
    await expect.poll(() => page.locator('.host-drag-image').count()).toBe(0)
  }

  await dragFolder()
  await pane.getByTestId('host-view-list').click()
  await expect(pane.locator('[role="listbox"]:visible')).toHaveAttribute('data-view', 'list')
  await dragFolder()
  const images = await page.evaluate(
    () =>
      (
        window as unknown as {
          __dragImages: {
            className: string
            text: string
            path: string
            radius: number
            overflow: string
            background: string
            color: string
            borderWidth: string
            attached: boolean
          }[]
        }
      ).__dragImages,
  )
  expect(images).toHaveLength(2)
  for (const image of images) {
    expect(image.className).toContain('host-drag-image')
    expect(image.text).toContain('Notes')
    expect(image.path).toContain('M3 6')
    expect(image.radius).toBeGreaterThanOrEqual(20)
    expect(image.overflow).toBe('hidden')
    expect(image.background).not.toBe('rgba(0, 0, 0, 0)')
    expect(image.color).not.toBe('rgba(0, 0, 0, 0)')
    expect(image.borderWidth).toBe('1px')
    expect(image.attached).toBe(true)
  }
  await expect(page.getByTestId('host-error')).toHaveCount(0)
})

test('Host files: drop feedback stays stable across pane descendants and clears on leave or cancel', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(90_000)
  const { host, requests } = await setup(page, baseURL, 'en')
  await page.goto('/#/card/files')
  const pane1 = page.getByTestId('host-pane-1')
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()
  await pane1.locator('[data-path="/Notes"]').dblclick()
  await expect(pane1.locator('[data-path="/Notes/plan.md"]')).toBeVisible()
  await pane1.getByTestId('host-new-tab').click()
  await dragTab(page, pane1.getByRole('tab', { name: 'SD Card' }), pane1, 'right')
  const pane2 = page.getByTestId('host-pane-2')
  await expect(pane2.locator('[data-path="/Archive"]')).toBeVisible()
  const target = pane2.getByTestId('host-file-tab')
  const transferCount = () =>
    requests.filter((request) => request.method === 'MOVE' || request.method === 'COPY').length
  const before = transferCount()

  await target.evaluate((element) => {
    const records: (string | null)[] = []
    Object.assign(window, { __dropRecords: records })
    new MutationObserver(() => records.push(element.getAttribute('data-drop-state'))).observe(element, {
      attributes: true,
      attributeFilter: ['data-drop-state'],
    })
  })
  const source = pane1.locator('[data-path="/Notes/plan.md"]')
  const { start, end } = await visibleDragPoints(page, source, target, (box) => ({
    x: box.x + box.width / 2,
    y: box.y + 16,
  }))
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x - 14, start.y + 6, { steps: 5 })
  await page.mouse.move(start.x - 26, start.y + 12, { steps: 4 })
  await page.mouse.move(end.x, end.y, { steps: 12 })
  await page.mouse.move(end.x + 2, end.y + 2, { steps: 2 })
  const targetBox = await target.boundingBox()
  if (!targetBox) throw new Error('Missing target box')
  await expect(target).toHaveAttribute('data-drop-state', 'valid')
  const descendants = [
    pane2.locator('input[type="search"]'),
    pane2.locator('select[aria-label="Sort by"]'),
    pane2.getByTestId('host-view-list'),
    pane2.getByTestId('host-view-grid'),
    pane2.getByRole('button', { name: 'Back' }),
  ]
  for (const locator of descendants) {
    const box = await locator.boundingBox()
    if (!box) continue
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 })
    await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2, { steps: 2 })
    await expect(target).toHaveAttribute('data-drop-state', 'valid')
  }
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 16, { steps: 4 })
  await page.waitForTimeout(80)
  const records = await page.evaluate(() => (window as unknown as { __dropRecords: (string | null)[] }).__dropRecords)
  const firstValid = records.indexOf('valid')
  expect(firstValid).toBeGreaterThanOrEqual(0)
  expect(records.slice(firstValid).every((state) => state === 'valid')).toBe(true)

  // Leaving the pane clears the feedback and releasing outside issues no request.
  await page.mouse.move(targetBox.x + targetBox.width / 2, 80, { steps: 10 })
  await expect.poll(() => target.getAttribute('data-drop-state')).toBeNull()
  await page.mouse.up()
  await expect.poll(transferCount).toBe(before)
  expect(host.nodes.has('/Notes/plan.md')).toBe(true)

  // A forbidden folder target stays invalid while crossing its icon and label.
  const folder = pane2.locator('[data-path="/Archive"]')
  await folder.scrollIntoViewIfNeeded()
  const folderBox = await folder.boundingBox()
  if (!folderBox) throw new Error('Missing folder target')
  await folder.evaluate((element) => {
    const records: (string | null)[] = []
    Object.assign(window, { __folderRecords: records })
    new MutationObserver(() => records.push(element.getAttribute('data-drop-state'))).observe(element, {
      attributes: true,
      attributeFilter: ['data-drop-state'],
    })
  })
  await page.mouse.move(folderBox.x + folderBox.width / 2, folderBox.y + folderBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(folderBox.x + folderBox.width / 2 - 14, folderBox.y + folderBox.height / 2 + 6, {
    steps: 5,
  })
  await page.mouse.move(folderBox.x + folderBox.width / 2 - 26, folderBox.y + folderBox.height / 2 + 12, {
    steps: 4,
  })
  await page.mouse.move(folderBox.x + folderBox.width / 2, folderBox.y + folderBox.height / 2, { steps: 10 })
  await page.mouse.move(folderBox.x + folderBox.width / 2 + 2, folderBox.y + folderBox.height / 2 + 2, {
    steps: 3,
  })
  await expect(folder).toHaveAttribute('data-drop-state', 'invalid')
  const icon = await folder.locator('svg').first().boundingBox()
  if (icon) await page.mouse.move(icon.x + icon.width / 2, icon.y + icon.height / 2, { steps: 4 })
  const label = await folder.locator('[title="Archive"]').boundingBox()
  if (label) await page.mouse.move(label.x + label.width / 2, label.y + label.height / 2, { steps: 4 })
  await expect(folder).toHaveAttribute('data-drop-state', 'invalid')
  await page.mouse.move(folderBox.x + folderBox.width / 2, folderBox.y + folderBox.height / 2, { steps: 4 })
  await page.waitForTimeout(80)
  const folderRecords = await page.evaluate(
    () => (window as unknown as { __folderRecords: (string | null)[] }).__folderRecords,
  )
  const firstInvalid = folderRecords.indexOf('invalid')
  expect(firstInvalid).toBeGreaterThanOrEqual(0)
  expect(folderRecords.slice(firstInvalid).every((state) => state === 'invalid')).toBe(true)
  await page.mouse.up()
  await expect.poll(() => folder.getAttribute('data-drop-state')).toBeNull()
  await expect.poll(transferCount).toBe(before)
  expect(host.nodes.has('/Archive')).toBe(true)
})

test('Host files: marquee spans the full grey surface in short grid, list and empty states', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(120_000)
  const { host } = await setup(page, baseURL, 'en')
  host.mkdir('/Few')
  host.writeFile('/Few/one.txt', 'one\n')
  await page.goto('/#/card/files')
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Few"]')).toBeVisible()
  await pane.locator('[data-path="/Few"]').dblclick()
  const row = pane.locator('[data-path="/Few/one.txt"]')
  await expect(row).toBeVisible()
  const list = pane.locator('[role="listbox"]:visible')
  const marqueeRect = async () => {
    const overlay = page.getByTestId('host-marquee')
    await expect(overlay).toBeVisible()
    return overlay.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
    })
  }
  const expectRect = async (start: { x: number; y: number }, end: { x: number; y: number }) => {
    const rect = await marqueeRect()
    expect(Math.abs(rect.left - Math.min(start.x, end.x))).toBeLessThanOrEqual(1.5)
    expect(Math.abs(rect.top - Math.min(start.y, end.y))).toBeLessThanOrEqual(1.5)
    expect(Math.abs(rect.right - Math.max(start.x, end.x))).toBeLessThanOrEqual(1.5)
    expect(Math.abs(rect.bottom - Math.max(start.y, end.y))).toBeLessThanOrEqual(1.5)
  }
  const exercise = async (view: 'grid' | 'list') => {
    const box = await list.boundingBox()
    const rowBox = await row.boundingBox()
    if (!box || !rowBox) throw new Error(`Missing ${view} marquee targets`)
    const start = { x: box.x + box.width - 24, y: box.y + box.height - 24 }
    const blank = { x: start.x - 60, y: start.y - 40 }
    expect(start.y).toBeGreaterThan(rowBox.y + rowBox.height + 8)
    expect(blank.y).toBeGreaterThan(rowBox.y + rowBox.height + 8)
    const center = { x: rowBox.x + rowBox.width / 2, y: rowBox.y + rowBox.height / 2 }
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(blank.x, blank.y, { steps: 6 })
    await expectRect(start, blank)
    await expect(row).toHaveAttribute('aria-selected', 'false')
    await page.mouse.move(center.x, center.y, { steps: 8 })
    await expectRect(start, center)
    await expect(row).toHaveAttribute('aria-selected', 'true')
    await page.mouse.move(blank.x, blank.y, { steps: 8 })
    await expectRect(start, blank)
    await expect(row).toHaveAttribute('aria-selected', 'false')
    await page.mouse.up()
    await expect(page.getByTestId('host-marquee')).toHaveCount(0)
  }

  await exercise('grid')
  await pane.getByTestId('host-view-list').click()
  await expect(list).toHaveAttribute('data-view', 'list')
  await exercise('list')

  // Empty folder surface.
  await pane.getByRole('button', { name: 'Back' }).click()
  await expect(pane.locator('[data-path="/Empty"]')).toBeVisible()
  await pane.locator('[data-path="/Empty"]').dblclick()
  await expect(pane.locator('.ui-empty')).toHaveText('This folder is empty.')
  const emptyList = pane.locator('[role="listbox"]:visible')
  await expect(emptyList).toBeVisible()
  const emptyBox = await emptyList.boundingBox()
  if (!emptyBox) throw new Error('Missing empty surface')
  const emptyStart = { x: emptyBox.x + emptyBox.width - 30, y: emptyBox.y + emptyBox.height - 24 }
  const emptyEnd = { x: emptyBox.x + 30, y: emptyBox.y + 40 }
  await page.mouse.move(emptyStart.x, emptyStart.y)
  await page.mouse.down()
  await page.mouse.move(emptyEnd.x, emptyEnd.y, { steps: 8 })
  await expectRect(emptyStart, emptyEnd)
  await expect(pane.locator('.ui-empty')).toBeVisible()
  await page.mouse.up()
  await expect(page.getByTestId('host-marquee')).toHaveCount(0)

  // No-results surface keeps the same full-area marquee.
  await pane.getByRole('button', { name: 'Back' }).click()
  await expect(pane.locator('[data-path="/Few"]')).toBeVisible()
  await pane.locator('[data-path="/Few"]').dblclick()
  await expect(row).toBeVisible()
  await setPaneFilter(pane, 'missing')
  await expect(pane.locator('.ui-empty')).toHaveText('No matches in this folder.')
  const noResultsList = pane.locator('[role="listbox"]:visible')
  const noResultsBox = await noResultsList.boundingBox()
  if (!noResultsBox) throw new Error('Missing no-results surface')
  const noStart = { x: noResultsBox.x + 40, y: noResultsBox.y + noResultsBox.height - 20 }
  const noEnd = { x: noStart.x + 140, y: noStart.y - 180 }
  await page.mouse.move(noStart.x, noStart.y)
  await page.mouse.down()
  await page.mouse.move(noEnd.x, noEnd.y, { steps: 8 })
  await expectRect(noStart, noEnd)
  await page.mouse.up()
})

test('Host files: single-line pane toolbar fits full, split and narrow panes', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(120_000)
  await setup(page, baseURL, 'en')
  await page.goto('/#/card/files')
  const pane1 = page.getByTestId('host-pane-1')
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()
  await expectSingleRowToolbar(pane1)
  await expect(pane1.getByTestId('host-select-all')).toHaveCount(0)
  expect(await pane1.locator('input[type="checkbox"]').count()).toBe(0)
  const expectPaneSearchOutline = async (pane: Locator) => {
    const inline = pane.locator('input[type="search"]:visible')
    if ((await inline.count()) > 0) {
      await expectSearchFocusOutlineUnclipped(inline)
      return
    }
    const expanded = await openPaneSearch(pane)
    await expectSearchFocusOutlineUnclipped(expanded)
    await closePaneSearch(pane)
  }
  await expectPaneSearchOutline(pane1)

  await pane1.locator('[data-path="/Notes"]').dblclick()
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await pane1.getByTestId('host-new-tab').click()
  await dragTab(page, pane1.getByRole('tab', { name: 'SD Card' }), pane1, 'right')
  const pane2 = page.getByTestId('host-pane-2')
  await expect(pane2).toBeVisible()
  await expectSingleRowToolbar(pane1)
  await expectSingleRowToolbar(pane2)
  await expectPaneSearchOutline(pane2)

  await page.setViewportSize({ width: 320, height: 800 })
  await expect(pane2.locator('[data-path="/Notes"]')).toBeVisible()
  await expectSingleRowToolbar(pane1)
  await expectSingleRowToolbar(pane2)
  await expect(pane2.getByTestId('host-search-toggle')).toBeVisible()
  await expect(pane2.getByTestId('host-sort-menu')).toBeVisible()
  await expect(pane2.locator('select[aria-label="Sort by"]')).toBeHidden()
  const search = await openPaneSearch(pane2)
  await expect(pane2.locator('.host-search-close')).toBeVisible()
  await expectSingleRowToolbar(pane2)
  await expectSearchFocusOutlineUnclipped(search)
  await search.fill('Note')
  await closePaneSearch(pane2)
  await expect(pane2.locator('[data-path="/Notes"]')).toBeVisible()
  await setPaneFilter(pane2, '')
  await chooseSortKey(pane2, 'size')
  await chooseSortDirection(pane2, 'desc')
  await expectSortKey(pane2, 'size')
  await expectSortDirection(pane2, 'desc')
  await pane2.getByTestId('host-view-list').click()
  await expect(pane2.locator('[role="listbox"]:visible')).toHaveAttribute('data-view', 'list')
  await pane2.getByTestId('host-view-grid').click()
  await expect(pane2.locator('[role="listbox"]:visible')).toHaveAttribute('data-view', 'grid')
  await expectSingleRowToolbar(pane2)
  await expectNoHorizontalOverflow(page)
})

test('Host files: select-all follows implicit pane focus, filtering, KeyA and field guards', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(120_000)
  const { host } = await setup(page, baseURL, 'en')
  host.writeFile('/root.txt', 'root file\n')
  host.mkdir('/Many')
  for (let index = 0; index < 40; ++index) {
    host.writeFile(`/Many/item-${String(index).padStart(2, '0')}.txt`, `item ${index}\n`)
  }
  await page.goto('/#/card/files')
  const pane = page.getByTestId('host-pane-1')
  await expect(pane.locator('[data-path="/Notes"]')).toBeVisible()
  const list = pane.locator('[role="listbox"]:visible')
  const selectedCount = async () => {
    const count = page.getByTestId('host-selection-count')
    if ((await count.count()) === 0) return 0
    const text = await count.textContent()
    return Number(text?.match(/\d+/)?.[0] ?? '0')
  }
  const selectedPaths = () =>
    pane
      .locator('[role="option"][aria-selected="true"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-path')).sort())
  const blankClick = async (locator: Locator) => {
    const box = await locator.boundingBox()
    if (!box) throw new Error('Missing blank click target')
    await page.mouse.click(box.x + 4, box.y + 4)
  }

  // Blank grey click focuses the listbox; files and folders both select.
  const rootBox = await list.boundingBox()
  if (!rootBox) throw new Error('Missing root listbox')
  await page.mouse.click(rootBox.x + 4, rootBox.y + 4)
  await expect(list).toBeFocused()
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedPaths()).toEqual(['/Archive', '/Conflicts', '/Empty', '/Many', '/Notes', '/Photos', '/root.txt'])
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedPaths()).toEqual(['/Archive', '/Conflicts', '/Empty', '/Many', '/Notes', '/Photos', '/root.txt'])

  // Virtualized directory: all 40 files select, including an offscreen row.
  await pane.locator('[data-path="/Many"]').dblclick()
  await expect(pane.locator('[data-path="/Many/item-00.txt"]')).toBeVisible()
  await blankClick(list)
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(40)
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(40)
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight
    element.dispatchEvent(new Event('scroll'))
  })
  await expect(pane.locator('[data-path="/Many/item-39.txt"]')).toHaveAttribute('aria-selected', 'true')

  // Filtered select-all and native select-all inside the search field.
  await setPaneFilter(pane, 'item-0')
  await expect(pane.locator('[data-path="/Many/item-00.txt"]')).toBeVisible()
  const topBox = await list.boundingBox()
  if (!topBox) throw new Error('Missing filtered listbox')
  await page.mouse.click(topBox.x + 4, topBox.y + 4)
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(10)
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(10)
  const search = await openPaneSearch(pane)
  await search.focus()
  const beforeNative = await selectedCount()
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(beforeNative)
  const selectionRange = await search.evaluate((element) => {
    const input = element as HTMLInputElement
    return { start: input.selectionStart, end: input.selectionEnd, length: input.value.length }
  })
  expect(selectionRange.length).toBeGreaterThan(0)
  expect(selectionRange.start).toBe(0)
  expect(selectionRange.end).toBe(selectionRange.length)

  // Clicking blank space leaves the search field; Ctrl/Cmd+A selects files again.
  await page.mouse.click(topBox.x + 4, topBox.y + 4)
  await expect(list).toBeFocused()
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(10)

  // Russian layout uses physical KeyA.
  await page.mouse.click(topBox.x + 4, topBox.y + 4)
  expect(await selectedCount()).toBe(0)
  const russianHandled = await list.evaluate((element, mac) => {
    const event = new KeyboardEvent('keydown', {
      key: 'ф',
      code: 'KeyA',
      bubbles: true,
      cancelable: true,
      metaKey: mac,
      ctrlKey: !mac,
    })
    element.dispatchEvent(event)
    return event.defaultPrevented
  }, process.platform === 'darwin')
  expect(russianHandled).toBe(true)
  expect(await selectedCount()).toBe(10)
  await closePaneSearch(pane)

  // Previews and dialogs do not trigger file select-all.
  await page.mouse.click(topBox.x + 4, topBox.y + 4)
  expect(await selectedCount()).toBe(0)
  await pane.locator('[data-path="/Many/item-00.txt"] button').click()
  const preview = page.getByTestId('host-preview-dialog')
  await expect(preview).toBeVisible()
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(0)
  await preview.getByRole('button', { name: 'Close' }).click()
  await expect(preview).toBeHidden()
  await page.getByTestId('host-new-folder').click()
  const nameDialog = page.getByTestId('host-name-dialog')
  await expect(nameDialog).toBeVisible()
  await nameDialog.getByRole('button', { name: 'Cancel' }).focus()
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedCount()).toBe(0)
  await nameDialog.getByRole('button', { name: 'Cancel' }).click()
})

test('Host files: select-all tracks panes, tabs, keyboard focus and inactive pages', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(120_000)
  const { host } = await setup(page, baseURL, 'en')
  host.writeFile('/root.txt', 'root file\n')
  host.mkdir('/Many')
  await page.goto('/#/card/files')
  const pane1 = page.getByTestId('host-pane-1')
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()
  const selectedIn = (pane: Locator) =>
    pane
      .locator('[role="listbox"]:visible [role="option"][aria-selected="true"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-path')).sort())
  const blankClick = async (pane: Locator, x = 4, yOffset = 4) => {
    const list = pane.locator('[role="listbox"]:visible')
    const box = await list.boundingBox()
    if (!box) throw new Error('Missing pane listbox')
    await page.mouse.click(box.x + x, box.y + yOffset)
    return list
  }

  // Active tab change keeps independent selections.
  await pane1.locator('[data-path="/Notes"]').dblclick()
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await blankClick(pane1)
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedIn(pane1)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])
  await pane1.getByTestId('host-new-tab').click()
  await expect(pane1.locator('[data-path="/root.txt"]')).toBeVisible()
  await blankClick(pane1)
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedIn(pane1)).toEqual([
    '/Archive',
    '/Conflicts',
    '/Empty',
    '/Many',
    '/Notes',
    '/Photos',
    '/root.txt',
  ])
  await pane1.getByRole('tab', { name: 'Notes' }).click()
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toHaveAttribute('aria-selected', 'true')
  expect(await selectedIn(pane1)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])

  // Split tabs to form two panes; selections remain with each tab/pane.
  await dragTab(page, pane1.getByRole('tab', { name: 'SD Card' }), pane1, 'right')
  const pane2 = page.getByTestId('host-pane-2')
  await expect(pane2).toBeVisible()
  await expect(pane2.locator('[data-path="/root.txt"]')).toBeVisible()
  expect(await selectedIn(pane2)).toEqual([
    '/Archive',
    '/Conflicts',
    '/Empty',
    '/Many',
    '/Notes',
    '/Photos',
    '/root.txt',
  ])
  expect(await selectedIn(pane1)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])

  // Clearing both panes then using keyboard focus selects only that pane.
  await blankClick(pane2)
  await blankClick(pane1)
  expect(await selectedIn(pane1)).toEqual([])
  expect(await selectedIn(pane2)).toEqual([])
  await pane1.locator('[data-path="/Notes/readme.txt"]').focus()
  await expect(pane1).toHaveAttribute('data-active', 'true')
  await pane2.locator('[data-path="/root.txt"]').focus()
  await expect(pane2).toHaveAttribute('data-active', 'true')
  await pane1.locator('[data-path="/Notes/readme.txt"]').focus()
  await expect(pane1).toHaveAttribute('data-active', 'true')
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedIn(pane1)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])
  expect(await selectedIn(pane2)).toEqual([])

  // Clicking blank space in the other pane makes it the target.
  await blankClick(pane2)
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedIn(pane2)).toEqual([
    '/Archive',
    '/Conflicts',
    '/Empty',
    '/Many',
    '/Notes',
    '/Photos',
    '/root.txt',
  ])
  expect(await selectedIn(pane1)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])

  // Interacting with an input in one pane then blank space in another targets the other.
  const search1 = pane1.locator('input[type="search"]')
  if (await pane1.getByTestId('host-search-toggle').isVisible()) {
    await pane1.getByTestId('host-search-toggle').click()
    await expect(pane1.getByTestId('host-file-tab')).toHaveClass(/host-search-open/)
  }
  await search1.focus()
  await blankClick(pane2)
  await expect(pane2).toHaveAttribute('data-active', 'true')
  await page.keyboard.press('Escape')
  expect(await selectedIn(pane2)).toEqual([])
  expect(await selectedIn(pane1)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])
  await page.keyboard.press(SELECT_ALL)
  expect(await selectedIn(pane2)).toEqual([
    '/Archive',
    '/Conflicts',
    '/Empty',
    '/Many',
    '/Notes',
    '/Photos',
    '/root.txt',
  ])
  expect(await selectedIn(pane1)).toEqual(['/Notes/plan.md', '/Notes/readme.txt'])

  // Inactive routes do not capture select-all and keep prior selections.
  await page.goto('/#/')
  await expect(page.getByTestId('host-file-manager')).toHaveCount(0)
  const inactivePrevented = await page.evaluate((mac) => {
    const event = new KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      bubbles: true,
      cancelable: true,
      metaKey: mac,
      ctrlKey: !mac,
    })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }, process.platform === 'darwin')
  expect(inactivePrevented).toBe(false)
  await page.goto('/#/card/files')
  await expect(page.getByTestId('host-pane-1')).toBeVisible()
})
