import { expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { browserPlayback } from '../../src/stores/browser'
import { pushHostStats } from '../../src/stores/hostState'
import { startStatsTracker, listeningStats } from '../../src/stores/stats'

vi.mock('../../src/stores/browser', async () => {
  const { reactive, ref } = await import('vue')
  return {
    browserPlayback: reactive({ playing: true, lengthMs: 180000 }),
    browserTrack: ref({ path: '/test.wav', title: 'Test' }),
  }
})
vi.mock('../../src/stores/hostState', () => ({ onHostStatsSynced: vi.fn(), pushHostStats: vi.fn() }))
vi.mock('../../src/stores/library', () => ({ trackByPath: { value: new Map() } }))

it('batches playback writes and flushes dirty stats once on pause or page exit', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  try {
    startStatsTracker()
    vi.advanceTimersByTime(18000)
    expect(pushHostStats).toHaveBeenCalledTimes(1)
    expect(listeningStats.byPath['/test.wav']?.totalMs).toBe(17000)
    Object.assign(browserPlayback, { playing: false })
    await nextTick()
    expect(pushHostStats).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(listeningStats.byPath['/test.wav']?.totalMs).toBe(17000)
    window.dispatchEvent(new Event('pagehide'))
    expect(pushHostStats).toHaveBeenCalledTimes(2)
    Object.assign(browserPlayback, { playing: true })
    await nextTick()
    vi.advanceTimersByTime(2000)
    expect(listeningStats.byPath['/test.wav']?.totalMs).toBe(19000)
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new Event('beforeunload'))
    expect(pushHostStats).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
