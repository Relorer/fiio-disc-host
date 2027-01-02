/**
 * Persistent media lookup cache: reason-aware cover miss intervals bound to
 * the mirror configuration of the actual attempt, legacy v1 records,
 * lyrics policy, removed status and force bypass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type MediaLookupModule = typeof import('../../src/lib/mediaLookup')
type TrackCoverStatusModule = typeof import('../../src/stores/trackCoverStatus')

let lookup: MediaLookupModule
let coverStatus: TrackCoverStatusModule

const CACHE_KEY = 'fiio-disc-host.media-lookup.v1'
const BASE_TIME = 1_800_000_000_000

async function loadModules(): Promise<void> {
  vi.resetModules()
  lookup = await import('../../src/lib/mediaLookup')
  coverStatus = await import('../../src/stores/trackCoverStatus')
}

function writeCache(entries: Record<string, unknown>): void {
  localStorage.setItem(CACHE_KEY, JSON.stringify(entries))
}

beforeEach(async () => {
  localStorage.removeItem(CACHE_KEY)
  vi.useFakeTimers()
  vi.setSystemTime(BASE_TIME)
  await loadModules()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('cache format and lyrics policy', () => {
  it('keeps the v1 key, ok/removed behaviour and the 3-day lyrics cooldown', () => {
    expect(lookup.LOOKUP_CACHE_KEY).toBe(CACHE_KEY)
    expect(lookup.RETRY_COOLDOWN_MS).toBe(3 * 24 * 60 * 60 * 1000)

    const path = '/a.wav'
    expect(lookup.shouldLookupMedia('lyrics', path)).toBe(true)
    lookup.recordLookup('lyrics', path, 'miss')
    expect(lookup.shouldLookupMedia('lyrics', path)).toBe(false)
    vi.setSystemTime(BASE_TIME + lookup.RETRY_COOLDOWN_MS - 1)
    expect(lookup.shouldLookupMedia('lyrics', path)).toBe(false)
    vi.setSystemTime(BASE_TIME + lookup.RETRY_COOLDOWN_MS)
    expect(lookup.shouldLookupMedia('lyrics', path)).toBe(true)
    expect(lookup.shouldLookupMedia('lyrics', path, true)).toBe(true)

    lookup.recordLookup('cover', path, 'ok')
    expect(lookup.shouldLookupMedia('cover', path, false, '')).toBe(false)
    expect(lookup.shouldLookupMedia('cover', path, true, '')).toBe(true)

    lookup.markCoverRemoved(path)
    expect(lookup.isCoverRemoved(path)).toBe(true)
    expect(lookup.shouldLookupMedia('cover', path, false, '')).toBe(false)
    // A failed lookup never replaces the permanent removed state.
    lookup.recordCoverMissUnlessRemoved(path, 'no-results', 'cfg')
    expect(lookup.isCoverRemoved(path)).toBe(true)
    expect(lookup.lookupRecord('cover', path)?.status).toBe('removed')
    lookup.clearCoverRemoved(path)
    expect(lookup.isCoverRemoved(path)).toBe(false)
    expect(lookup.shouldLookupMedia('cover', path, false, '')).toBe(true)
  })

  it('keeps cover and lyrics records independent in storage and policy', () => {
    const path = '/a.wav'
    lookup.recordLookup('lyrics', path, 'ok')
    lookup.recordCoverMissUnlessRemoved(path, 'search-failed', 'cfg')
    expect(lookup.lookupRecord('lyrics', path)?.status).toBe('ok')
    expect(lookup.lookupRecord('cover', path)?.status).toBe('miss')
    expect(lookup.shouldLookupMedia('lyrics', path)).toBe(false)
    expect(lookup.shouldLookupMedia('cover', path, false, 'cfg')).toBe(false)

    const other = '/b.wav'
    lookup.recordCoverMissUnlessRemoved(other, 'no-match', 'cfg')
    expect(lookup.shouldLookupMedia('lyrics', other)).toBe(true)
    lookup.recordLookup('lyrics', other, 'miss')
    expect(lookup.lookupRecord('cover', other)?.reason).toBe('no-match')
    expect(lookup.lookupRecord('lyrics', other)?.status).toBe('miss')
    vi.setSystemTime(BASE_TIME + lookup.COVER_NO_MATCH_RETRY_MS)
    expect(lookup.shouldLookupMedia('cover', other, false, 'cfg')).toBe(true)
    expect(lookup.shouldLookupMedia('lyrics', other)).toBe(false)
  })
})

describe('cover miss reasons and intervals', () => {
  it('retries network failures, timeouts, thumbnails and missing mirrors after one minute', () => {
    const shortReasons = ['no-mirrors', 'search-failed', 'thumbnails-failed', 'timeout', 'error'] as const
    for (const [index, reason] of shortReasons.entries()) {
      const path = `/short-${index}.wav`
      vi.setSystemTime(BASE_TIME)
      lookup.recordCoverMissUnlessRemoved(path, reason, reason === 'no-mirrors' ? '' : 'cfg')
      const config = reason === 'no-mirrors' ? '' : 'cfg'
      expect(lookup.coverMissRetryDelay(reason)).toBe(lookup.COVER_SHORT_RETRY_MS)
      expect(lookup.lookupRecord('cover', path)).toMatchObject({ status: 'miss', reason })

      vi.setSystemTime(BASE_TIME + lookup.COVER_SHORT_RETRY_MS - 1)
      expect(lookup.shouldLookupMedia('cover', path, false, config)).toBe(false)
      expect(lookup.shouldRetryCoverWithYouTube(path, config)).toBe(false)

      vi.setSystemTime(BASE_TIME + lookup.COVER_SHORT_RETRY_MS)
      expect(lookup.shouldLookupMedia('cover', path, false, config)).toBe(true)
      expect(lookup.shouldRetryCoverWithYouTube(path, config)).toBe(false)
    }
  })

  it('retries confirmed no-results and no-match misses only after fifteen minutes', () => {
    for (const [index, reason] of (['no-results', 'no-match'] as const).entries()) {
      const path = `/long-${index}.wav`
      vi.setSystemTime(BASE_TIME)
      lookup.recordCoverMissUnlessRemoved(path, reason, 'cfg')
      expect(lookup.coverMissRetryDelay(reason)).toBe(lookup.COVER_NO_MATCH_RETRY_MS)

      vi.setSystemTime(BASE_TIME + lookup.COVER_SHORT_RETRY_MS)
      expect(lookup.shouldLookupMedia('cover', path, false, 'cfg')).toBe(false)
      expect(lookup.shouldRetryCoverWithYouTube(path, 'cfg')).toBe(false)

      vi.setSystemTime(BASE_TIME + lookup.COVER_NO_MATCH_RETRY_MS - 1)
      expect(lookup.shouldLookupMedia('cover', path, false, 'cfg')).toBe(false)

      vi.setSystemTime(BASE_TIME + lookup.COVER_NO_MATCH_RETRY_MS)
      expect(lookup.shouldLookupMedia('cover', path, false, 'cfg')).toBe(true)
      expect(lookup.shouldRetryCoverWithYouTube(path, 'cfg')).toBe(false)
    }
  })

  it('does not let a legacy boolean YouTube retry bypass a new-format miss interval', () => {
    const cases = [
      ['/new-config.wav', 'cfg', 'search-failed'],
      ['/no-mirrors.wav', '', 'no-mirrors'],
    ] as const
    for (const [path, config, reason] of cases) {
      vi.setSystemTime(BASE_TIME)
      lookup.recordCoverMissUnlessRemoved(path, reason, config)
      expect(lookup.lookupRecord('cover', path)).toMatchObject({ status: 'miss', reason, mirrorConfig: config })

      vi.setSystemTime(BASE_TIME + lookup.COVER_SHORT_RETRY_MS - 1)
      expect(lookup.shouldRetryCoverWithYouTube(path, true)).toBe(false)
      expect(lookup.shouldLookupMedia('cover', path, false, config)).toBe(false)

      vi.setSystemTime(BASE_TIME + lookup.COVER_SHORT_RETRY_MS)
      expect(lookup.shouldLookupMedia('cover', path, false, config)).toBe(true)
    }
  })

  it('bypasses every interval with force without changing records', () => {
    const path = '/force.wav'
    lookup.recordCoverMissUnlessRemoved(path, 'no-results', 'cfg')
    const before = localStorage.getItem(CACHE_KEY)
    expect(lookup.shouldLookupMedia('cover', path, false, 'cfg')).toBe(false)
    expect(lookup.shouldLookupMedia('cover', path, true, 'cfg')).toBe(true)
    expect(localStorage.getItem(CACHE_KEY)).toBe(before)

    lookup.markCoverRemoved(path)
    expect(lookup.shouldLookupMedia('cover', path, true, 'cfg')).toBe(true)
    expect(lookup.isCoverRemoved(path)).toBe(true)
  })
})

describe('mirror configuration identifier', () => {
  it('changes when mirrors are added, replaced or reordered without exposing URLs or secrets', () => {
    const empty = lookup.mirrorConfigId([])
    const first = lookup.mirrorConfigId(['https://one.example', 'https://two.example'])
    const same = lookup.mirrorConfigId(['https://one.example', 'https://two.example'])
    const reordered = lookup.mirrorConfigId(['https://two.example', 'https://one.example'])
    const replaced = lookup.mirrorConfigId(['https://one.example', 'https://three.example'])
    const added = lookup.mirrorConfigId(['https://one.example', 'https://two.example', 'https://three.example'])

    expect(empty).toBe('')
    expect(first).toBe(same)
    expect(new Set([first, reordered, replaced, added]).size).toBe(4)
    for (const id of [first, reordered, replaced, added]) {
      expect(id).not.toMatch(/https?:|example|secret|token/i)
    }

    const path = '/Music/Song.wav'
    const secretMirror = 'https://user:secret-token@mirror.example/path'
    lookup.recordCoverMissUnlessRemoved(path, 'search-failed', lookup.mirrorConfigId([secretMirror]))
    const raw = localStorage.getItem(CACHE_KEY) ?? ''
    expect(raw).not.toContain('secret-token')
    expect(raw).not.toContain('mirror.example')
    expect(raw).not.toContain(secretMirror)
    expect(lookup.lookupRecord('cover', path)?.mirrorConfig).toMatch(/^[0-9a-f]+$/)
  })

  it('allows an immediate attempt after any mirror configuration change', () => {
    const path = '/Music/Song.wav'
    const configA = lookup.mirrorConfigId(['https://a.example'])
    const configB = lookup.mirrorConfigId(['https://b.example'])
    lookup.recordCoverMissUnlessRemoved(path, 'no-match', configA)

    vi.setSystemTime(BASE_TIME + 1)
    expect(lookup.shouldLookupMedia('cover', path, false, configA)).toBe(false)
    expect(lookup.shouldRetryCoverWithYouTube(path, configA)).toBe(false)
    expect(lookup.shouldLookupMedia('cover', path, false, configB)).toBe(true)
    expect(lookup.shouldRetryCoverWithYouTube(path, configB)).toBe(true)
  })
})

describe('legacy v1 records and reload', () => {
  const legacyForms: Array<[string, { status: 'miss'; at: number; youtube?: boolean }]> = [
    ['without the YouTube flag', { status: 'miss', at: BASE_TIME - 1_000 }],
    ['with youtube: true', { status: 'miss', at: BASE_TIME - 1_000, youtube: true }],
  ]
  it.each(legacyForms)('retries a legacy cover miss %s immediately once mirrors are configured', (_name, legacy) => {
    const path = `/Music/Legacy-${String(legacy.youtube ?? false)}.wav`
    writeCache({ [`cover:${path}`]: legacy })

    // Without mirrors the old 3-day cooldown still applies.
    expect(lookup.shouldLookupMedia('cover', path, false, '')).toBe(false)
    expect(lookup.shouldRetryCoverWithYouTube(path, false)).toBe(false)
    expect(lookup.shouldLookupMedia('lyrics', path)).toBe(true)
    vi.setSystemTime(BASE_TIME - 1_000 + lookup.RETRY_COOLDOWN_MS)
    expect(lookup.shouldLookupMedia('cover', path, false, '')).toBe(true)
    vi.setSystemTime(BASE_TIME)

    const config = lookup.mirrorConfigId(['https://inv.example'])
    expect(lookup.shouldLookupMedia('cover', path, false, config)).toBe(true)
    expect(lookup.shouldRetryCoverWithYouTube(path, true)).toBe(true)
    expect(lookup.shouldRetryCoverWithYouTube(path, config)).toBe(true)

    // The retry records a new-format miss; subsequent events wait for the interval.
    lookup.recordCoverMissUnlessRemoved(path, 'no-results', config)
    expect(lookup.lookupRecord('cover', path)).toMatchObject({
      status: 'miss',
      at: BASE_TIME,
      reason: 'no-results',
      mirrorConfig: config,
    })
    expect(lookup.lookupRecord('cover', path)?.youtube).toBeUndefined()
    vi.setSystemTime(BASE_TIME + 1)
    expect(lookup.shouldLookupMedia('cover', path, false, config)).toBe(false)
    expect(lookup.shouldRetryCoverWithYouTube(path, config)).toBe(false)
    expect(lookup.shouldLookupMedia('cover', path, true, config)).toBe(true)
    vi.setSystemTime(BASE_TIME + lookup.COVER_NO_MATCH_RETRY_MS)
    expect(lookup.shouldLookupMedia('cover', path, false, config)).toBe(true)
  })

  it('keeps records across reload and preserves unrelated v1 entries', async () => {
    const path = '/Music/Song.wav'
    const oldPath = '/Music/Old.wav'
    const lyricsPath = '/Music/Lyrics.wav'
    writeCache({
      [`cover:${oldPath}`]: { status: 'miss', at: BASE_TIME - 10_000, youtube: true },
      [`lyrics:${lyricsPath}`]: { status: 'ok', at: BASE_TIME - 10_000 },
      [`cover:${lyricsPath}`]: { status: 'removed', at: BASE_TIME - 10_000 },
    })
    lookup.recordCoverMissUnlessRemoved(path, 'thumbnails-failed', 'cfg')

    await loadModules()
    expect(lookup.LOOKUP_CACHE_KEY).toBe(CACHE_KEY)
    expect(lookup.lookupRecord('cover', path)).toMatchObject({
      status: 'miss',
      reason: 'thumbnails-failed',
      mirrorConfig: 'cfg',
    })
    expect(lookup.shouldLookupMedia('cover', path, false, 'cfg')).toBe(false)
    expect(lookup.shouldRetryCoverWithYouTube(path, 'cfg')).toBe(false)
    vi.setSystemTime(BASE_TIME + lookup.COVER_SHORT_RETRY_MS)
    expect(lookup.shouldLookupMedia('cover', path, false, 'cfg')).toBe(true)

    expect(lookup.lookupRecord('cover', oldPath)?.youtube).toBe(true)
    expect(lookup.shouldLookupMedia('cover', oldPath, false, 'cfg')).toBe(true)
    expect(lookup.lookupRecord('lyrics', lyricsPath)?.status).toBe('ok')
    expect(lookup.isCoverRemoved(lyricsPath)).toBe(true)
  })
})

describe('automatic cover failure status clearing', () => {
  it('clears the current track status on ok, removed and clearCoverRemoved, keeping other tracks untouched', () => {
    const path = '/Music/Status.wav'
    const other = '/Music/Other.wav'

    coverStatus.setTrackCoverFailure(path, 'no-mirrors')
    lookup.recordLookup('cover', other, 'ok')
    expect(coverStatus.trackCoverFailure.value).toEqual({ path, reason: 'no-mirrors' })

    lookup.recordLookup('cover', path, 'ok')
    expect(coverStatus.trackCoverFailure.value).toBeNull()

    coverStatus.setTrackCoverFailure(path, 'no-match')
    lookup.markCoverRemoved(path)
    expect(coverStatus.trackCoverFailure.value).toBeNull()

    coverStatus.setTrackCoverFailure(path, 'unknown')
    lookup.clearCoverRemoved(path)
    expect(coverStatus.trackCoverFailure.value).toBeNull()
  })
})
