import type { LibraryTrack } from '../domain/track'
import { hostState } from '../stores/hostState'

const HOMOGLYPHS: Record<string, string> = {
  a: 'а',
  b: 'в',
  c: 'с',
  e: 'е',
  h: 'н',
  k: 'к',
  m: 'м',
  o: 'о',
  p: 'р',
  t: 'т',
  x: 'х',
  y: 'у',
}

export function normalizeShowKey(name: string): string {
  // Strip trailing parenthetical alias like "Завтракаст (Zavtracast)" so it merges with "Завтракаст".
  const stripped = name.replace(/\s*\([^()]*\)\s*$/, '').trim() || name
  const base = stripped.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
  return Array.from(base, (ch) => HOMOGLYPHS[ch] ?? ch).join('')
}

export function showNameFor(track: LibraryTrack): string {
  const album = (track.album ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (album) return album
  const artist = (track.artist ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (artist) return artist
  const albumArtist = (track.albumArtist ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  if (albumArtist) return albumArtist
  const path = track.path ?? ''
  if (path) {
    const lower = path.toLowerCase()
    for (const folder of hostState.settings.podcastFolders) {
      const base = folder.replace(/\/+$/, '').toLowerCase()
      if (lower.startsWith(`${base}/`)) {
        const rel = path.slice(base.length + 1)
        const slash = rel.indexOf('/')
        if (slash > 0) return rel.slice(0, slash).normalize('NFC').replace(/\s+/g, ' ').trim()
      }
    }
  }
  return 'Unknown album'
}
