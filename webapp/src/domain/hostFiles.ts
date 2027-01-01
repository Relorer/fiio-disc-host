/**
 * Host card file manager helpers: path rules, entry kinds, sorting/filtering,
 * bounded UTF-8 previews, drag payloads and upload drop capture. Plain
 * TypeScript; no Vue, transport or UI imports (see docs/host-files.md).
 */
import type { ManifestEntry } from '../cardmode/scan'
import { formatBytes } from './device'
import { folderNameProblem } from './files'

export const HOST_DRAG_MIME = 'application/x-fiio-host-paths'
export const TEXT_PREVIEW_LIMIT = 256 * 1024
export const HOST_ROW_HEIGHT = 52

export interface HostSelectionItem {
  path: string
  name: string
  isDir: boolean
}

export interface HostTabInfo {
  folder: string
  selection: HostSelectionItem[]
  legacy: boolean
  loading: boolean
  failed: boolean
  count: number
}

export interface HostFileTabApi {
  getFolder(): string
  getSelection(): HostSelectionItem[]
  getExistingNames(): string[]
  removeSelection(paths: Iterable<string>): void
  selectAll(): void
  applyMoved(moves: ReadonlyMap<string, string>, completed: ReadonlySet<string>): void
  applyDeleted(deleted: ReadonlySet<string>): void
  refresh(): void
}

export type HostSortKey = 'name' | 'size' | 'modified'
export type HostSortDirection = 'asc' | 'desc'
export type HostEntryKind = 'folder' | 'image' | 'audio' | 'video' | 'text' | 'other'
export type HostNameProblem = 'empty' | 'reserved' | 'invalid' | null
export type HostDestinationProblem = 'inside' | 'same' | null

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|bmp|avif|svg)$/i
const AUDIO_EXT = /\.(mp3|flac|m4a|aac|ogg|oga|opus|wav|ape|wma|dsf|dff|aiff?)$/i
const VIDEO_EXT = /\.(mp4|m4v|mkv|webm|avi|mov)$/i
const TEXT_EXT = /\.(txt|md|markdown|json|csv|lrc|m3u8?|cue|xml|ya?ml|ini|conf|cfg|log|srt|vtt|nfo|toml)$/i

/** Canonical absolute card path: leading slash, no doubled slashes, no trailing slash except root. */
export function normalizeHostPath(path: string): string {
  let clean = (path || '/').replace(/\\/g, '/')
  clean = clean.replace(/\/+/g, '/')
  if (!clean.startsWith('/')) clean = `/${clean}`
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean || '/'
}

export function parentHostPath(path: string): string {
  const clean = normalizeHostPath(path)
  if (clean === '/') return '/'
  const slash = clean.lastIndexOf('/')
  return slash <= 0 ? '/' : clean.slice(0, slash)
}

export function joinHostPath(parent: string, name: string): string {
  const base = normalizeHostPath(parent)
  return base === '/' ? `/${name}` : `${base}/${name}`
}

export function hostBaseName(path: string): string {
  const clean = normalizeHostPath(path)
  if (clean === '/') return '/'
  return clean.slice(clean.lastIndexOf('/') + 1)
}

export function isSameOrDescendant(parent: string, path: string): boolean {
  const base = normalizeHostPath(parent)
  const target = normalizeHostPath(path)
  return target === base || target.startsWith(base === '/' ? '/' : `${base}/`)
}

export function hostBreadcrumbs(folder: string): { name: string | null; path: string }[] {
  const clean = normalizeHostPath(folder)
  const parts = clean.split('/').filter(Boolean)
  const crumbs: { name: string | null; path: string }[] = [{ name: null, path: '/' }]
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    crumbs.push({ name: part, path: acc })
  }
  return crumbs
}

export function hostEntryKind(name: string, isDir: boolean): HostEntryKind {
  if (isDir) return 'folder'
  if (IMAGE_EXT.test(name)) return 'image'
  if (AUDIO_EXT.test(name)) return 'audio'
  if (VIDEO_EXT.test(name)) return 'video'
  if (TEXT_EXT.test(name)) return 'text'
  return 'other'
}

export function isTextEntryName(name: string): boolean {
  return TEXT_EXT.test(name)
}

/** Same FAT/gateway rules as folders; files use the same card name constraints. */
export function hostNameProblem(name: string, parent: string): HostNameProblem {
  return folderNameProblem(name, parent)
}

export function filterHostEntries(entries: readonly ManifestEntry[], query: string): ManifestEntry[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return [...entries]
  return entries.filter((entry) => entry.name.toLocaleLowerCase().includes(needle))
}

export function sortHostEntries(
  entries: readonly ManifestEntry[],
  key: HostSortKey,
  direction: HostSortDirection,
  locale: string,
): ManifestEntry[] {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
  const sign = direction === 'desc' ? -1 : 1
  const byName = (a: ManifestEntry, b: ManifestEntry) =>
    collator.compare(a.name, b.name) || a.path.localeCompare(b.path)
  const byKey = (a: ManifestEntry, b: ManifestEntry) => {
    if (key === 'size') return (a.size || 0) - (b.size || 0) || byName(a, b)
    if (key === 'modified') return (a.mtime || 0) - (b.mtime || 0) || byName(a, b)
    return byName(a, b)
  }
  return [...entries].sort((a, b) => {
    const dirA = a.is_dir ? 0 : 1
    const dirB = b.is_dir ? 0 : 1
    if (dirA !== dirB) return dirA - dirB
    return sign * byKey(a, b)
  })
}

/**
 * Why a destination folder cannot receive the selected paths, or null.
 * Moving a folder into itself or below itself is refused by the server too;
 * moving/copying into the source folder itself is pointless or collides.
 */
export function destinationProblem(
  sources: readonly string[],
  destination: string,
  sourceFolder?: string,
): HostDestinationProblem {
  const dest = normalizeHostPath(destination)
  if (sourceFolder !== undefined && dest === normalizeHostPath(sourceFolder)) return 'same'
  for (const source of sources) {
    const clean = normalizeHostPath(source)
    if (clean === '/') return 'inside'
    if (dest === clean || dest.startsWith(`${clean}/`)) return 'inside'
  }
  if (sources.length && sources.every((source) => parentHostPath(source) === dest)) return 'same'
  return null
}

export type HostTextProblem = 'too-large' | 'not-text'
export type HostTextDecode = { ok: true; text: string } | { ok: false; problem: HostTextProblem }

/** Bounded UTF-8 text decode: rejects oversized, NUL/control and invalid UTF-8 data. */
export function decodeHostText(bytes: Uint8Array, limit = TEXT_PREVIEW_LIMIT): HostTextDecode {
  if (bytes.byteLength > limit) return { ok: false, problem: 'too-large' }
  if (bytes.includes(0)) return { ok: false, problem: 'not-text' }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { ok: false, problem: 'not-text' }
  }
  // eslint-disable-next-line no-control-regex -- binary control bytes are refused in text previews
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return { ok: false, problem: 'not-text' }
  return { ok: true, text }
}

export function formatHostSize(bytes: number, locale: string): string {
  return formatBytes(Math.max(0, bytes || 0), locale)
}

export function formatHostDate(seconds: number, locale: string): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(
      new Date(seconds * 1000),
    )
  } catch {
    return ''
  }
}

/* ------------------------------------------------------------- drag and drop */

export function encodeHostDrag(paths: readonly string[]): string {
  return JSON.stringify({ paths: [...new Set(paths)] })
}

export function decodeHostDrag(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || !('paths' in parsed)) return []
    const paths: unknown = parsed.paths
    if (!Array.isArray(paths)) return []
    return paths.filter((path): path is string => typeof path === 'string' && path.startsWith('/'))
  } catch {
    return []
  }
}

export function dragTypes(transfer: DataTransfer | null | undefined): readonly string[] {
  if (!transfer) return []
  return Array.from(transfer.types)
}

export function hasHostDrag(types: readonly string[]): boolean {
  return types.includes(HOST_DRAG_MIME)
}

export function hasExternalFiles(types: readonly string[]): boolean {
  return types.includes('Files')
}

/** Ctrl, ⌘ or Alt while dropping requests a copy; plain drop moves. */
export function wantsCopy(event: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): boolean {
  return Boolean(event.ctrlKey || event.metaKey || event.altKey)
}

/** Drop validation shared by pane, folder and tab drop targets. */
export function invalidHostDrop(paths: readonly string[], destination: string): boolean {
  if (!paths.length) return true
  if (destinationProblem(paths, destination) !== null) return true
  return paths.every((path) => parentHostPath(path) === normalizeHostPath(destination))
}

let activeHostDragPaths: readonly string[] = []

/**
 * Remember the paths dragged inside this window: native dragover events only
 * expose dataTransfer types, not the encoded path payload. Drag and drop
 * handlers clear this on drop, dragend and cancellation.
 */
export function rememberHostDragPaths(paths: readonly string[]): void {
  const seen = new Set<string>()
  const next: string[] = []
  for (const path of paths) {
    if (typeof path !== 'string' || !path.startsWith('/')) continue
    const clean = normalizeHostPath(path)
    if (seen.has(clean)) continue
    seen.add(clean)
    next.push(clean)
  }
  activeHostDragPaths = next
}

export function sharedHostDragPaths(): readonly string[] {
  return activeHostDragPaths
}

export function clearHostDragPaths(): void {
  activeHostDragPaths = []
}

/** True when a dragleave still points at a descendant or inside the same box. */
export function dragStillInside(event: DragEvent): boolean {
  if (typeof Node === 'undefined' || !(event.currentTarget instanceof Node)) return false
  const current = event.currentTarget
  if (event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return true
  if (current instanceof Element && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
    const rect = current.getBoundingClientRect()
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom
    ) {
      return true
    }
  }
  return false
}

export type HostDropState = 'valid' | 'invalid'

export interface HostDropFeedback {
  state: HostDropState
  effect: 'copy' | 'move' | 'none'
  external: boolean
}

/** Shared visual and dropEffect decision for folder, pane and tab targets. */
export function hostDropFeedback(
  types: readonly string[],
  destination: string,
  copy: boolean,
): HostDropFeedback | null {
  const external = hasExternalFiles(types)
  if (external) return { state: 'valid', effect: 'copy', external: true }
  if (!hasHostDrag(types)) return null
  if (invalidHostDrop(activeHostDragPaths, destination)) {
    return { state: 'invalid', effect: 'none', external: false }
  }
  return { state: 'valid', effect: copy ? 'copy' : 'move', external: false }
}

export interface DroppedHostFile {
  relPath: string
  file: File
  handle?: FileSystemFileHandle
}

/**
 * Captures a drop synchronously (the DataTransfer store is readable only during
 * the event) and returns a resolver that walks dropped folder trees.
 */
export function captureDropTransfer(transfer: DataTransfer): () => Promise<DroppedHostFile[]> {
  const fallbackFiles = Array.from(transfer.files)
  const items = Array.from(transfer.items).filter((item) => item.kind === 'file')
  const read = <T>(readValue: () => T, fallback: T): T => {
    try {
      return readValue() ?? fallback
    } catch {
      return fallback
    }
  }
  const sources = items.map((item) => {
    const withHandle = item as DataTransferItem & {
      getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>
    }
    const handle = read<Promise<FileSystemHandle | null> | null>(
      () => withHandle.getAsFileSystemHandle?.() ?? null,
      null,
    )
    const entry = read<FileSystemEntry | null>(
      () => ('webkitGetAsEntry' in item ? item.webkitGetAsEntry() : null),
      null,
    )
    const file = read<File | null>(() => item.getAsFile(), null)
    return { handle, entry, file }
  })

  async function walkEntry(entry: FileSystemEntry, prefix = ''): Promise<DroppedHostFile[]> {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
      return [{ relPath: prefix ? `${prefix}/${file.name}` : file.name, file }]
    }
    if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
      const out: DroppedHostFile[] = []
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
        if (!batch.length) break
        for (const child of batch) out.push(...(await walkEntry(child, dirPrefix)))
      }
      return out
    }
    return []
  }

  async function walkDirectoryHandle(dir: FileSystemDirectoryHandle, prefix = ''): Promise<DroppedHostFile[]> {
    const out: DroppedHostFile[] = []
    const iterable = (dir as unknown as { values?: () => AsyncIterable<FileSystemHandle> }).values
    if (!iterable) return out
    for await (const child of iterable.call(dir)) {
      const rel = prefix ? `${prefix}/${child.name}` : child.name
      if (child.kind === 'file') {
        const file = await (child as FileSystemFileHandle).getFile()
        out.push({ relPath: rel, file, handle: child as FileSystemFileHandle })
      } else {
        out.push(...(await walkDirectoryHandle(child as FileSystemDirectoryHandle, rel)))
      }
    }
    return out
  }

  return async () => {
    const out: DroppedHostFile[] = []
    for (const source of sources) {
      const handle = source.handle ? await source.handle.catch(() => null) : null
      if (handle?.kind === 'file' && source.file) {
        out.push({ relPath: source.file.name, file: source.file, handle: handle as FileSystemFileHandle })
      } else if (source.entry) {
        out.push(...(await walkEntry(source.entry)))
      } else if (handle?.kind === 'directory') {
        out.push(...(await walkDirectoryHandle(handle as FileSystemDirectoryHandle, handle.name)))
      } else if (source.file) {
        out.push({ relPath: source.file.name, file: source.file })
      }
    }
    if (!sources.length) {
      for (const file of fallbackFiles) out.push({ relPath: file.name, file })
    }
    return out
  }
}
