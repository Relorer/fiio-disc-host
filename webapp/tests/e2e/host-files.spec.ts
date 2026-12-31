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

async function dragBetween(
  page: Page,
  source: Locator,
  target: Locator,
  options: { copy?: boolean } = {},
): Promise<void> {
  await source.scrollIntoViewIfNeeded()
  await target.scrollIntoViewIfNeeded()
  const sourceBox = await source.boundingBox()
  const targetBox = await target.boundingBox()
  if (!sourceBox || !targetBox) throw new Error('Drag target is not visible')
  if (options.copy) await page.keyboard.down('Alt')
  try {
    await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(sourceBox.x + sourceBox.width / 2 - 24, sourceBox.y + sourceBox.height / 2 + 8, { steps: 6 })
    await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 12 })
    await page.mouse.up()
  } finally {
    if (options.copy) await page.keyboard.up('Alt')
  }
}

async function setup(
  page: Page,
  baseURL: string | undefined,
  language = 'en',
): Promise<{ host: MockHost; origin: string }> {
  if (!baseURL) throw new Error('baseURL missing')
  const origin = new URL(baseURL).origin
  const host = new MockHost()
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
  return { host, origin }
}

test('Folder double-click is stable and multiple files download as one archive', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await setup(page, baseURL, 'ru')
  await page.goto('/#/card/files')
  await page.getByTestId('host-two-panes').click()
  const pane = page.getByTestId('host-pane-2')
  await pane.locator('[data-path="/Notes"]').dblclick()
  await pane.locator('[data-path="/Notes/readme.txt"]').click()
  await pane.locator('[data-path="/Notes/plan.md"] input').check()
  const download = page.waitForEvent('download')
  await page.getByTestId('host-download').click()
  const archive = await download
  expect(archive.suggestedFilename()).toBe('Card.tar')
  const contents = readFileSync(await archive.path(), 'utf8')
  expect(contents).toContain('Card/plan.md')
  expect(contents).toContain('Card/readme.txt')
  expect(contents).toContain('Hello from the card')
})

test('Host files: panes, retained tabs, filter/sort, drag move and modifier copy', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(60_000)
  const { host } = await setup(page, baseURL)
  await page.goto('/#/card/files')
  await expect(page.getByTestId('host-file-manager')).toBeVisible()
  const pane1 = page.getByTestId('host-pane-1')
  const pane2 = page.getByTestId('host-pane-2')
  await expect(pane1.locator('[data-path="/Notes"]')).toBeVisible()

  await pane1.locator('[data-path="/Notes"] button[aria-label="Open folder Notes"]').click()
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await expect(pane1.locator('[data-path="/Notes/plan.md"]')).toBeVisible()

  await page.getByTestId('host-two-panes').click()
  await expect(pane2).toBeVisible()
  await pane2.click()
  await expect(pane2).toHaveAttribute('data-active', 'true')
  await expect(pane1).toHaveAttribute('data-active', 'false')
  for (const direction of ['stacked', 'side'] as const) {
    await page.getByTestId(direction === 'stacked' ? 'host-split-stacked' : 'host-split-side').click()
    await expect(page.getByTestId('host-panes')).toHaveAttribute('data-split', direction)
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(1)
  }

  await pane2.locator('[data-path="/Empty"] button[aria-label="Open folder Empty"]').click()
  await expect(pane2.getByText('This folder is empty.')).toBeVisible()

  await pane1.click()
  await pane1.getByTestId('host-new-tab').click()
  await expect(pane1.getByText('readme.txt')).toBeHidden()
  await pane1.getByRole('tab', { name: 'Notes' }).click()
  await expect(pane1.getByText('readme.txt')).toBeVisible()

  const filter = pane1.locator('input[type="search"]:visible')
  await filter.fill('readme')
  await expect(pane1.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()
  await expect(pane1.locator('[data-path="/Notes/plan.md"]')).toHaveCount(0)
  await filter.fill('')
  await pane1.locator('select[aria-label="Sort by"]:visible').selectOption('modified')
  await expect(pane1.locator('select[aria-label="Sort by"]:visible')).toHaveValue('modified')
  await pane1.locator('select[aria-label="Sort by"]:visible').selectOption('name')

  // The lower half of an empty pane must also accept a drop.
  const target = pane2.getByTestId('host-file-tab')
  expect(
    await target.evaluate(
      (el) =>
        el.parentElement && el.getBoundingClientRect().bottom >= el.parentElement.getBoundingClientRect().bottom - 14,
    ),
  ).toBe(true)
  await dragBetween(page, pane1.locator('[data-path="/Notes/plan.md"]'), pane2)
  await expect(pane2.getByText('plan.md')).toBeVisible()
  await expect(pane1.locator('[data-path="/Notes/plan.md"]')).toHaveCount(0)
  expect(host.nodes.has('/Empty/plan.md')).toBe(true)
  expect(host.nodes.has('/Notes/plan.md')).toBe(false)
  expect(host.requests.some((request) => request.method === 'MOVE' && request.path === '/Notes/plan.md')).toBe(true)

  await dragBetween(page, pane1.locator('[data-path="/Notes/readme.txt"]'), pane2, { copy: true })
  await expect(pane2.getByText('readme.txt')).toBeVisible()
  expect(host.nodes.has('/Empty/readme.txt')).toBe(true)
  expect(host.nodes.has('/Notes/readme.txt')).toBe(true)
  expect(host.requests.some((request) => request.method === 'COPY' && request.path === '/Notes/readme.txt')).toBe(true)

  // Drop onto another tab in the same pane moves into that tab's folder.
  await dragBetween(page, pane1.locator('[data-path="/Notes/readme.txt"]'), pane1.getByRole('tab', { name: 'SD Card' }))
  await expect.poll(() => host.nodes.has('/readme.txt')).toBe(true)
  expect(host.nodes.has('/Notes/readme.txt')).toBe(false)
  await pane1.getByRole('tab', { name: 'SD Card' }).click()
  await expect(pane1.locator('[data-path="/readme.txt"]')).toBeVisible()

  // Drop onto a folder row moves into that folder.
  await pane2.getByRole('button', { name: 'SD Card', exact: true }).click()
  await expect(pane2.locator('[data-path="/Archive"]')).toBeVisible()
  await pane1.locator('input[type="search"]:visible').fill('readme')
  await dragBetween(page, pane1.locator('[data-path="/readme.txt"]'), pane2.locator('[data-path="/Archive"]'))
  await expect.poll(() => host.nodes.has('/Archive/readme.txt')).toBe(true)
  await expect(pane1.locator('[data-path="/readme.txt"]')).toHaveCount(0)
})

test('Host files: preview conditional save and guard, create/rename, conflict, recursive delete, dropped upload', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  test.setTimeout(90_000)
  const { host } = await setup(page, baseURL)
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

  await pane.locator('[data-path="/Notes"] button[aria-label="Open folder Notes"]').click()
  await expect(pane.locator('[data-path="/Notes/readme.txt"]')).toBeVisible()

  await pane.locator('[data-path="/Notes/readme.txt"] button[aria-label="Open readme.txt"]').click()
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
  await expect(pane.getByTestId('host-pane-active')).toHaveCount(0)
  const toolbar = page.getByTestId('host-toolbar')
  expect(await toolbar.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(96)
  expect(await toolbar.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(1)

  await pane.locator('[data-path="/Notes"]').click()
  await expect(page.getByTestId('host-selection-actions')).toBeVisible()
  await expect(page.getByTestId('host-move')).toHaveAttribute('aria-label', 'Переместить…')
  expect(await toolbar.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(140)

  await page.getByTestId('host-two-panes').click()
  await expect(page.getByTestId('host-split-side')).toBeVisible()
  await expect(page.getByTestId('host-pane-1').getByTestId('host-pane-active')).toBeVisible()
})
