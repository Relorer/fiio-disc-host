import { readFileSync } from 'node:fs'
import { expect, type Page, type Route } from '@playwright/test'
import { test } from './fixtures'

type BookFile = {
  id: string
  name: string
  path: string
  format: string
  mediaType: string
  size: number
  downloadUrl: string
}

type Book = {
  id: string
  title: string
  authors: string[]
  series: string | null
  seriesIndex: number | null
  language: string | null
  description: string | null
  hasCover: boolean
  coverUrl?: string
  updatedAt: number
  files: BookFile[]
}

const cover = readFileSync(new URL('./fixtures/cover.png', import.meta.url))

function bookFile(id: string, name: string, format: string, mediaType: string, size: number): BookFile {
  return {
    id,
    name,
    path: `/Books/${name}`,
    format,
    mediaType,
    size,
    downloadUrl: `/api/books/files/${id}/download`,
  }
}

function initialState(): { books: Book[]; failWrite: boolean; truncated: boolean } {
  return {
    failWrite: false,
    truncated: false,
    books: [
      {
        id: 'bk-1',
        title: 'The Quiet & Meridian',
        authors: ['Ada Examples', 'Boris Example'],
        series: 'Meridian',
        seriesIndex: 2,
        language: 'en',
        description: 'A quiet tale & more.',
        hasCover: true,
        coverUrl: '/api/books/book/bk-1/cover',
        updatedAt: 1790000000,
        files: [
          bookFile('bf-1', 'Quiet Meridian.epub', 'epub', 'application/epub+zip', 2048),
          bookFile('bf-2', 'Quiet Meridian.pdf', 'pdf', 'application/pdf', 1024),
        ],
      },
      {
        id: 'bk-2',
        title: 'Тихий берег',
        authors: ['Иван Петров'],
        series: 'Берег',
        seriesIndex: 3,
        language: 'ru',
        description: 'Описание книги.',
        hasCover: false,
        updatedAt: 1790000001,
        files: [bookFile('bf-3', 'Тихий берег.fb2', 'fb2', 'application/fb2+xml', 512)],
      },
    ],
  }
}

async function installCatalogMock(page: Page): Promise<{ state: ReturnType<typeof initialState> }> {
  const state = initialState()
  await page.route('**/api/books**', async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const method = request.method()
    const catalog = () => ({
      root: '/',
      folders: ['/Books'],
      revision: 1,
      truncated: state.truncated,
      books: state.books,
    })
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (path === '/api/books' && method === 'GET') return json(catalog())
    if (path === '/api/books/book/bk-1/cover' && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: cover })
    }
    if (path === '/api/books/book/bk-1' && method === 'GET') {
      const book = state.books.find((item) => item.id === 'bk-1')
      return book ? json(book) : json({ error: 'missing' }, 404)
    }
    if (path === '/api/books/book/bk-1' && method === 'PUT') {
      if (state.failWrite) return route.fulfill({ status: 500, contentType: 'text/plain', body: 'Disk full' })
      const edit = request.postDataJSON() as Partial<Book>
      const book = state.books.find((item) => item.id === 'bk-1')
      if (!book) return json({ error: 'missing' }, 404)
      book.title = edit.title ?? book.title
      book.authors = edit.authors ?? book.authors
      book.series = edit.series ?? null
      book.seriesIndex = edit.seriesIndex ?? null
      book.language = edit.language ?? null
      book.description = edit.description ?? null
      return json(book)
    }
    const action = /^\/api\/books\/book\/([^/]+)\/(attach|detach)$/.exec(path)
    if (action && method === 'POST') {
      const bookId = action[1]
      const kind = action[2]
      const body = request.postDataJSON() as { fileId?: string }
      const fileId = body.fileId ?? ''
      const target = state.books.find((item) => item.id === bookId)
      if (!target) return json({ error: 'missing book' }, 404)
      let file: BookFile | undefined
      let source: Book | undefined
      for (const candidate of state.books) {
        file = candidate.files.find((item) => item.id === fileId)
        if (file) {
          source = candidate
          break
        }
      }
      if (!file || !source) return json({ error: 'missing file' }, 404)
      if (kind === 'detach') {
        if (source.files.length <= 1) return json({ error: 'only file' }, 409)
        source.files = source.files.filter((item) => item.id !== fileId)
        const detached: Book = {
          ...target,
          id: `bk-detached-${fileId}`,
          title: 'Quiet Meridian',
          authors: [],
          series: null,
          seriesIndex: null,
          hasCover: false,
          updatedAt: 1790000002,
          files: [file],
        }
        delete detached.coverUrl
        state.books.push(detached)
        return json(source)
      }
      if (source.id !== target.id) {
        source.files = source.files.filter((item) => item.id !== fileId)
        if (!source.files.length) state.books = state.books.filter((item) => item.id !== source.id)
        target.files = [...target.files, file]
      }
      return json(target)
    }
    return json({ error: 'unknown route' }, 404)
  })
  return { state }
}

test.beforeEach(async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
})

test('Media → Books lists searchable books with formats, sizes and OPDS address', async ({ page }) => {
  await installCatalogMock(page)
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'])
    .catch(() => undefined)
  await page.goto('/#/books')
  await expect(page.getByRole('heading', { name: 'Books', exact: true })).toBeVisible()
  await expect(page.getByTestId('book-card')).toHaveCount(2)
  const first = page.getByTestId('book-card').filter({ hasText: 'The Quiet & Meridian' })
  await expect(first).toContainText('Ada Examples, Boris Example')
  await expect(first).toContainText('Meridian #2')
  await expect(first).toContainText('EPUB')
  await expect(first).toContainText('PDF')
  await expect(first).toContainText('3.0 KB')
  await expect(page.getByTestId('book-card').filter({ hasText: 'Тихий берег' })).toContainText('Иван Петров')

  const origin = await page.evaluate(() => window.location.origin)
  await expect(page.getByTestId('opds-url')).toHaveText(`${origin}/opds/`)
  await page.getByTestId('opds-copy').click()
  await expect(page.getByTestId('opds-copy')).toContainText('Copied')
  const clipboard = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '')
  if (clipboard) expect(clipboard).toBe(`${origin}/opds/`)

  await page.getByLabel('Search by title, author or series').fill('иван')
  await expect(page.getByTestId('book-card')).toHaveCount(1)
  await expect(page.getByTestId('book-card')).toContainText('Тихий берег')
  await page.getByLabel('Search by title, author or series').fill('meridian')
  await expect(page.getByTestId('book-card')).toHaveCount(1)
  await page.getByLabel('Search by title, author or series').fill('')
  await expect(page.getByTestId('book-card')).toHaveCount(2)
})

test('book details edit metadata, read it back, show exact sizes and manage variants', async ({ page }) => {
  await installCatalogMock(page)
  await page.goto('/#/books')
  await page.getByTestId('book-card').filter({ hasText: 'The Quiet & Meridian' }).click()
  await expect(page).toHaveURL(/#\/books\/bk-1$/)
  await expect(page.getByTestId('book-detail')).toContainText('The Quiet & Meridian')
  await expect(page.getByTestId('book-file')).toHaveCount(2)
  await expect(page.getByTestId('book-file').filter({ hasText: 'Quiet Meridian.epub' })).toContainText('2048 bytes')
  await expect(page.getByTestId('book-file').filter({ hasText: 'Quiet Meridian.pdf' })).toContainText('1024 bytes')
  await expect(page.getByRole('link', { name: 'Download Quiet Meridian.epub' })).toHaveAttribute(
    'href',
    '/api/books/files/bf-1/download',
  )

  await page.getByLabel('Title', { exact: true }).fill('Edited Quiet')
  await page.getByLabel('Authors').fill('New One, New Two')
  await page.getByLabel('Series', { exact: true }).fill('Edited Series')
  await page.getByLabel('Position in series').fill('4.5')
  await page.getByLabel('Language').fill('ru')
  await page.getByLabel('Description').fill('Edited description')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible()
  await expect(page.getByTestId('book-detail')).toContainText('Edited Quiet')
  await expect(page.getByTestId('book-detail')).toContainText('New One, New Two')

  await page.goto('/#/books')
  await expect(page.getByTestId('book-card').filter({ hasText: 'Edited Quiet' })).toContainText('Edited Series #4.5')
  await page.getByTestId('book-card').filter({ hasText: 'Edited Quiet' }).click()

  // Attach a differently named variant from another book.
  await page.getByLabel('Choose a file from another book').selectOption('bf-3')
  await page.getByRole('button', { name: 'Attach variant' }).click()
  await expect(page.getByTestId('book-file')).toHaveCount(3)
  await expect(page.getByTestId('book-detail')).toContainText('Тихий берег.fb2')

  // Detach the PDF variant; the file stays in the catalog as its own book.
  await page.getByRole('button', { name: 'Detach Quiet Meridian.pdf' }).click()
  await expect(page.getByTestId('book-file')).toHaveCount(2)
  await expect(page.getByTestId('book-file').filter({ hasText: 'Quiet Meridian.pdf' })).toHaveCount(0)
  await page.goto('/#/books')
  await expect(page.getByTestId('book-card').filter({ hasText: 'Quiet Meridian' })).toHaveCount(1)
})

test('warns when the catalog scan reached the 1000-file limit', async ({ page }) => {
  const { state } = await installCatalogMock(page)
  state.truncated = true
  await page.goto('/#/books')
  await expect(page.getByTestId('books-truncated')).toBeVisible()
  await expect(page.getByTestId('books-truncated')).toContainText('Only the first 1000 book files are indexed')
  await expect(page.getByTestId('book-card')).toHaveCount(2)
})

test('book write errors are visible and can be retried', async ({ page }) => {
  const { state } = await installCatalogMock(page)
  state.failWrite = true
  await page.goto('/#/books/bk-1')
  await page.getByLabel('Title', { exact: true }).fill('Failed Edit')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('alert')).toContainText('Disk full')
  await expect(page.getByRole('heading', { name: 'The Quiet & Meridian' })).toBeVisible()
  state.failWrite = false
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Failed Edit' })).toBeVisible()
})

test('book catalog loading failure and empty collection states', async ({ page }) => {
  let mode: 'error' | 'empty' = 'error'
  await page.route('**/api/books**', async (route) => {
    if (mode === 'error') {
      await route.fulfill({ status: 500, contentType: 'text/plain', body: 'Catalog unavailable' })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ root: '/', folders: ['/Books'], revision: 1, truncated: false, books: [] }),
    })
  })
  await page.goto('/#/books')
  await expect(page.getByRole('heading', { name: 'Could not load the book catalog.' })).toBeVisible()
  await expect(page.getByText('Catalog unavailable')).toBeVisible()
  mode = 'empty'
  await page.getByRole('button', { name: 'Retry' }).first().click()
  await expect(page.getByRole('heading', { name: 'No books found' })).toBeVisible()
  await expect(page.getByText(/Copy EPUB, FB2 or PDF files to \/Books/)).toBeVisible()
})
