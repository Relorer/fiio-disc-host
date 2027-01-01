/** Host Books API client (see docs/gateway-contract.md §11). */
import type { Book, BookEdit, BooksCatalog } from '../domain/book'
import { gatewayFetch } from './address'

export class BooksApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let text: string
    try {
      text = (await response.text()).trim()
    } catch {
      text = ''
    }
    throw new BooksApiError(response.status, text || response.statusText || `HTTP ${String(response.status)}`)
  }
  return (await response.json()) as T
}

export function fetchBooks(refresh = false): Promise<BooksCatalog> {
  return gatewayFetch(refresh ? '/api/books?refresh=1' : '/api/books', { cache: 'no-store' }).then(
    readJson<BooksCatalog>,
  )
}

export function fetchBook(id: string): Promise<Book> {
  return gatewayFetch(`/api/books/book/${encodeURIComponent(id)}`, { cache: 'no-store' }).then(readJson<Book>)
}

export function updateBook(id: string, edit: BookEdit): Promise<Book> {
  return gatewayFetch(`/api/books/book/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(edit),
  }).then(readJson<Book>)
}

export function attachBookFile(bookId: string, fileId: string): Promise<Book> {
  return gatewayFetch(`/api/books/book/${encodeURIComponent(bookId)}/attach`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId }),
  }).then(readJson<Book>)
}

export function detachBookFile(bookId: string, fileId: string): Promise<Book> {
  return gatewayFetch(`/api/books/book/${encodeURIComponent(bookId)}/detach`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId }),
  }).then(readJson<Book>)
}
