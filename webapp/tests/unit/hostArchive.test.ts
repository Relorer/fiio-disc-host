import { afterEach, expect, it, vi } from 'vitest'
import { collectHostArchive } from '../../src/stores/hostArchive'

const item = { name: 'Mix', path: '/Mix', isDir: true }
const file = { name: 'a #.txt', path: '/a #.txt', isDir: false }
const empty = { name: 'Empty', path: '/Mix/Empty', isDir: true }
const listing = (...items: (typeof file)[]) =>
  Response.json({
    entries: items.map(({ name, path, isDir }) => ({ name, path, is_dir: Number(isDir), size: 5, mtime: 100 })),
  })

afterEach(() => vi.unstubAllGlobals())

it('downloads a tree and siblings with empty folders and escaped file names', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(listing(item, file))
    .mockResolvedValueOnce(listing(empty))
    .mockResolvedValueOnce(listing())
    .mockResolvedValueOnce(new Response('hello'))
  vi.stubGlobal('fetch', fetcher)
  const result = await collectHostArchive([item, file], new AbortController().signal, vi.fn())
  expect(result.name).toBe('Card.tar')
  const tar = await result.text()
  expect(tar).toContain('Card/Mix/Empty/')
  expect(tar).toContain('Card/a #.txt')
  expect(tar.slice(512, 517)).toBe('hello')
  expect(fetcher.mock.calls.map((call) => String(call[0]))).toEqual([
    '/files/?list=1',
    '/files/Mix/?list=1',
    '/files/Mix/Empty/?list=1',
    '/files/a%20%23.txt',
  ])
})

it('rejects a missing selection, a changed size and a cancelled archive', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(listing())
    .mockResolvedValueOnce(listing(file))
    .mockResolvedValueOnce(new Response('abc'))
  vi.stubGlobal('fetch', fetcher)
  const controller = new AbortController()
  const collect = () => collectHostArchive([file], controller.signal, vi.fn())
  await expect(collect()).rejects.toThrow('Selection changed')
  await expect(collect()).rejects.toThrow('File changed')
  controller.abort()
  await expect(collect()).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetcher).toHaveBeenCalledTimes(3)
})
