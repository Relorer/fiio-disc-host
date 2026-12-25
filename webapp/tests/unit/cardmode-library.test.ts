/**
 * The card-mode data queries: envelope shapes, paging, the summary/rows
 * consistency the client's snapshot cache depends on, and the parameter
 * validation of the reference implementation (gateway-contract.md §2).
 */
import { describe, expect, it } from 'vitest'

import {
  CARD_HEALTH,
  CardLibrary,
  TRACK_COLUMNS,
  type DataEnvelope,
  type QueryAnswer,
  type TrackRecord,
} from '../../src/cardmode/library'

function record(overrides: Partial<TrackRecord> = {}): TrackRecord {
  return {
    id: 0,
    path: '/Music/A - B/01 a.flac',
    name: '01 a.flac',
    title: 'a',
    artist: 'A',
    album: 'B',
    albumArtist: 'A',
    genre: null,
    disc: 1,
    track: 1,
    durationMs: 1000,
    sampleRate: 44100,
    bitDepth: 16,
    channels: 2,
    bitRate: null,
    year: null,
    format: 'flac',
    addTime: 1_790_000_000,
    size: 1000,
    mtime: 1_790_000_000,
    hasCover: false,
    hasEmbeddedLyrics: false,
    ...overrides,
  }
}

function ok(answer: QueryAnswer): DataEnvelope {
  if (!('envelope' in answer)) throw new Error(`expected an envelope, got ${String(answer.status)}: ${answer.text}`)
  return answer.envelope
}

function params(search: string): URLSearchParams {
  return new URLSearchParams(search)
}

const library = () => {
  const instance = new CardLibrary()
  instance.setTracks([
    record({ path: '/Music/Z - Y/02 b.flac', name: '02 b.flac', title: 'b', addTime: 1_790_000_002 }),
    record({ path: '/Music/A - B/01 a.flac', name: '01 a.flac', title: 'a', addTime: 1_790_000_000 }),
    record({ path: '/Music/A - B/03 c.flac', name: '03 c.flac', title: 'c', addTime: 1_790_000_001 }),
  ])
  return instance
}

describe('cardmode system_settings', () => {
  it('answers sane defaults for the Host', () => {
    const answer = new CardLibrary().answer('system_settings', params(''))
    expect(answer.status).toBe(200)
    const envelope = ok(answer)
    expect(envelope.columns).toEqual(['LANGUAGE', 'BATTERY', 'ONLINE_COVER', 'ONLINE_LRC'])
    expect(envelope.rows).toEqual([[2, 100, 0, 0]])
    expect(envelope.rows_returned).toBe(1)
    expect(envelope.truncated).toBe(false)
  })
})

describe('cardmode health', () => {
  it('announces the media server so the UI hides pairing', () => {
    expect(CARD_HEALTH).toMatchObject({ api: 1, controlActive: false, readOnly: false, media: true })
    expect(CARD_HEALTH.mediaServer).toBe(true)
  })
})

describe('cardmode query validation', () => {
  it('answers unknown queries with 404 Unknown query', () => {
    const answer = library().answer('no_such_query', params(''))
    expect(answer.status).toBe(404)
    if ('text' in answer) expect(answer.text).toBe('Unknown query\n')
  })

  it('rejects bad limit/offset with 400 Invalid parameters', () => {
    const instance = library()
    for (const search of [
      'limit=0&offset=0',
      'limit=501&offset=0',
      'limit=abc&offset=0',
      'limit=500&offset=-1',
      'limit=500&offset=x',
      'offset=0',
    ]) {
      const answer = instance.answer('tracks', params(search))
      expect(answer.status, search).toBe(400)
      if ('text' in answer) expect(answer.text).toBe('Invalid parameters\n')
    }
  })

  it('rejects a bad history limit with 400 but accepts a missing one', () => {
    const instance = library()
    expect(instance.answer('recently_played', params('limit=0')).status).toBe(400)
    expect(instance.answer('most_played', params('limit=501')).status).toBe(400)
    expect(instance.answer('recently_played', params('')).status).toBe(200)
    expect(instance.answer('recently_played', params('limit=60')).status).toBe(200)
  })
})

describe('cardmode tracks', () => {
  it('pages in PATH order with IDs assigned from that order', () => {
    const answer = ok(library().answer('tracks', params('limit=2&offset=0')))
    expect(answer.columns).toEqual([...TRACK_COLUMNS])
    expect(answer.rows).toHaveLength(2)
    // setTracks got Z first; PATH order puts A - B first, IDs follow.
    expect(answer.rows[0]).toEqual(expect.arrayContaining(['/Music/A - B/01 a.flac']))
    expect((answer.rows[0] ?? [])[0]).toBe(1)
    expect((answer.rows[1] ?? [])[0]).toBe(2)
    expect(answer.rows_returned).toBe(2)
    expect(answer.truncated).toBe(false)
  })

  it('slices with the offset and ends with a short page', () => {
    const instance = library()
    const first = ok(instance.answer('tracks', params('limit=2&offset=0')))
    const second = ok(instance.answer('tracks', params('limit=2&offset=2')))
    expect(first.rows_returned).toBe(2)
    expect(second.rows_returned).toBe(1)
    expect((second.rows[0] ?? [])[1]).toBe('/Music/Z - Y/02 b.flac')
    const beyond = ok(instance.answer('tracks', params('limit=500&offset=10')))
    expect(beyond.rows).toEqual([])
    expect(beyond.rows_returned).toBe(0)
  })

  it('aligns every row with the stock column set', () => {
    const envelope = ok(library().answer('tracks', params('limit=500&offset=0')))
    const row = envelope.rows[0] ?? []
    expect(row).toHaveLength(TRACK_COLUMNS.length)
    const byName = Object.fromEntries(TRACK_COLUMNS.map((column, index) => [column, row[index]]))
    expect(byName.ID).toBe(1)
    expect(byName.NAME).toBe('01 a.flac')
    expect(byName.TITLE).toBe('a')
    expect(byName.ARTIST).toBe('A')
    expect(byName.ALBUM).toBe('B')
    expect(byName.ALBUM_ARTIST).toBe('A')
    expect(byName.DURATION).toBe(1000)
    expect(byName.ADD_TIME).toBe(1_790_000_000)
    expect(byName.IS_CUE).toBe(0)
    expect(byName.OFFSET).toBe(0)
  })
})

describe('cardmode library_summary', () => {
  it('stays consistent with the paged rows', () => {
    const instance = library()
    const summary = ok(instance.answer('library_summary', params('')))
    expect(summary.columns).toEqual(['tracks', 'favorites', 'playlists', 'queue_table', 'last_added', 'last_id'])
    const counts = summary.rows[0] ?? []
    const all = ok(instance.answer('tracks', params('limit=500&offset=0')))
    expect(counts[0]).toBe(all.rows.length)
    expect(counts[1]).toBe(0)
    expect(counts[2]).toBe(0)
    expect(counts[4]).toBe(1_790_000_002)
    // last_id is the highest ID of the full table: the last row of the last page.
    expect(counts[5]).toBe(all.rows.at(-1)?.[0])
  })

  it('reports zeros for an empty library', () => {
    const summary = ok(new CardLibrary().answer('library_summary', params('')))
    expect(summary.rows).toEqual([[0, 0, 0, 0, 0, 0]])
  })
})

describe('cardmode empty tables', () => {
  it('answers favorites and playlist_tracks as valid empty pages', () => {
    const instance = library()
    for (const query of ['favorites', 'playlist_tracks']) {
      const envelope = ok(instance.answer(query, params('limit=500&offset=0')))
      expect(envelope.columns).toEqual([...TRACK_COLUMNS])
      expect(envelope.rows).toEqual([])
      expect(envelope.rows_returned).toBe(0)
    }
  })

  it('answers playlists with the stock column set', () => {
    const envelope = ok(library().answer('playlists', params('')))
    expect(envelope.columns).toEqual(['ID', 'LIST_ID', 'LIST_NAME', 'M3U_PATH', 'tracks'])
    expect(envelope.rows).toEqual([])
  })

  it('answers the history queries with track columns plus play data', () => {
    const instance = library()
    for (const query of ['recently_played', 'most_played']) {
      const envelope = ok(instance.answer(query, params('limit=60')))
      expect(envelope.columns).toEqual([...TRACK_COLUMNS, 'PLAY_COUNT', 'LAST_PLAY_TIME'])
      expect(envelope.rows).toEqual([])
    }
  })

  it('answers queue_state with present 0, an empty queue and an empty resume point', () => {
    const instance = library()
    const state = ok(instance.answer('queue_state', params('')))
    expect(state.columns).toEqual(['present'])
    expect(state.rows).toEqual([[0]])
    const queue = ok(instance.answer('queue', params('')))
    expect(queue.columns).toEqual([...TRACK_COLUMNS, 'POS_ID', 'SONG_TYPE'])
    expect(queue.rows).toEqual([])
    const resume = ok(instance.answer('resume_point', params('')))
    expect(resume.columns).toEqual([
      'MUSIC_ID',
      'IS_PLAYING',
      'POSITION',
      'IS_CUE',
      'IS_ISO',
      'TRACK',
      'IS_NAS',
      'IS_M3U',
    ])
    expect(resume.rows).toEqual([])
  })
})

describe('cardmode track lookup', () => {
  it('finds tracks by path once the table is set', () => {
    const instance = library()
    expect(instance.isReady).toBe(true)
    expect(instance.trackByPath('/Music/A - B/03 c.flac')?.title).toBe('c')
    expect(instance.trackByPath('/Music/Gone.flac')).toBeUndefined()
    expect(new CardLibrary().isReady).toBe(false)
  })
})
