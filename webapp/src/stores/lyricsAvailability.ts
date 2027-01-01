/** Lightweight session cache of already-loaded card/player lyrics by path. */
export interface AvailableLyrics {
  text: string
  source: 'sidecar' | 'embedded' | 'player'
}

const availableLyricsByPath = new Map<string, AvailableLyrics>()

export function rememberAvailableLyrics(
  path: string | null | undefined,
  text: string,
  source: AvailableLyrics['source'],
): void {
  if (!path || !text.trim()) return
  availableLyricsByPath.set(path, { text, source })
}

export function availableLyricsFor(path: string | null | undefined): AvailableLyrics | null {
  if (!path) return null
  const hit = availableLyricsByPath.get(path)
  return hit ? { ...hit } : null
}
