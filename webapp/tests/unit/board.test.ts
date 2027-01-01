import { test, expect, vi } from 'vitest'
import { boardChannel, boardHandshake } from '../../src/lib/boardChannel'
import { boardReplica } from '../../src/domain/board'
import { saveBoardFile } from '../../src/lib/boardDownload'

const id = '0'.repeat(32)
const replica = (by: string) => boardReplica(by.repeat(32), () => true)

test('large records survive UTF-8 framing, backpressure and late joins', () => {
  const value = JSON.stringify({ id, text: 'a'.repeat(16383) + '🌎Привет'.repeat(90000) })
  const author = replica('a')
  const raw = author.change(value)
  if (!raw) throw Error('Record rejected')
  const guest = replica('b')
  let frames = 0
  const channel = {
    readyState: 'open',
    bufferedAmount: 0,
    onbufferedamountlow: () => {},
    send(frame: string) {
      const bytes = new TextEncoder().encode(frame)
      expect(bytes.length).toBeLessThan(65536)
      channel.bufferedAmount += bytes.length
      frames++
      const record = transport.receive(new TextDecoder().decode(bytes))
      if (record) guest.merge(record)
    },
  }
  const transport = boardChannel(channel as unknown as RTCDataChannel)
  transport.send(raw)
  expect(guest.snapshot()).toEqual([])
  expect(channel.bufferedAmount).toBeGreaterThanOrEqual(512 * 1024)
  while (channel.bufferedAmount) {
    channel.bufferedAmount = 0
    channel.onbufferedamountlow()
  }
  expect(frames).toBeGreaterThan(2)
  expect(guest.snapshot()).toEqual(author.snapshot())
})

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

function handshake(answering: boolean, readyState: RTCDataChannelState) {
  const events: string[] = []
  const channel = {
    readyState,
    onopen: null as null | (() => void),
    send(value: string) {
      events.push(value)
    },
  }
  const receive = boardHandshake(channel as unknown as RTCDataChannel, id, answering, () => events.push('sync'))
  function open() {
    channel.readyState = 'open'
    channel.onopen?.()
  }
  return { events, receive, open }
}

test('an already-open answer waits for the offerer before sending hello and syncing', () => {
  const guest = handshake(true, 'open')
  guest.open()
  expect(guest.events).toEqual([])
  guest.receive()
  guest.receive()
  expect(guest.events).toEqual(['hello:' + id, 'sync'])
})

test('the offerer sends hello once on open and waits for the reply before syncing', () => {
  const host = handshake(false, 'connecting')
  expect(host.events).toEqual([])
  host.open()
  expect(host.events).toEqual(['hello:' + id])
  host.receive()
  expect(host.events).toEqual(['hello:' + id, 'sync'])
})

test('a hello before open cannot start a snapshot on a connecting channel', () => {
  const guest = handshake(true, 'connecting')
  guest.receive()
  expect(guest.events).toEqual([])
  guest.open()
  expect(guest.events).toEqual(['hello:' + id, 'sync'])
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
