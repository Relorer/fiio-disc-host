/** Shared Host Books catalog state: list, edit and variant actions. */
import { reactive, readonly } from 'vue'
import type { Book, BookEdit } from '../domain/book'
import { attachBookFile, BooksApiError, detachBookFile, fetchBook, fetchBooks, updateBook } from '../gateway/books'

const state = reactive({
  books: [] as Book[],
  folders: [] as string[],
  revision: 0,
  truncated: false,
  loaded: false,
  loading: false,
  error: '',
  saving: false,
  writeError: '',
})

export const booksState = readonly(state)

function describeError(error: unknown): string {
  if (error instanceof BooksApiError)
    return error.status ? `HTTP ${String(error.status)}: ${error.message}` : error.message
  if (error instanceof Error) return error.message
  return String(error)
}

function replaceBook(book: Book): void {
  const index = state.books.findIndex((item) => item.id === book.id)
  if (index >= 0) state.books.splice(index, 1, book)
  else state.books.push(book)
}

export async function loadBooks(force = false): Promise<void> {
  state.loading = true
  state.error = ''
  try {
    const catalog = await fetchBooks(force)
    state.books = catalog.books
    state.folders = catalog.folders
    state.revision = catalog.revision
    state.truncated = catalog.truncated
    state.loaded = true
  } catch (error) {
    state.error = describeError(error)
    state.loaded = false
    state.truncated = false
    state.books = []
  } finally {
    state.loading = false
  }
}

export async function refreshBooks(): Promise<void> {
  await loadBooks(true)
}

export function clearWriteError(): void {
  state.writeError = ''
}

export async function saveBook(id: string, edit: BookEdit): Promise<boolean> {
  state.saving = true
  state.writeError = ''
  try {
    await updateBook(id, edit)
    const reread = await fetchBook(id)
    replaceBook(reread)
    return true
  } catch (error) {
    state.writeError = describeError(error)
    return false
  } finally {
    state.saving = false
  }
}

export async function attachVariant(bookId: string, fileId: string): Promise<boolean> {
  state.saving = true
  state.writeError = ''
  try {
    await attachBookFile(bookId, fileId)
    const catalog = await fetchBooks(false)
    state.books = catalog.books
    state.revision = catalog.revision
    state.truncated = catalog.truncated
    return true
  } catch (error) {
    state.writeError = describeError(error)
    return false
  } finally {
    state.saving = false
  }
}

export async function detachVariant(bookId: string, fileId: string): Promise<boolean> {
  state.saving = true
  state.writeError = ''
  try {
    await detachBookFile(bookId, fileId)
    const catalog = await fetchBooks(false)
    state.books = catalog.books
    state.revision = catalog.revision
    state.truncated = catalog.truncated
    return true
  } catch (error) {
    state.writeError = describeError(error)
    return false
  } finally {
    state.saving = false
  }
}
