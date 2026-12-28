export interface TorrentFile {
  Name: string
  Size: number
  Done: number
  Wanted: boolean
}
export interface TorrentJob {
  ID: string
  Name: string
  Dir: string
  Priority?: number
  Sequential?: boolean
  Status: 'queued' | 'checking' | 'downloading' | 'seeding' | 'paused' | 'low' | 'auto' | 'error'
  Added: number
  Received: number
  Sent: number
  Down: number
  Up: number
  Peers: number
  Seeds: number
  Files: TorrentFile[]
}
export function totals(files: TorrentFile[]) {
  let size = 0,
    done = 0,
    total = 0
  for (const f of files) {
    total += f.Size
    if (f.Wanted) {
      size += f.Size
      done += f.Done
    }
  }
  return { size, done, total, percent: size ? Math.floor((done * 100) / size) : 0 }
}
export async function torrentRequest<T>(Op: string, params: object = {}): Promise<T> {
  const response = await fetch('/api/torrents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Disc-Torrent': '1' },
    body: JSON.stringify({ Op, ...params }),
    signal: AbortSignal.timeout(25000),
  })
  if (!response.ok) throw new Error('offline')
  const result = (await response.json()) as { error?: string }
  if (result.error) throw new Error(result.error)
  return result as T
}
