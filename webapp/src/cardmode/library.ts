/**
 * The card-mode library as the client's data queries see it.
 *
 * Pure logic: the scanned track table goes in, DataResult envelopes come out
 * (gateway-contract.md §2). No fetching, no storage, no Service Worker APIs,
 * so every query shape is unit-testable on Node. The row columns and the
 * envelope mirror the stock collection exactly (mock-collection.mjs), and the
 * library_summary counts stay consistent with the paged rows so the client's
 * snapshot cache validates.
 */

/** One scanned file, as the library holds it. `id` is assigned by PATH order. */
export interface TrackRecord {
  id: number
  path: string
  name: string
  title: string
  artist: string | null
  album: string | null
  albumArtist: string | null
  genre: string | null
  disc: number | null
  track: number | null
  durationMs: number | null
  sampleRate: number | null
  bitDepth: number | null
  channels: number | null
  bitRate: number | null
  year: number | null
  format: string
  /** ADD_TIME: the file's mtime from the manifest, in epoch seconds. */
  addTime: number
  size: number
  mtime: number
  /** Whether the scan found an embedded picture (the bytes live in the cache). */
  hasCover: boolean
  hasEmbeddedLyrics: boolean
}

/** The DataResult envelope (src/gateway/http.ts). */
export interface DataEnvelope {
  query: string
  columns: string[]
  rows: unknown[][]
  rows_returned: number
  truncated: boolean
}

/** What one query answers: a 200 envelope or a plain-text error. */
export type QueryAnswer = { status: number; envelope: DataEnvelope } | { status: number; text: string }

/**
 * The full stock track column set, in the stock order (mock-collection.mjs).
 * The client reads a subset (gateway-contract.md §2.2); the rest it ignores.
 */
export const TRACK_COLUMNS = [
  'ID',
  'PATH',
  'NAME',
  'TITLE',
  'ALBUM',
  'ARTIST',
  'ALBUM_ARTIST',
  'GENRE',
  'DISC',
  'TRACK',
  'DURATION',
  'SAMPLE_RATE',
  'BIT_PER_SAMPLE',
  'CHANNELS',
  'BIT_RATE',
  'SONG_MIMETYPE',
  'SONG_PRODUCTION_YEAR',
  'IS_CUE',
  'IS_ISO',
  'IS_DSD',
  'IS_M3U',
  'M3U_PATH',
  'OFFSET',
  'ADD_TIME',
] as const

const SETTINGS_COLUMNS = ['LANGUAGE', 'BATTERY', 'ONLINE_COVER', 'ONLINE_LRC'] as const
const SUMMARY_COLUMNS = ['tracks', 'favorites', 'playlists', 'queue_table', 'last_added', 'last_id'] as const
const PLAYLIST_COLUMNS = ['ID', 'LIST_ID', 'LIST_NAME', 'M3U_PATH', 'tracks'] as const
const QUEUE_STATE_COLUMNS = ['present'] as const
const RESUME_COLUMNS = ['MUSIC_ID', 'IS_PLAYING', 'POSITION', 'IS_CUE', 'IS_ISO', 'TRACK', 'IS_NAS', 'IS_M3U'] as const

/** Sane defaults for the Host: English UI, no battery to report, online lookups off. */
const SETTINGS_ROW: unknown[] = [2, 100, 0, 0]

/**
 * The health answer of the card mode (client.ts). `mediaServer` is this fork's
 * own flag (upstream never sends it): the player offers no control channel
 * and no pairing, so the UI hides the pairing form and the single-owner
 * warning instead of offering them.
 */
export const CARD_HEALTH = {
  api: 1,
  controlActive: false,
  readOnly: false,
  media: true,
  mediaServer: true,
} as const

/** One track row, positionally aligned with TRACK_COLUMNS. */
export function trackRow(track: TrackRecord): unknown[] {
  return [
    track.id,
    track.path,
    track.name,
    track.title,
    track.album,
    track.artist,
    track.albumArtist,
    track.genre,
    track.disc,
    track.track,
    track.durationMs ?? 0,
    track.sampleRate ?? 0,
    track.bitDepth ?? 0,
    track.channels ?? 0,
    track.bitRate ?? 0,
    null,
    track.year,
    0,
    0,
    0,
    0,
    null,
    0,
    track.addTime,
  ]
}

/** The paging the reference admits: limit 1..500, offset >= 0 (mock-collection.mjs). */
function parsePaging(params: URLSearchParams): { limit: number; offset: number } | null {
  const limit = Number(params.get('limit'))
  const offset = Number(params.get('offset'))
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return null
  if (!Number.isInteger(offset) || offset < 0) return null
  return { limit, offset }
}

/** The history queries take a limit only; validate it when present. */
function parseHistoryLimit(params: URLSearchParams): boolean {
  const limit = params.get('limit')
  if (limit === null) return true
  const value = Number(limit)
  return Number.isInteger(value) && value >= 1 && value <= 500
}

function envelope(query: string, columns: readonly string[], rows: unknown[][]): QueryAnswer {
  return {
    status: 200,
    envelope: { query, columns: [...columns], rows, rows_returned: rows.length, truncated: false },
  }
}

function error(status: number, text: string): QueryAnswer {
  return { status, text }
}

/** Code-unit order: stable across pages and independent of the locale. */
function byPath(a: TrackRecord, b: TrackRecord): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

/**
 * The scanned library. Holds the track table and answers every data query the
 * client issues (gateway-contract.md §2.1). Favorites, playlists and history
 * are empty: the Host keeps none of them, and the client degrades on empty.
 */
export class CardLibrary {
  private tracks: TrackRecord[] = []
  private byPath = new Map<string, TrackRecord>()
  private ready = false

  get isReady(): boolean {
    return this.ready
  }

  /** Adopts a scanned table: re-sorts by PATH and assigns IDs from that order. */
  setTracks(scanned: readonly TrackRecord[]): void {
    const clean = (s: string) =>
      s
        .replace(/[\u0000-\u001f\u007f]+/g, '')
        .replace(/\uFFFD+/g, '')
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
        .trim()
    this.tracks = [...scanned]
      .map((track) => ({
        ...track,
        name: clean(track.name),
        title: clean(track.title),
        artist: track.artist !== null ? clean(track.artist) || null : null,
        album: track.album !== null ? clean(track.album) || null : null,
        albumArtist: track.albumArtist !== null ? clean(track.albumArtist) || null : null,
        genre: track.genre !== null ? clean(track.genre) || null : null,
      }))
      .sort(byPath)
      .map((track, index) => ({ ...track, id: index + 1 }))
    this.byPath = new Map(this.tracks.map((track) => [track.path, track]))
    this.ready = true
  }

  trackByPath(path: string): TrackRecord | undefined {
    return this.byPath.get(path)
  }

  answer(query: string, params: URLSearchParams): QueryAnswer {
    switch (query) {
      case 'system_settings':
        return envelope(query, SETTINGS_COLUMNS, [SETTINGS_ROW])
      case 'library_summary': {
        let lastAdded = 0
        let lastId = 0
        for (const track of this.tracks) {
          if (track.addTime > lastAdded) lastAdded = track.addTime
          if (track.id > lastId) lastId = track.id
        }
        // queue_table 0: the Host has no persisted queue (queue_state says so).
        return envelope(query, SUMMARY_COLUMNS, [[this.tracks.length, 0, 0, 0, lastAdded, lastId]])
      }
      case 'tracks': {
        const paging = parsePaging(params)
        if (!paging) return error(400, 'Invalid parameters\n')
        const rows = this.tracks.slice(paging.offset, paging.offset + paging.limit).map(trackRow)
        return envelope(query, TRACK_COLUMNS, rows)
      }
      case 'favorites':
      case 'playlist_tracks': {
        // The Host has no favorites and no playlists: valid pages, no rows.
        const paging = parsePaging(params)
        if (!paging) return error(400, 'Invalid parameters\n')
        return envelope(query, TRACK_COLUMNS, [])
      }
      case 'playlists':
        return envelope(query, PLAYLIST_COLUMNS, [])
      case 'recently_played':
      case 'most_played': {
        if (!parseHistoryLimit(params)) return error(400, 'Invalid parameters\n')
        return envelope(query, [...TRACK_COLUMNS, 'PLAY_COUNT', 'LAST_PLAY_TIME'], [])
      }
      case 'queue_state':
        // present 0: the client then skips the queue query entirely.
        return envelope(query, QUEUE_STATE_COLUMNS, [[0]])
      case 'queue':
        return envelope(query, [...TRACK_COLUMNS, 'POS_ID', 'SONG_TYPE'], [])
      case 'resume_point':
        // Zero rows: nothing remembered.
        return envelope(query, RESUME_COLUMNS, [])
      default:
        return error(404, 'Unknown query\n')
    }
  }
}
