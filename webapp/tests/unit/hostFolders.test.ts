import { effectScope, ref } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { invalidateHostFolders, useHostFolder } from '../../src/stores/hostFolders'
import { readHostFolder } from '../../src/lib/hostFolderRead'

const mock = vi.hoisted(() => vi.fn())
vi.mock('../../src/stores/manifestStore', () => ({ getManifest: mock }))
let scope = effectScope()
function scoped<T extends object>(fn: () => T) {
  const result = scope.run(fn)
  if (!result) throw new Error('Inactive scope')
  return result
}
afterEach(() => {
  scope.stop()
  scope = effectScope()
  invalidateHostFolders([], ['/'])
  vi.unstubAllGlobals()
  mock.mockReset()
})

const entry = (path: string) => ({ path, name: path.split('/').at(-1), size: 12, is_dir: 0, mtime: 1 })
const listing = (path: string) => Response.json({ entries: [entry(path)] }, { headers: { ETag: '"v1"' } })

it('shares a read across panes, revalidates by ETag and ignores unrelated invalidations', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(listing('/A #/1'))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
  vi.stubGlobal('fetch', fetcher)
  const path = ref('/A #')
  const [a, b] = scoped(() => [useHostFolder(path), useHostFolder(path)] as const)
  const indexRead = readHostFolder(path.value)
  await a.refresh()
  expect((await indexRead).entries).toBe(a.entries.value)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0]?.[0]).toBe('/files/A%20%23/?list=1')
  expect(a.entries.value).toEqual([entry('/A #/1')])
  expect(b.entries.value).toBe(a.entries.value)
  invalidateHostFolders(['/'])
  expect(fetcher).toHaveBeenCalledTimes(1)
  await b.refresh()
  expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ headers: { 'If-None-Match': '"v1"' } })
  expect(b.entries.value).toBe(a.entries.value)
  fetcher.mockResolvedValueOnce(listing('/A #/2'))
  await b.refresh()
  expect(a.entries.value[0]?.name).toBe('2')
  expect(mock).not.toHaveBeenCalled()
})

it('cannot replace a new listing with an older reply after mutation or navigation', async () => {
  let release!: (value: Response) => void
  const slow = new Promise<Response>((resolve) => {
    release = resolve
  })
  const fetcher = vi
    .fn()
    .mockReturnValueOnce(slow)
    .mockResolvedValueOnce(listing('/A/B/new'))
    .mockResolvedValueOnce(listing('/C/item'))
  vi.stubGlobal('fetch', fetcher)
  const path = ref('/A/B')
  const pane = scoped(() => useHostFolder(path))
  const old = pane.refresh()
  invalidateHostFolders([], ['/A'])
  await pane.refresh()
  expect(pane.entries.value[0]?.name).toBe('new')
  path.value = '/C'
  expect(pane.entries.value).toEqual([])
  await pane.refresh()
  release(listing('/A/B/old'))
  await old
  expect(pane.entries.value[0]?.name).toBe('item')
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('uses a manifest only for legacy HTML and rejects unexpected child paths', async () => {
  mock.mockResolvedValue({ entries: [entry('/a'), entry('/dir/b'), entry('/.hidden')] })
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response('legacy', { headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(listing('/other/a')),
  )
  const pane = scoped(() => useHostFolder(ref('/')))
  await pane.refresh()
  expect(pane.legacy.value).toBe(true)
  expect(pane.entries.value).toEqual([entry('/a')])
  await pane.refresh()
  expect(pane.failed.value).toBe(true)
  expect(pane.entries.value).toEqual([entry('/a')])
  expect(mock).toHaveBeenCalledTimes(1)
})
