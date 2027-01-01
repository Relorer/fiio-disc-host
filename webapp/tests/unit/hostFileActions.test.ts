import { afterEach, expect, it, vi } from 'vitest'
import {
  createFileAt,
  createFolderAt,
  deleteHostEntries,
  readHostText,
  renameHostEntry,
  saveHostText,
  transferHostEntries,
} from '../../src/stores/hostFileActions'
import { refreshCardAfterChange } from '../../src/stores/hostState'
import { readTextHttp } from '../../src/gateway/hostFileActions'

vi.mock('../../src/stores/hostState', () => ({ refreshCardAfterChange: vi.fn(() => Promise.resolve()) }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function response(status = 204, headers: Record<string, string> = {}, body?: BodyInit | null): Response {
  return new Response(body ?? null, { status, headers })
}

it('moves a batch, maps old to new paths and keeps conflicts out of the refresh', async () => {
  const fetchMock = vi.fn((url: string) => {
    if (url === '/files/A/a.txt') return Promise.resolve(response(201))
    if (url === '/files/A/b.txt') return Promise.resolve(response(412))
    throw new Error('unexpected ' + url)
  })
  vi.stubGlobal('fetch', fetchMock)
  const result = await transferHostEntries(['/A/a.txt', '/A/b.txt'], '/B', 'move')
  expect(fetchMock).toHaveBeenCalledWith('/files/A/a.txt', {
    method: 'MOVE',
    headers: { Destination: '/files/B/a.txt', Overwrite: 'F' },
    cache: 'no-store',
  })
  expect(fetchMock).toHaveBeenCalledWith('/files/A/b.txt', {
    method: 'MOVE',
    headers: { Destination: '/files/B/b.txt', Overwrite: 'F' },
    cache: 'no-store',
  })
  expect(result.completed).toEqual(['/A/a.txt'])
  expect(result.destinations).toEqual(['/B/a.txt'])
  expect(result.moved).toEqual(new Map([['/A/a.txt', '/B/a.txt']]))
  expect(result.failed).toEqual([{ path: '/A/b.txt', name: 'b.txt', failure: 'conflict', status: 412 }])
  expect(refreshCardAfterChange).toHaveBeenCalledTimes(1)
  expect(refreshCardAfterChange).toHaveBeenCalledWith(
    new Set(['/A/a.txt', '/B/a.txt']),
    new Map([['/A/a.txt', '/B/a.txt']]),
  )
})

it('copies with Destination and Overwrite F and reports only destination changes', async () => {
  const fetchMock = vi.fn(() => Promise.resolve(response(201)))
  vi.stubGlobal('fetch', fetchMock)
  const result = await transferHostEntries(['/A/Album'], '/B', 'copy')
  expect(fetchMock).toHaveBeenCalledWith('/files/A/Album', {
    method: 'COPY',
    headers: { Destination: '/files/B/Album', Overwrite: 'F' },
    cache: 'no-store',
  })
  expect(result.completed).toEqual(['/A/Album'])
  expect(result.destinations).toEqual(['/B/Album'])
  expect(result.moved.size).toBe(0)
  expect(result.failed).toEqual([])
  expect(refreshCardAfterChange).toHaveBeenCalledTimes(1)
  expect(refreshCardAfterChange).toHaveBeenCalledWith(new Set(['/B/Album']), new Map())
})

it('refreshes affected parents once after an uncertain response and never replays', async () => {
  const fetchMock = vi.fn(() => Promise.reject(new Error('network down')))
  vi.stubGlobal('fetch', fetchMock)
  const result = await transferHostEntries(['/A/file.txt'], '/B', 'move')
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(result.failed).toEqual([{ path: '/A/file.txt', name: 'file.txt', failure: 'network', status: null }])
  expect(result.completed).toEqual([])
  expect(result.moved.size).toBe(0)
  expect(refreshCardAfterChange).toHaveBeenCalledTimes(1)
  expect(refreshCardAfterChange).toHaveBeenCalledWith(new Set(['/A/file.txt', '/B/file.txt']), new Map())
})

it('rejects invalid and same-folder transfers before sending requests', async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const result = await transferHostEntries(['/Album'], '/Album/sub', 'move')
  expect(fetchMock).not.toHaveBeenCalled()
  expect(result.failed[0]?.failure).toBe('invalid')
  expect(refreshCardAfterChange).not.toHaveBeenCalled()

  const same = await transferHostEntries(['/A/file.txt'], '/A', 'copy')
  expect(fetchMock).not.toHaveBeenCalled()
  expect(same.failed[0]?.failure).toBe('conflict')
})

it('renames with MOVE including a new leaf name and records the moved path', async () => {
  const fetchMock = vi.fn(() => Promise.resolve(response(201)))
  vi.stubGlobal('fetch', fetchMock)
  const result = await renameHostEntry('/A/old.txt', 'new.txt')
  expect(fetchMock).toHaveBeenCalledWith('/files/A/old.txt', {
    method: 'MOVE',
    headers: { Destination: '/files/A/new.txt', Overwrite: 'F' },
    cache: 'no-store',
  })
  expect(result.moved).toEqual(new Map([['/A/old.txt', '/A/new.txt']]))
  expect(result.completed).toEqual(['/A/old.txt'])
  expect(refreshCardAfterChange).toHaveBeenCalledWith(
    new Set(['/A/old.txt', '/A/new.txt']),
    new Map([['/A/old.txt', '/A/new.txt']]),
  )

  const invalidFetch = vi.fn()
  vi.stubGlobal('fetch', invalidFetch)
  const invalid = await renameHostEntry('/A/old.txt', 'bad/name')
  expect(invalidFetch).not.toHaveBeenCalled()
  expect(invalid.failed[0]?.failure).toBe('invalid')
})

it('deletes files without Depth and directories with Depth infinity, retaining failures', async () => {
  const refresh = vi.mocked(refreshCardAfterChange)
  refresh.mockClear()
  const fetchMock = vi.fn((url: string) => {
    if (url === '/files/note.txt') return Promise.resolve(response(204))
    return Promise.resolve(response(500))
  })
  vi.stubGlobal('fetch', fetchMock)
  const result = await deleteHostEntries([
    { path: '/note.txt', isDirectory: false },
    { path: '/Folder', isDirectory: true },
  ])
  expect(fetchMock).toHaveBeenCalledWith('/files/note.txt', { method: 'DELETE', headers: {}, cache: 'no-store' })
  expect(fetchMock).toHaveBeenCalledWith('/files/Folder', {
    method: 'DELETE',
    headers: { Depth: 'infinity' },
    cache: 'no-store',
  })
  expect(result.completed).toEqual(['/note.txt'])
  expect(result.failed).toEqual([{ path: '/Folder', name: 'Folder', failure: 'failed', status: 500 }])
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(refresh).toHaveBeenCalledWith(new Set(['/note.txt', '/Folder']), new Map(), {
    removed: new Set(['/note.txt']),
  })
})

it('creates folders with MKCOL and files conditionally with If-None-Match', async () => {
  const fetchMock = vi.fn(() => Promise.resolve(response(201)))
  vi.stubGlobal('fetch', fetchMock)
  const folder = await createFolderAt('/Music', 'New')
  expect(fetchMock).toHaveBeenCalledWith('/files/Music/New', { method: 'MKCOL', cache: 'no-store' })
  expect(folder).toMatchObject({ ok: true, path: '/Music/New' })
  expect(refreshCardAfterChange).toHaveBeenCalledWith(new Set(['/Music/New']), new Map())

  fetchMock.mockClear()
  vi.mocked(refreshCardAfterChange).mockClear()
  const file = await createFileAt('/Music', 'notes.txt')
  expect(fetchMock).toHaveBeenCalledWith('/files/Music/notes.txt', {
    method: 'PUT',
    headers: { 'If-None-Match': '*', 'Content-Type': 'text/plain; charset=utf-8' },
    body: '',
    cache: 'no-store',
  })
  expect(file).toMatchObject({ ok: true, path: '/Music/notes.txt' })
  expect(refreshCardAfterChange).toHaveBeenCalledTimes(1)

  const conflictFetch = vi.fn(() => Promise.resolve(response(405)))
  vi.stubGlobal('fetch', conflictFetch)
  const conflict = await createFolderAt('/Music', 'New')
  expect(conflict.failure).toBe('conflict')
})

it('reads bounded UTF-8 text with Accept: text/plain and returns the ETag', async () => {
  const fetchMock = vi.fn(() =>
    Promise.resolve(response(200, { ETag: '"v1"', 'Content-Type': 'text/plain' }, 'hello\n')),
  )
  vi.stubGlobal('fetch', fetchMock)
  const result = await readHostText('/Music/notes.txt')
  expect(fetchMock).toHaveBeenCalledWith('/files/Music/notes.txt', {
    cache: 'no-store',
    headers: { Accept: 'text/plain' },
  })
  expect(result).toEqual({ ok: true, text: 'hello\n', etag: '"v1"', status: 200 })
})

it('rejects files larger than the text bound by header or streaming body, and binary data', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(response(200, { 'Content-Length': String(300 * 1024) }, 'small'))),
  )
  expect(await readTextHttp('/big.txt')).toMatchObject({ ok: false, reason: 'too-large' })

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0x61, 0x62]))
      controller.enqueue(new Uint8Array([0x63, 0x64]))
      controller.close()
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(stream, { status: 200 }))),
  )
  expect(await readTextHttp('/long.txt', 3)).toMatchObject({ ok: false, reason: 'too-large' })

  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(response(200, {}, new Uint8Array([0xff, 0xfe])))),
  )
  expect(await readTextHttp('/binary.txt')).toMatchObject({ ok: false, reason: 'not-text' })
})

it('saves text with If-Match, keeps conflicts and requires a validator', async () => {
  const fetchMock = vi.fn(() => Promise.resolve(response(204, { ETag: '"v2"' })))
  vi.stubGlobal('fetch', fetchMock)
  const saved = await saveHostText('/Music/notes.txt', 'updated\n', '"v1"')
  expect(fetchMock).toHaveBeenCalledWith('/files/Music/notes.txt', {
    method: 'PUT',
    headers: { 'If-Match': '"v1"', 'Content-Type': 'text/plain; charset=utf-8' },
    body: 'updated\n',
    cache: 'no-store',
  })
  expect(saved).toMatchObject({ ok: true, etag: '"v2"' })
  expect(refreshCardAfterChange).toHaveBeenCalledWith(new Set(['/Music/notes.txt']), new Map())

  vi.mocked(refreshCardAfterChange).mockClear()
  const conflictFetch = vi.fn(() => Promise.resolve(response(412)))
  vi.stubGlobal('fetch', conflictFetch)
  const conflict = await saveHostText('/Music/notes.txt', 'draft\n', '"v1"')
  expect(conflict).toMatchObject({ ok: false, failure: 'conflict', status: 412 })
  expect(refreshCardAfterChange).not.toHaveBeenCalled()

  const missing = await saveHostText('/Music/notes.txt', 'draft\n', '')
  expect(missing).toMatchObject({ ok: false, failure: 'validator' })
  expect(conflictFetch).toHaveBeenCalledTimes(1)
})
