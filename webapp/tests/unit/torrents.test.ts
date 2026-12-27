import { test, expect } from 'vitest'
import { totals } from '../../src/stores/torrents'
test('torrent progress only counts selected files', () => {
  expect(
    totals([
      { Name: 'A', Size: 100, Done: 50, Wanted: true },
      { Name: 'B', Size: 150, Done: 0, Wanted: false },
    ]),
  ).toEqual({ size: 100, done: 50, total: 250, percent: 50 })
})
