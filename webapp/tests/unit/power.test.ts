import { test, expect } from 'vitest'
import { validTimers } from '../../src/stores/power'
test('network idle timers', () => {
  for (const [wifi, off] of [
    [30, 60],
    [0, 0],
    [0, 60],
    [30, 0],
    [1, 1440],
  ] as const)
    expect(validTimers({ wifi, off })).toBe(true)
  for (const [wifi, off] of [
    [60, 30],
    [30, 30],
    [-1, 0],
    [1, 1441],
    [0.5, 60],
  ] as const)
    expect(validTimers({ wifi, off })).toBe(false)
})
