import { expect, test, type Locator, type Page, type Route } from '@playwright/test'
import { readFileSync } from 'node:fs'

/**
 * Host Card → Files flows against a stateful synthetic Host file tree. No real
 * card is touched; every path and file below is fictional.
 */

const IMAGE = readFileSync(new URL('./fixtures/cover.png', import.meta.url))

type Node = { kind: 'dir' } | { kind: 'file'; content: Buffer; etag: string; mtime: number }

interface RecordedRequest {
  method: string
  path: string
  search: string
  headers: Record<string, string>
}

function parentOf(path: string): string {
  if (path === '/') return '/'
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

function baseName(path: string): string {
  return path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1)
}

function decodeUrlPath(url: URL): string {
  const raw = url.pathname.replace(/^\/files\/?/, '')
  const parts = raw
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part)
      } catch {
        return part
      }
    })
  return parts.length ? `/${parts.join('/')}` : '/'
}

function hash(value: string): string {
  let h = 2166136261
  for (let i = 0; i < value.length; ++i) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

class MockHost {
  readonly nodes = new Map<string, Node>()
  readonly requests: RecordedRequest[] = []
  version = 0

  constructor() {
    this.mkdir('/Notes')
    this.mkdir('/Archive')
    this.mkdir('/Archive/Inner')
    this.mkdir('/Conflicts')
    this.mkdir('/Empty')
    this.mkdir('/Photos')
    this.writeFile('/Notes/readme.txt', 'Hello from the card\n', '"readme-v1"')
    this.writeFile('/Notes/plan.md', '# Plan\n')
    this.writeFile('/Archive/Inner/old.txt', 'old\n')
    this.writeFile('/Conflicts/plan.md', 'conflict\n')
    this.writeFile('/Photos/picture.png', IMAGE)
  }

  mkdir(path: string): void {
    if (path === '/') {
      this.nodes.set('/', { kind: 'dir' })
      return
    }
    const parent = parentOf(path)
    if (!this.nodes.has(parent)) this.mkdir(parent)
    this.nodes.set(path, { kind: 'dir' })
  }

  writeFile(path: string, content: string | Buffer, etag?: string): void {
    const parent = parentOf(path)
    if (!this.nodes.has(parent)) this.mkdir(parent)
    const buffer = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8')
    this.version++
    this.nodes.set(path, {
      kind: 'file',
      content: buffer,
      etag: etag ?? `"f${this.version}"`,
      mtime: 1_700_000_000 + this.version,
    })
  }

  removeTree(path: string): void {
    for (const key of [...this.nodes.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.nodes.delete(key)
    }
  }

  treeKeys(path: string): [string, Node][] {
    return [...this.nodes.entries()].filter(([key]) => key === path || key.startsWith(`${path}/`))
  }

  children(dir: string): { name: string; path: string; is_dir: number; size: number; mtime: number }[] {
    const entries: { name: string; path: string; is_dir: number; size: number; mtime: number }[] = []
    for (const [path, node] of this.nodes) {
      if (path === dir || path === '/' || parentOf(path) !== dir) continue
      entries.push({
        name: baseName(path),
        path,
        is_dir: node.kind === 'dir' ? 1 : 0,
        size: node.kind === 'file' ? node.content.length : 0,
        mtime: node.kind === 'file' ? node.mtime : 1_700_000_000,
      })
    }
    return entries
  }

  manifestEntries() {
    const entries: { name: string; path: string; is_dir: number; size: number; mtime: number }[] = []
    for (const [path, node] of this.nodes) {
      if (path === '/') continue
      entries.push({
        name: baseName(path),
        path,
        is_dir: node.kind === 'dir' ? 1 : 0,
        size: node.kind === 'file' ? node.content.length : 0,
        mtime: node.kind === 'file' ? node.mtime : 1_700_000_000,
      })
    }
    return entries
  }

  etagFor(dir: string): string {
    return `"d${hash(JSON.stringify(this.children(dir)))}"`
  }

  contentType(path: string): string {
    if (/\.png$/i.test(path)) return 'image/png'
    if (/\.txt$/i.test(path)) return 'text/plain; charset=utf-8'
    if (/\.md$/i.test(path)) return 'text/markdown; charset=utf-8'
    return 'application/octet-stream'
  }

  async handle(route: Route): Promise<void> {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    const path = decodeUrlPath(url)
    const headers = request.headers()
    this.requests.push({ method, path, search: url.search, headers })

    if (method === 'GET' && url.searchParams.get('list') === '1') {
      const node = this.nodes.get(path)
      if (!node || node.kind !== 'dir') return route.fulfill({ status: 404, body: 'Missing folder' })
      const etag = this.etagFor(path)
      if (headers['if-none-match'] === etag) return route.fulfill({ status: 304, headers: { ETag: etag } })
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: etag },
        body: JSON.stringify({ entries: this.children(path) }),
      })
    }

    if (method === 'GET') {
      const node = this.nodes.get(path)
      if (!node || node.kind !== 'file') return route.fulfill({ status: 404, body: 'Missing file' })
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': this.contentType(path), ETag: node.etag, 'Cache-Control': 'no-store' },
        body: node.content,
      })
    }

    if (method === 'MKCOL') {
      if (this.nodes.has(path)) return route.fulfill({ status: 409, body: 'Exists' })
      if (!this.nodes.has(parentOf(path))) return route.fulfill({ status: 409, body: 'Missing parent' })
      this.mkdir(path)
      this.version++
      return route.fulfill({ status: 201 })
    }

    if (method === 'PUT') {
      const body = request.postDataBuffer() ?? Buffer.alloc(0)
      const existing = this.nodes.get(path)
      const ifNoneMatch = headers['if-none-match']
      const ifMatch = headers['if-match']
      if (ifNoneMatch === '*' && existing) return route.fulfill({ status: 412, body: 'Exists' })
      if (ifMatch) {
        if (!existing || existing.kind !== 'file' || existing.etag !== ifMatch) {
          return route.fulfill({ status: 412, body: 'Version conflict' })
        }
        this.writeFile(path, body)
        const node = this.nodes.get(path)
        return route.fulfill({ status: 204, headers: { ETag: node?.kind === 'file' ? node.etag : '"f0"' } })
      }
      if (existing?.kind === 'dir') return route.fulfill({ status: 409, body: 'Directory' })
      if (!this.nodes.has(parentOf(path))) return route.fulfill({ status: 409, body: 'Missing parent' })
      this.writeFile(path, body)
      return route.fulfill({ status: ifNoneMatch === '*' ? 201 : 204 })
    }

    if (method === 'MOVE' || method === 'COPY') {
      const destinationHeader = headers.destination
      if (!destinationHeader) return route.fulfill({ status: 400, body: 'Missing Destination' })
      const destination = decodeUrlPath(new URL(destinationHeader, url))
      const sourceNode = this.nodes.get(path)
      if (!sourceNode || path === '/') return route.fulfill({ status: 404, body: 'Missing source' })
      if (destination === path || destination.startsWith(`${path}/`)) {
        return route.fulfill({ status: 403, body: 'Destination inside source' })
      }
      if (this.nodes.has(destination)) return route.fulfill({ status: 412, body: 'Destination exists' })
      if (!this.nodes.has(parentOf(destination)))
        return route.fulfill({ status: 409, body: 'Missing destination parent' })
      const tree = this.treeKeys(path)
      if (method === 'COPY') {
        for (const [key, node] of tree) {
          const target = destination + key.slice(path.length)
          if (node.kind === 'dir') {
            this.mkdir(target)
          } else {
            this.writeFile(target, node.content)
          }
        }
      } else {
        for (const [key] of tree) {
          this.nodes.delete(key)
        }
        for (const [key, node] of tree) {
          const target = destination + key.slice(path.length)
          if (node.kind === 'dir') {
            this.mkdir(target)
          } else {
            this.nodes.set(target, { ...node, content: Buffer.from(node.content) })
          }
        }
        this.version++
      }
      return route.fulfill({ status: 201 })
    }

    if (method === 'DELETE') {
      if (path === '/') return route.fulfill({ status: 403, body: 'Root' })
      const node = this.nodes.get(path)
      if (!node) return route.fulfill({ status: 404, body: 'Missing' })
      if (node.kind === 'dir' && this.children(path).length > 0 && headers.depth !== 'infinity') {
        return route.fulfill({ status: 409, body: 'Folder is not empty' })
      }
      this.removeTree(path)
      this.version++
      return route.fulfill({ status: 204 })
    }

    return route.fulfill({ status: 405, body: 'Method not allowed' })
  }
}

const TOGGLE = process.platform === 'darwin' ? 'Meta' : 'Control'
const SELECT_ALL = process.platform === 'darwin' ? 'Meta+a' : 'Control+a'

type DropZone = 'top' | 'bottom' | 'left' | 'right' | 'center'
type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>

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
  const host = new MockHost()
  const requests = host.requests
  await page.emulateMedia({ colorScheme: theme })
  await page.addInitScript((lang) => localStorage.setItem('disc-player.language', lang), language)
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route(/\/files(\/|\?|$)/, (route) => host.handle(route))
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

  await pane.locator('[data-path="/Notes"] button').click()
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
  const selectAll = pane.getByTestId('host-select-all')
  await expect(selectAll).toHaveAttribute('aria-pressed', 'true')
  await selectAll.click()
  expect(await selectedPaths()).toEqual([])
  await expect(selectAll).toHaveAttribute('aria-pressed', 'false')

  const filter = pane.locator('input[type="search"]')
  await filter.fill('readme')
  await expect(readme).toBeVisible()
  await expect(plan).toHaveCount(0)
  await pane.locator('select[aria-label="Sort by"]').selectOption('modified')
  await expect(pane.locator('select[aria-label="Sort by"]')).toHaveValue('modified')
  await pane.getByRole('button', { name: 'Sort by: Ascending' }).click()
  await expect(pane.getByRole('button', { name: 'Sort by: Descending' })).toBeVisible()
  await filter.fill('')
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
  await pane1.locator('[data-path="/Notes"] button').click()
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await pane1.locator('input[type="search"]').fill('readme')
  await pane1.locator('[data-path="/Notes/readme.txt"]').click()
  await pane1.locator('select[aria-label="Sort by"]').selectOption('size')
  await pane1.getByRole('button', { name: 'Sort by: Ascending' }).click()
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
  await expect(pane1.locator('input[type="search"]:visible')).toHaveValue('readme')
  await expect(pane1.locator('select[aria-label="Sort by"]:visible')).toHaveValue('size')
  await expect(pane1.getByRole('button', { name: 'Sort by: Descending' })).toBeVisible()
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
  await expect(pane1.locator('input[type="search"]:visible')).toHaveValue('readme')
  await expect(pane1.locator('select[aria-label="Sort by"]:visible')).toHaveValue('size')
  await expect(pane1.getByRole('button', { name: 'Sort by: Descending' })).toBeVisible()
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
  await expect(pane1.locator('input[type="search"]:visible')).toHaveValue('readme')
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toHaveAttribute('aria-selected', 'true')
  await expectUsableListbox(pane1)

  // History survives all layout changes: clear the filter and go back to the root.
  await pane1.locator('input[type="search"]:visible').fill('')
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
  await pane1.locator('[data-path="/Notes"] button').click()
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
  await pane.locator('[data-path="/Notes"] button').click()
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

  await pane.locator('[data-path="/Notes"] button').click()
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
  const toolbar = page.getByTestId('host-toolbar')
  expect(await toolbar.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(96)
  expect(await toolbar.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  await expectNoHorizontalOverflow(page)

  await pane.locator('[data-path="/Notes"] button').click()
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
  await expect(pane2.getByTestId('host-pane-active')).toBeVisible()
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
    await pane1.locator('[data-path="/Notes"] button').click()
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
