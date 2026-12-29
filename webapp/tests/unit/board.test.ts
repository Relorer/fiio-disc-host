import { test, expect, vi } from 'vitest'
import { boardReplica } from '../../src/domain/board'
import { saveBoardFile } from '../../src/lib/boardDownload'

const id = '0'.repeat(32)
const replica = (by: string) => boardReplica(by.repeat(32), () => true)

test('concurrent edits converge regardless of arrival order and duplicates', () => {
  const a = replica('a'),
    b = replica('b')
  a.change(JSON.stringify({ id, x: 4 }))
  b.change(JSON.stringify({ id, x: 7 }))
  const before = b.snapshot()
  a.snapshot().forEach(b.merge)
  before.forEach(a.merge)
  expect(a.snapshot()).toEqual(before)
  expect(b.snapshot()).toEqual(before)
  for (const op of before) expect(b.merge(op)).toBe(false)
})

test('a late joiner keeps a tombstone even if it never saw the original', () => {
  const a = replica('a'),
    b = replica('b'),
    c = replica('c')
  a.change(JSON.stringify({ id, x: 1 }))
  a.snapshot().forEach(b.merge)
  a.change(JSON.stringify({ id, remove: true }))
  b.change(JSON.stringify({ id, x: 2 }))
  b.change(JSON.stringify({ id, x: 3 }))
  a.snapshot().forEach(c.merge)
  b.snapshot().forEach(c.merge)
  c.snapshot().forEach(b.merge)
  expect(c.snapshot()).toEqual(a.snapshot())
  expect(b.snapshot()).toEqual(a.snapshot())
})

test('writable downloads consume one chunk at a time', async () => {
  const actions: string[] = []
  const stream = {
    write: () => {
      actions.push('write')
    },
    close: () => {
      actions.push('close')
    },
  }
  vi.stubGlobal('window', { showSaveFilePicker: () => ({ createWritable: () => stream }) })
  try {
    await saveBoardFile(
      'file.bin',
      6,
      (offset) => {
        actions.push(String(offset))
        return Promise.resolve(new ArrayBuffer(3))
      },
      new AbortController().signal,
    )
    expect(actions).toEqual(['0', 'write', '3', 'write', 'close'])
  } finally {
    vi.unstubAllGlobals()
  }
})
