/**
 * Online lyrics & cover search with automatic saving to the TF card beside
 * the audio file (sidecar .lrc / cover.jpg) in Host media-server mode.
 *
 * Uses LRCLIB for synced/plain lyrics and MusicBrainz + Cover Art Archive
 * for album artwork. Failed attempts are remembered for 3 days so tracks are
 * not hammered on every play, while retrying automatically afterwards.
 */
import { hostState, saveCoverSidecar, saveLyricsSidecar } from '../stores/hostState'

export interface TrackLookup {
  path: string | null
  title: string
  artist: string | null
  album: string | null
  durationMs: number | null
}

interface LookupRecord {
  status: 'ok' | 'miss'
  at: number
}

const LOOKUP_CACHE_KEY = 'fiio-disc-host.media-lookup.v1'
const RETRY_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000
const inFlight = new Set<string>()

function readLookupCache(): Record<string, LookupRecord> {
  try {
    const raw = localStorage.getItem(LOOKUP_CACHE_KEY)
    return raw ? (JSON.parse(raw) as Record<string, LookupRecord>) : {}
  } catch {
    return {}
  }
}

function writeLookupCache(cache: Record<string, LookupRecord>): void {
  try {
    localStorage.setItem(LOOKUP_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

function recordLookup(kind: 'cover' | 'lyrics', path: string, status: 'ok' | 'miss'): void {
  const cache = readLookupCache()
  cache[`${kind}:${path}`] = { status, at: Date.now() }
  writeLookupCache(cache)
}

export function shouldLookupMedia(kind: 'cover' | 'lyrics', path: string | null, force = false): boolean {
  if (!path) return false
  if (force) return true
  const entry = readLookupCache()[`${kind}:${path}`]
  if (!entry) return true
  if (entry.status === 'ok') return false
  return Date.now() - entry.at >= RETRY_COOLDOWN_MS
}

interface LrclibHit {
  syncedLyrics?: string | null
  plainLyrics?: string | null
  instrumental?: boolean
}

export async function findAndSaveLyrics(track: TrackLookup): Promise<{ text: string; saved: boolean } | null> {
  if (!track.title) return null
  const artist = track.artist ?? ''
  let hit: LrclibHit | null = null

  try {
    const params = new URLSearchParams({ track_name: track.title })
    if (artist) params.set('artist_name', artist)
    if (track.album) params.set('album_name', track.album)
    if (track.durationMs && track.durationMs > 0) params.set('duration', String(Math.round(track.durationMs / 1000)))
    const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`)
    if (res.ok) hit = (await res.json()) as LrclibHit
  } catch {
    // Fall through to search endpoint.
  }

  if (!hit?.syncedLyrics && !hit?.plainLyrics) {
    try {
      const q = [artist, track.title].filter(Boolean).join(' ')
      const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`)
      if (res.ok) {
        const list = (await res.json()) as LrclibHit[]
        hit = list.find((item) => item.syncedLyrics) ?? list.find((item) => item.plainLyrics) ?? null
      }
    } catch {
      return null
    }
  }

  const text = hit?.syncedLyrics?.trim() || hit?.plainLyrics?.trim() || ''
  if (!text) return null

  let saved = false
  if (track.path && hostState.settings.autoSaveOnlineMedia) {
    saved = await saveLyricsSidecar(track.path, text)
  }
  return { text, saved }
}

interface MbReleaseResponse {
  releases?: Array<{ id?: string; title?: string }>
}

export async function findAndSaveCover(track: TrackLookup): Promise<{ blob: Blob; saved: boolean } | null> {
  const queryParts: string[] = []
  if (track.album) queryParts.push(`release:"${track.album.replace(/"/g, '')}"`)
  else if (track.title) queryParts.push(`recording:"${track.title.replace(/"/g, '')}"`)
  if (track.artist) queryParts.push(`artist:"${track.artist.replace(/"/g, '')}"`)
  if (!queryParts.length) return null

  try {
    const mbUrl = `https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(queryParts.join(' AND '))}&fmt=json&limit=3`
    const mbRes = await fetch(mbUrl, { headers: { Accept: 'application/json' } })
    if (!mbRes.ok) return null
    const data = (await mbRes.json()) as MbReleaseResponse
    const releases = data.releases ?? []

    for (const rel of releases) {
      if (!rel.id) continue
      try {
        const imgRes = await fetch(`https://coverartarchive.org/release/${encodeURIComponent(rel.id)}/front-500`)
        if (!imgRes.ok) continue
        const blob = await imgRes.blob()
        if (!blob.size || !blob.type.startsWith('image/')) continue
        let saved = false
        if (track.path && hostState.settings.autoSaveOnlineMedia) {
          saved = await saveCoverSidecar(track.path, blob, !track.album)
        }
        return { blob, saved }
      } catch {
        continue
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Automatically (or forcibly) looks up missing cover and lyrics for a track.
 * Respects the 3-day cooldown after failed attempts unless `force` is true.
 */
export async function lookupTrackMedia(
  track: TrackLookup,
  options: {
    force?: boolean
    hasCover?: boolean
    hasLyrics?: boolean
    onCover?: (blob: Blob) => void
  } = {},
): Promise<{ coverFound: boolean; lyricsFound: boolean }> {
  const path = track.path
  if (!path) return { coverFound: false, lyricsFound: false }
  const force = Boolean(options.force)
  const wantCover = !options.hasCover && shouldLookupMedia('cover', path, force)
  const wantLyrics = !options.hasLyrics && shouldLookupMedia('lyrics', path, force)
  if (!wantCover && !wantLyrics) return { coverFound: false, lyricsFound: false }

  const key = `media:${path}`
  if (!force && inFlight.has(key)) return { coverFound: false, lyricsFound: false }
  inFlight.add(key)

  let coverFound = false
  let lyricsFound = false
  try {
    const tasks: Promise<void>[] = []
    if (wantCover) {
      tasks.push(
        findAndSaveCover(track).then((res) => {
          if (res) {
            coverFound = true
            recordLookup('cover', path, 'ok')
            options.onCover?.(res.blob)
          } else {
            recordLookup('cover', path, 'miss')
          }
        }),
      )
    }
    if (wantLyrics) {
      tasks.push(
        findAndSaveLyrics(track).then((res) => {
          if (res) {
            lyricsFound = true
            recordLookup('lyrics', path, 'ok')
          } else {
            recordLookup('lyrics', path, 'miss')
          }
        }),
      )
    }
    await Promise.all(tasks)
  } finally {
    inFlight.delete(key)
  }
  return { coverFound, lyricsFound }
}
