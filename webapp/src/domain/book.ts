/** Shared Host book catalog types and pure helpers (Books and OPDS). */

export interface BookFile {
  id: string
  name: string
  path: string
  format: string
  mediaType: string
  size: number
  downloadUrl: string
}

export interface Book {
  id: string
  title: string
  authors: readonly string[]
  series: string | null
  seriesIndex: number | null
  language: string | null
  description: string | null
  hasCover: boolean
  coverUrl?: string
  updatedAt: number
  files: readonly BookFile[]
}

export interface BooksCatalog {
  root: string
  folders: string[]
  revision: number
  truncated: boolean
  books: Book[]
}

export interface BookEdit {
  title: string
  authors: string[]
  series: string | null
  seriesIndex: number | null
  language: string | null
  description: string | null
}

export function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  if (value < 1024) return `${String(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatLabels(book: Book): string[] {
  const seen = new Set<string>()
  const labels: string[] = []
  for (const file of book.files) {
    const label = file.format.toUpperCase()
    if (seen.has(label)) continue
    seen.add(label)
    labels.push(label)
  }
  return labels
}

export function totalSize(book: Book): number {
  return book.files.reduce((sum, file) => sum + (Number.isFinite(file.size) && file.size > 0 ? file.size : 0), 0)
}

export function authorNames(book: Book): string {
  return book.authors.filter((author) => author.trim().length > 0).join(', ')
}

export function seriesLabel(book: Book): string {
  if (!book.series) return ''
  if (book.seriesIndex === null || !Number.isFinite(book.seriesIndex)) return book.series
  return `${book.series} #${String(book.seriesIndex)}`
}

export function filterBooks(books: readonly Book[], query: string): Book[] {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return [...books]
  return books.filter((book) => {
    const haystack = [book.title, ...book.authors, book.series ?? '', seriesLabel(book)].join('\n').toLocaleLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

export function opdsCatalogUrl(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/opds/`
}
