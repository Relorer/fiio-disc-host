/**
 * Online lyrics & cover search with automatic saving to the TF card beside
 * the audio file (sidecar .lrc / cover.jpg) in Host media-server mode.
 *
 * Uses LRCLIB for synced/plain lyrics and MusicBrainz + Cover Art Archive
 * for album artwork. Fails quietly when offline.
 */
import { hostState, saveCoverSidecar, saveLyricsSidecar } from '../stores/hostState'

interface TrackLookup {
  path: string | null
  title: string
  artist: string | null
  album: string | null
  durationMs: number | null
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
