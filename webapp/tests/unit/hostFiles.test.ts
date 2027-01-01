import { expect, it } from 'vitest'
import type { ManifestEntry } from '../../src/cardmode/scan'
import {
  captureDropTransfer,
  clearHostDragPaths,
  decodeHostDrag,
  decodeHostText,
  destinationProblem,
  encodeHostDrag,
  filterHostEntries,
  hostBaseName,
  hostBreadcrumbs,
  hostDropFeedback,
  hostEntryKind,
  hostNameProblem,
  HOST_DRAG_MIME,
  invalidHostDrop,
  joinHostPath,
  normalizeHostPath,
  parentHostPath,
  rememberHostDragPaths,
  sharedHostDragPaths,
  sortHostEntries,
  wantsCopy,
} from '../../src/domain/hostFiles'

const entry = (name: string, isDir = false, size = 0, mtime = 0): ManifestEntry => ({
  name,
  path: `/${name}`,
  is_dir: isDir ? 1 : 0,
  size,
  mtime,
})

it('normalizes and joins absolute card paths', () => {
  expect(normalizeHostPath('//Music//Album/')).toBe('/Music/Album')
  expect(normalizeHostPath('')).toBe('/')
  expect(normalizeHostPath('/')).toBe('/')
  expect(parentHostPath('/Music/Album')).toBe('/Music')
  expect(parentHostPath('/Music')).toBe('/')
  expect(parentHostPath('/')).toBe('/')
  expect(joinHostPath('/', 'Song.flac')).toBe('/Song.flac')
  expect(joinHostPath('/Music', 'Song.flac')).toBe('/Music/Song.flac')
  expect(hostBaseName('/Music/Song.flac')).toBe('Song.flac')
  expect(hostBreadcrumbs('/Music/Album')).toEqual([
    { name: null, path: '/' },
    { name: 'Music', path: '/Music' },
    { name: 'Album', path: '/Music/Album' },
  ])
})

it('classifies preview entries and filters/sorts folders first with local collation', () => {
  expect(hostEntryKind('Album', true)).toBe('folder')
  expect(hostEntryKind('Cover.PNG', false)).toBe('image')
  expect(hostEntryKind('Song.flac', false)).toBe('audio')
  expect(hostEntryKind('Clip.mkv', false)).toBe('video')
  expect(hostEntryKind('notes.txt', false)).toBe('text')
  expect(hostEntryKind('archive.bin', false)).toBe('other')

  const entries = [
    entry('b.txt', false, 10, 5),
    entry('Folder', true, 0, 1),
    entry('a.txt', false, 20, 2),
    entry('A2.txt', false, 5, 9),
  ]
  expect(filterHostEntries(entries, 'TXT').map((e) => e.name)).toEqual(['b.txt', 'a.txt', 'A2.txt'])
  expect(filterHostEntries(entries, '  ').map((e) => e.name)).toEqual(entries.map((e) => e.name))

  expect(sortHostEntries(entries, 'name', 'asc', 'en').map((e) => e.name)).toEqual([
    'Folder',
    'a.txt',
    'A2.txt',
    'b.txt',
  ])
  expect(sortHostEntries(entries, 'size', 'desc', 'en').map((e) => e.name)).toEqual([
    'Folder',
    'a.txt',
    'b.txt',
    'A2.txt',
  ])
  expect(sortHostEntries(entries, 'modified', 'asc', 'en').map((e) => e.name)).toEqual([
    'Folder',
    'a.txt',
    'b.txt',
    'A2.txt',
  ])
})

it('refuses descendants, self and the source folder as destinations', () => {
  expect(destinationProblem(['/Album'], '/Album')).toBe('inside')
  expect(destinationProblem(['/Album'], '/Album/sub')).toBe('inside')
  expect(destinationProblem(['/Album'], '/', '/')).toBe('same')
  expect(destinationProblem(['/a.txt'], '/Out', '/')).toBeNull()
  expect(destinationProblem(['/Out/a.txt'], '/Out', '/')).toBe('same')
  expect(invalidHostDrop(['/a.txt'], '/')).toBe(true)
  expect(invalidHostDrop(['/a.txt'], '/Out')).toBe(false)
  expect(invalidHostDrop(['/Album'], '/Album/sub')).toBe(true)
})

it('shares dragged paths and derives valid, invalid and external drop feedback', () => {
  try {
    rememberHostDragPaths(['/Album/', '/Album', 'relative', '/Out'])
    expect(sharedHostDragPaths()).toEqual(['/Album', '/Out'])
    expect(hostDropFeedback(['text/plain'], '/Target', false)).toBeNull()
    expect(hostDropFeedback(['Files'], '/Album', false)).toEqual({ state: 'valid', effect: 'copy', external: true })
    expect(hostDropFeedback([HOST_DRAG_MIME], '/Album', false)).toEqual({
      state: 'invalid',
      effect: 'none',
      external: false,
    })
    expect(hostDropFeedback([HOST_DRAG_MIME], '/Album/Sub', false)).toEqual({
      state: 'invalid',
      effect: 'none',
      external: false,
    })
    expect(hostDropFeedback([HOST_DRAG_MIME], '/', false)).toEqual({
      state: 'invalid',
      effect: 'none',
      external: false,
    })
    expect(hostDropFeedback([HOST_DRAG_MIME], '/Target', false)).toEqual({
      state: 'valid',
      effect: 'move',
      external: false,
    })
    expect(hostDropFeedback([HOST_DRAG_MIME], '/Target', true)).toEqual({
      state: 'valid',
      effect: 'copy',
      external: false,
    })
    rememberHostDragPaths([])
    expect(sharedHostDragPaths()).toEqual([])
    expect(hostDropFeedback([HOST_DRAG_MIME], '/Target', false)).toEqual({
      state: 'invalid',
      effect: 'none',
      external: false,
    })
  } finally {
    clearHostDragPaths()
  }
})

it('rejects names the card cannot hold', () => {
  expect(hostNameProblem('New folder', '/')).toBeNull()
  expect(hostNameProblem('', '/')).toBe('empty')
  expect(hostNameProblem('bad/name', '/')).toBe('invalid')
  expect(hostNameProblem('trailing.', '/')).toBe('invalid')
  expect(hostNameProblem('.hidden', '/')).toBe('reserved')
  expect(hostNameProblem('Apps', '/')).toBe('reserved')
})

it('decodes bounded UTF-8 text and rejects binary, invalid or oversized data', () => {
  const encoder = new TextEncoder()
  expect(decodeHostText(encoder.encode('hello\nмир'))).toEqual({ ok: true, text: 'hello\nмир' })
  expect(decodeHostText(new Uint8Array([0xff, 0xfe]))).toEqual({ ok: false, problem: 'not-text' })
  expect(decodeHostText(new Uint8Array([0x61, 0x00, 0x62]))).toEqual({ ok: false, problem: 'not-text' })
  expect(decodeHostText(encoder.encode('abc'), 2)).toEqual({ ok: false, problem: 'too-large' })
})

it('round-trips drag payloads and keeps only absolute paths', () => {
  const encoded = encodeHostDrag(['/A', '/A', '/B'])
  expect(decodeHostDrag(encoded)).toEqual(['/A', '/B'])
  expect(decodeHostDrag('not json')).toEqual([])
  expect(decodeHostDrag(JSON.stringify({ paths: ['/ok', 'relative', 3] }))).toEqual(['/ok'])
  expect(wantsCopy({ ctrlKey: true })).toBe(true)
  expect(wantsCopy({ metaKey: true })).toBe(true)
  expect(wantsCopy({ altKey: true })).toBe(true)
  expect(wantsCopy({})).toBe(false)
})

it('captures dropped files synchronously before walking them', async () => {
  const file = new File(['note'], 'note.txt', { type: 'text/plain' })
  const transfer = {
    files: [file],
    items: [],
  } as unknown as DataTransfer
  const resolve = captureDropTransfer(transfer)
  await expect(resolve()).resolves.toEqual([{ relPath: 'note.txt', file }])
})
