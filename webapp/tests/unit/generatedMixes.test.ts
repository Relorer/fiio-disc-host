import { describe, expect, it } from 'vitest'
import { buildGeneratedMixes, dateKey, weekKey } from '../../src/domain/generatedMixes'
import type { LibraryTrack } from '../../src/domain/track'
import type { TrackStat } from '../../src/stores/stats'

function track(path: string, artist: string, genre: string, addedAt = Date.now() - 30 * 86_400_000): LibraryTrack {
  return {
    id: path,
    path,
    title: path.split('/').pop() ?? path,
    artist,
    album: `Album ${artist}`,
    albumArtist: artist,
    genre,
    year: 2024,
    trackNumber: 1,
    discNumber: 1,
    durationMs: 180_000,
    format: 'flac',
    addedAt,
    cue: null,
    cueOffsetMs: 0,
  } as unknown as LibraryTrack
}

describe('generatedMixes', () => {
  const now = new Date('2026-12-27T12:00:00Z')
  const catalog = [
    track('/Music/a1.flac', 'Artist A', 'Ambient', now.getTime() - 2 * 86_400_000),
    track('/Music/a2.flac', 'Artist A', 'Ambient', now.getTime() - 40 * 86_400_000),
    track('/Music/b1.flac', 'Artist B', 'Electronic', now.getTime() - 60 * 86_400_000),
    track('/Music/c1.flac', 'Artist C', 'Rock', now.getTime() - 50 * 86_400_000),
    track('/Music/d1.flac', 'Artist D', 'Ambient', now.getTime() - 1 * 86_400_000),
    track('/Music/e1.flac', 'Artist E', 'Jazz', now.getTime() - 90 * 86_400_000),
  ]

  const stats: Record<string, TrackStat> = {
    '/Music/a2.flac': {
      path: '/Music/a2.flac',
      plays: 5,
      totalMs: 900_000,
      lastPlayedAt: now.getTime() - 35 * 86_400_000,
      title: 'a2',
      artist: 'Artist A',
      album: 'Album Artist A',
      genre: 'Ambient',
    },
    '/Music/b1.flac': {
      path: '/Music/b1.flac',
      plays: 4,
      totalMs: 700_000,
      lastPlayedAt: now.getTime() - 30 * 86_400_000,
      title: 'b1',
      artist: 'Artist B',
      album: 'Album Artist B',
      genre: 'Electronic',
    },
    '/Music/e1.flac': {
      path: '/Music/e1.flac',
      plays: 3,
      totalMs: 500_000,
      lastPlayedAt: now.getTime() - 45 * 86_400_000,
      title: 'e1',
      artist: 'Artist E',
      album: 'Album Artist E',
      genre: 'Jazz',
    },
  }

  it('builds deterministic streaming shelves excluding disliked tracks', () => {
    const likes = new Set(['/Music/a1.flac'])
    const dislikes = new Set(['/Music/c1.flac'])
    const first = buildGeneratedMixes({ tracks: catalog, stats, likes, dislikes, lang: 'ru', now })
    const second = buildGeneratedMixes({ tracks: catalog, stats, likes, dislikes, lang: 'ru', now })

    expect(first.length).toBeGreaterThanOrEqual(5)
    expect(first.map((m) => m.kind)).toContain('for_you')
    expect(first.map((m) => m.kind)).toContain('daily')
    expect(first.map((m) => m.kind)).toContain('weekly')
    expect(first.map((m) => m.kind)).toContain('forgotten')
    expect(first.map((m) => m.paths)).toEqual(second.map((m) => m.paths))

    for (const mix of first) {
      expect(mix.paths).not.toContain('/Music/c1.flac')
      expect(['abstract', 'collage', 'combined']).toContain(mix.coverStyle)
      if (mix.kind === 'weekly') expect(mix.periodKey).toBe(weekKey(now))
      else expect(mix.periodKey).toBe(dateKey(now))
    }
  })

  it('uses optional CLAP embeddings to personalize mixes', () => {
    const vecs: Record<string, Float32Array> = {
      '/Music/a1.flac': new Float32Array([1, 0, 0]),
      '/Music/d1.flac': new Float32Array([0.99, 0.1, 0]),
      '/Music/c1.flac': new Float32Array([0, 1, 0]),
      '/Music/e1.flac': new Float32Array([0, 0, 1]),
    }
    const mixes = buildGeneratedMixes({
      tracks: catalog,
      stats: {},
      likes: new Set(['/Music/a1.flac']),
      dislikes: new Set(),
      getVector: (p) => vecs[p] ?? null,
      lang: 'en',
      now,
    })
    const forYou = mixes.find((m) => m.kind === 'for_you')
    expect(forYou?.paths.slice(0, 2)).toContain('/Music/a1.flac')
    expect(forYou?.paths.slice(0, 2)).toContain('/Music/d1.flac')
  })
})
