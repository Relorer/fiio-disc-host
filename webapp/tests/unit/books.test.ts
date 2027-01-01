import { afterEach, describe, expect, it } from 'vitest'
import {
  authorNames,
  filterBooks,
  formatBytes,
  formatLabels,
  opdsCatalogUrl,
  seriesLabel,
  totalSize,
  type Book,
  type BookFile,
} from '../../src/domain/book'
import {
  attachBookFile,
  BooksApiError,
  detachBookFile,
  fetchBook,
  fetchBooks,
  updateBook,
} from '../../src/gateway/books'
import { attachVariant, booksState, detachVariant, loadBooks, saveBook } from '../../src/stores/books'

const epubFile: BookFile = {
  id: 'bf-1',
  name: 'Quiet Meridian.epub',
  path: '/Books/Quiet Meridian.epub',
  format: 'epub',
  mediaType: 'application/epub+zip',
  size: 2048,
  downloadUrl: '/api/books/files/bf-1/download',
}

const pdfFile: BookFile = {
  id: 'bf-2',
  name: 'Quiet Meridian.pdf',
  path: '/Books/Quiet Meridian.pdf',
  format: 'pdf',
  mediaType: 'application/pdf',
  size: 1024,
  downloadUrl: '/api/books/files/bf-2/download',
}

const fb2File: BookFile = {
  id: 'bf-3',
  name: 'Another.fb2',
  path: '/Books/Another.fb2',
  format: 'fb2',
  mediaType: 'application/fb2+xml',
  size: 512,
  downloadUrl: '/api/books/files/bf-3/download',
}

const book: Book = {
  id: 'bk-1',
  title: 'Тихий & Meridian',
  authors: ['Ada Examples', 'Boris Example'],
  series: 'Meridian',
  seriesIndex: 2,
  language: 'en',
  description: 'A <quiet> tale',
  hasCover: true,
  coverUrl: '/api/books/book/bk-1/cover',
  updatedAt: 1790000000,
  files: [epubFile, pdfFile],
}

const other: Book = {
  ...book,
  id: 'bk-2',
  title: 'Another Book',
  authors: ['Case Writer'],
  series: null,
  seriesIndex: null,
  files: [fb2File],
}

describe('book domain helpers', () => {
  it('formats sizes exactly enough for lists and OPDS', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  it('lists formats once and sums file sizes', () => {
    expect(formatLabels(book)).toEqual(['EPUB', 'PDF'])
    expect(totalSize(book)).toBe(3072)
    expect(authorNames(book)).toBe('Ada Examples, Boris Example')
    expect(seriesLabel(book)).toBe('Meridian #2')
    expect(seriesLabel(other)).toBe('')
  })

  it('filters by title, author or series, including Cyrillic tokens', () => {
    expect(filterBooks([book, other], '')).toHaveLength(2)
    expect(filterBooks([book, other], 'тихий')).toEqual([book])
    expect(filterBooks([book, other], 'boris')).toEqual([book])
    expect(filterBooks([book, other], 'meridian #2')).toEqual([book])
    expect(filterBooks([book, other], 'case another')).toEqual([other])
    expect(filterBooks([book, other], 'missing')).toEqual([])
  })

  it('builds the copyable OPDS address from the current origin and port', () => {
    expect(opdsCatalogUrl('http://192.168.1.20:8081/')).toBe('http://192.168.1.20:8081/opds/')
    expect(opdsCatalogUrl('http://127.0.0.1:18140')).toBe('http://127.0.0.1:18140/opds/')
  })
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('books gateway and store', () => {
  const realFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('calls the Host Books API with the documented routes and payloads', async () => {
    const calls: { url: string; method: string; body: string | null }[] = []
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      calls.push({
        url,
        method: init.method ?? 'GET',
        body: typeof init.body === 'string' ? init.body : null,
      })
      if (url.endsWith('/api/books'))
        return Promise.resolve(
          jsonResponse({ root: '/', folders: ['/Books'], revision: 1, truncated: false, books: [book] }),
        )
      if (url.endsWith('/api/books?refresh=1'))
        return Promise.resolve(
          jsonResponse({ root: '/', folders: ['/Books'], revision: 2, truncated: false, books: [book, other] }),
        )
      if (url.endsWith('/api/books/book/bk-1/attach'))
        return Promise.resolve(jsonResponse({ ...book, files: [...book.files, fb2File] }))
      if (url.endsWith('/api/books/book/bk-1/detach'))
        return Promise.resolve(jsonResponse({ ...book, files: [epubFile] }))
      if (url.endsWith('/api/books/book/bk-1')) return Promise.resolve(jsonResponse({ ...book, title: 'Edited' }))
      return Promise.resolve(new Response('Unknown', { status: 404 }))
    }
    const catalog = await fetchBooks()
    expect(catalog.books[0]?.id).toBe('bk-1')
    await fetchBooks(true)
    expect(calls[1]?.url).toBe('/api/books?refresh=1')
    const reread = await fetchBook('bk-1')
    expect(reread.id).toBe('bk-1')
    const updated = await updateBook('bk-1', {
      title: 'Edited',
      authors: ['Ada Examples', 'Boris Example'],
      series: 'Meridian',
      seriesIndex: 2,
      language: 'en',
      description: 'A <quiet> tale',
    })
    expect(updated.title).toBe('Edited')
    expect(calls[2]).toMatchObject({ url: '/api/books/book/bk-1', method: 'GET' })
    expect(calls[3]).toMatchObject({ url: '/api/books/book/bk-1', method: 'PUT' })
    expect(calls[3]?.body).toContain('"seriesIndex":2')
    await attachBookFile('bk-1', 'bf-3')
    expect(calls[4]).toMatchObject({ url: '/api/books/book/bk-1/attach', method: 'POST' })
    expect(calls[4]?.body).toBe('{"fileId":"bf-3"}')
    await detachBookFile('bk-1', 'bf-2')
    expect(calls[5]).toMatchObject({ url: '/api/books/book/bk-1/detach', method: 'POST' })
  })

  it('surfaces HTTP write errors as BooksApiError', async () => {
    globalThis.fetch = () => Promise.resolve(new Response('Could not save book edits to the card.', { status: 500 }))
    await expect(fetchBooks()).rejects.toBeInstanceOf(BooksApiError)
    await expect(fetchBooks()).rejects.toMatchObject({ status: 500, message: 'Could not save book edits to the card.' })
  })

  it('saves and reads a book back, then reloads after variant changes', async () => {
    let savedBook: Book = {
      ...book,
      files: [epubFile],
    }
    const detachedBook: Book = { ...other, id: 'bk-detached', files: [pdfFile] }
    let catalog = [book, other]
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      const method = init.method ?? 'GET'
      if (url === '/api/books')
        return Promise.resolve(
          jsonResponse({ root: '/', folders: ['/Books'], revision: 1, truncated: false, books: catalog }),
        )
      if (url === '/api/books/book/bk-1' && method === 'PUT') {
        const edit = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { title: string }
        savedBook = { ...savedBook, title: edit.title }
        return Promise.resolve(jsonResponse(savedBook))
      }
      if (url === '/api/books/book/bk-1' && method === 'GET') return Promise.resolve(jsonResponse(savedBook))
      if (url === '/api/books/book/bk-1/detach' && method === 'POST') {
        savedBook = { ...savedBook, files: [epubFile] }
        catalog = [savedBook, detachedBook]
        return Promise.resolve(jsonResponse(savedBook))
      }
      if (url === '/api/books/book/bk-1/attach' && method === 'POST') {
        savedBook = { ...savedBook, files: [...book.files] }
        catalog = [savedBook]
        return Promise.resolve(jsonResponse(savedBook))
      }
      return Promise.resolve(new Response('Unknown', { status: 404 }))
    }
    await loadBooks()
    expect(booksState.books).toHaveLength(2)
    const saved = await saveBook('bk-1', {
      title: 'Edited Quiet',
      authors: [...book.authors],
      series: book.series,
      seriesIndex: book.seriesIndex,
      language: book.language,
      description: book.description,
    })
    expect(saved).toBe(true)
    expect(booksState.books.find((item) => item.id === 'bk-1')?.title).toBe('Edited Quiet')
    expect(await detachVariant('bk-1', 'bf-2')).toBe(true)
    expect(booksState.books.find((item) => item.id === 'bk-1')?.files).toHaveLength(1)
    expect(await attachVariant('bk-1', 'bf-2')).toBe(true)
    expect(booksState.books.find((item) => item.id === 'bk-1')?.files).toHaveLength(2)
  })

  it('keeps a write error for the details view and leaves the book untouched', async () => {
    globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === '/api/books')
        return Promise.resolve(
          jsonResponse({ root: '/', folders: ['/Books'], revision: 1, truncated: false, books: [book] }),
        )
      if (url === '/api/books/book/bk-1' && init.method === 'PUT')
        return Promise.resolve(new Response('Disk full', { status: 500 }))
      return Promise.resolve(new Response('Unknown', { status: 404 }))
    }
    await loadBooks()
    const ok = await saveBook('bk-1', {
      title: 'Will Fail',
      authors: [],
      series: null,
      seriesIndex: null,
      language: null,
      description: null,
    })
    expect(ok).toBe(false)
    expect(booksState.writeError).toContain('Disk full')
    expect(booksState.books[0]?.title).toBe(book.title)
  })

  it('reports catalog truncation from the Host response', async () => {
    globalThis.fetch = () =>
      Promise.resolve(
        jsonResponse({
          root: '/',
          folders: ['/Books'],
          revision: 3,
          truncated: true,
          books: [book],
        }),
      )
    await loadBooks()
    expect(booksState.truncated).toBe(true)
    expect(booksState.books).toHaveLength(1)
    globalThis.fetch = () =>
      Promise.resolve(
        jsonResponse({
          root: '/',
          folders: ['/Books'],
          revision: 4,
          truncated: false,
          books: [book],
        }),
      )
    await loadBooks()
    expect(booksState.truncated).toBe(false)
  })

  it('shows an error when the catalog cannot be loaded', async () => {
    globalThis.fetch = () => Promise.resolve(new Response('No book catalog', { status: 500 }))
    await loadBooks()
    expect(booksState.error).toContain('No book catalog')
    expect(booksState.books).toEqual([])
  })
})
