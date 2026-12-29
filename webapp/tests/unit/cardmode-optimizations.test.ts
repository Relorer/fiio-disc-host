/**
 * Unit tests for the optimization modules:
 *  - adaptive tag probing (ID3v2 size, FLAC metadata plan, MP4 moov range)
 *  - skipCover preserving hasCover without allocating cover bytes
 *  - AdaptiveScheduler priority order, playback throttling, and hidden pause
 *  - stubTracksFromEntries immediate filename-based tracks
 *  - scanLibrary fast path via /api/library/status and 16 KiB initial range
 */
import { describe, expect, it } from 'vitest'

import { AdaptiveScheduler, RequestPriority } from '../../src/cardmode/scheduler'
import { scanLibrary, stubTracksFromEntries, type ManifestEntry } from '../../src/cardmode/scan'
import {
  parseAudioTags,
  parseFlac,
  parseId3v2,
  probeFlacMetadataPlan,
  probeId3v2Size,
  probeMp4MoovRange,
} from '../../src/cardmode/tags'

const be32 = (value: number) => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
const str = (text: string) => Array.from(new TextEncoder().encode(text))
const syncsafe = (value: number) => [(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]

describe('adaptive tag probing', () => {
  it('computes ID3v2 tag size and flags hasCover when skipping APIC bytes', () => {
    const titleBody = [3, ...str('Fast Song'), 0]
    const titleFrame = [...str('TIT2'), ...be32(titleBody.length), 0, 0, ...titleBody]
    const apicBody = [0, ...str('image/jpeg'), 0, 3, 0, 0xff, 0xd8, 0xff, 0xd9]
    const apicFrame = [...str('APIC'), ...be32(apicBody.length), 0, 0, ...apicBody]
    const payload = [...titleFrame, ...apicFrame]
    const bytes = Uint8Array.from([...str('ID3'), 3, 0, 0, ...syncsafe(payload.length), ...payload])

    expect(probeId3v2Size(bytes)).toBe(10 + payload.length)

    const skipped = parseId3v2(bytes, { skipCover: true })
    expect(skipped.tags.title).toBe('Fast Song')
    expect(skipped.tags.hasCover).toBe(true)
    expect(skipped.tags.cover).toBeUndefined()

    const full = parseId3v2(bytes, { skipCover: false })
    expect(full.tags.cover?.mime).toBe('image/jpeg')
  })

  it('plans FLAC metadata blocks and skips picture payloads during fast scan', () => {
    const streaminfo = new Array<number>(34).fill(0)
    // 44100 Hz, 2 ch, 16-bit, 44100 samples (1 second)
    streaminfo[10] = 44100 >> 12
    streaminfo[11] = (44100 >> 4) & 0xff
    streaminfo[12] = ((44100 & 0xf) << 4) | (1 << 1)
    streaminfo[13] = 0xf0
    streaminfo[16] = 44100 >> 8
    streaminfo[17] = 44100 & 0xff

    const pic = new Array<number>(40).fill(0)
    const bytes = Uint8Array.from([
      ...str('fLaC'),
      0,
      ...be32(streaminfo.length).slice(1),
      ...streaminfo,
      0x86,
      ...be32(pic.length).slice(1),
      ...pic,
    ])

    const plan = probeFlacMetadataPlan(bytes)
    expect(plan.hasPicture).toBe(true)
    expect(plan.nextHeaderOffset).toBeNull()
    expect(plan.blocks).toHaveLength(2)

    const skipped = parseFlac(bytes, { skipCover: true })
    expect(skipped.hasCover).toBe(true)
    expect(skipped.cover).toBeUndefined()
    expect(skipped.sampleRate).toBe(44100)
    expect(skipped.durationMs).toBe(1000)

    const wrapped = parseAudioTags('flac', bytes, null, { skipCover: true })
    expect(wrapped.hasCover).toBe(true)
    expect(wrapped.cover).toBeNull()
  })

  it('locates MP4 moov box offset and size', () => {
    const ftyp = [...be32(16), ...str('ftyp'), ...new Array<number>(8).fill(0)]
    const moov = [...be32(24), ...str('moov'), ...new Array<number>(16).fill(0)]
    const bytes = Uint8Array.from([...ftyp, ...moov])
    expect(probeMp4MoovRange(bytes)).toEqual({ offset: 16, size: 24 })
  })
})

describe('stubTracksFromEntries', () => {
  it('builds instant playable records from filenames with stable 1-based IDs', () => {
    const entries: ManifestEntry[] = [
      { name: '01 Intro.flac', path: '/Music/01 Intro.flac', is_dir: 0, size: 1000, mtime: 42 },
      { name: '02 Main.mp3', path: '/Music/02 Main.mp3', is_dir: 0, size: 2000, mtime: 43 },
    ]
    const tracks = stubTracksFromEntries(entries)
    expect(tracks.map((t) => ({ id: t.id, title: t.title, format: t.format }))).toEqual([
      { id: 1, title: '01 Intro', format: 'flac' },
      { id: 2, title: '02 Main', format: 'mp3' },
    ])
  })
})

it('publishes the full preview only once while reporting scan counts', async () => {
  const updates: number[] = []
  const entries = ['a.wav', 'b.wav'].map((name) => ({ name, path: '/' + name, size: 128, mtime: 1, is_dir: 0 }))
  const result = await scanLibrary({
    manifest: { root: '/', entries, truncated: false },
    forceRefresh: true,
    useSharedIndex: false,
    fetchImpl: () => Promise.resolve(new Response(new Uint8Array(128))),
    progressIntervalMs: 0,
    onProgress: ({ done, tracks }) => {
      updates.push(done)
      expect(tracks?.length).toBe(done === 0 ? 2 : undefined)
    },
  })
  expect(updates).toEqual([0, 1, 2])
  expect(result.tracks).toHaveLength(2)
})

describe('AdaptiveScheduler', () => {
  it('cancels a queued scan without waiting for the tab to become visible', async () => {
    const scheduler = new AdaptiveScheduler()
    scheduler.setMode('hidden')
    const controller = new AbortController()
    const pending = scheduler.schedule(RequestPriority.BackgroundScan, () => Promise.resolve(), controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('releases the playback slot after a synchronous failure', async () => {
    const scheduler = new AdaptiveScheduler()
    scheduler.setMode('playing')
    await expect(
      scheduler.schedule(RequestPriority.Visible, () => {
        throw Error('failed')
      }),
    ).rejects.toThrow('failed')
    await expect(scheduler.schedule(RequestPriority.Visible, () => Promise.resolve(1))).resolves.toBe(1)
  })

  it('pauses background work when hidden and resumes in priority order', async () => {
    const scheduler = new AdaptiveScheduler()
    const order: string[] = []
    scheduler.setMode('hidden')

    const low = scheduler.schedule(RequestPriority.BackgroundScan, () => {
      order.push('scan')
      return Promise.resolve()
    })
    const mid = scheduler.schedule(RequestPriority.Visible, () => {
      order.push('visible')
      return Promise.resolve()
    })
    const urgent = scheduler.schedule(RequestPriority.CurrentCover, () => {
      order.push('cover')
      return Promise.resolve()
    })

    // High-priority tasks bypass hidden pause immediately.
    await urgent
    expect(order).toEqual(['cover'])

    // Resume in idle mode: Visible must run before BackgroundScan.
    scheduler.setMode('idle')
    await Promise.all([low, mid])
    expect(order).toEqual(['cover', 'visible', 'scan'])
  })
})
