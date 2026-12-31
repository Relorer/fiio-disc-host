import type { ManifestEntry } from '../cardmode/scan'

export interface HostListing {
  entries: readonly ManifestEntry[]
  legacy: boolean
  etag: string | null
}

const pending = new Map<string, Promise<HostListing>>()

export function isHostChild(path: string, entry: ManifestEntry | null) {
  return (
    typeof entry?.name === 'string' &&
    entry.name.length > 0 &&
    !entry.name.startsWith('.') &&
    !entry.name.includes('/') &&
    entry.name !== 'System Volume Information' &&
    entry.path === (path === '/' ? '/' : path + '/') + entry.name &&
    (entry.is_dir === 0 || entry.is_dir === 1) &&
    Number.isFinite(entry.size) &&
    entry.size >= 0 &&
    Number.isFinite(entry.mtime)
  )
}

async function requestFolder(path: string, previous?: HostListing): Promise<HostListing> {
  const parts = path === '/' ? [] : path.slice(1).split('/')
  if (
    !path.startsWith('/') ||
    parts.some((part) => !part || part.startsWith('.') || part.includes('\\') || part === 'System Volume Information')
  )
    throw new Error('Invalid folder')

  const url = '/files/' + parts.map((part) => encodeURIComponent(part) + '/').join('') + '?list=1'
  const response = await fetch(url, {
    cache: 'no-store',
    headers: previous?.etag ? { 'If-None-Match': previous.etag } : {},
  })
  if (response.status === 304 && previous) return previous
  if (!response.ok || response.headers.get('content-type')?.includes('text/html')) {
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) throw new Error(String(response.status))
    return { entries: [], legacy: true, etag: null }
  }
  const data = (await response.json()) as { entries: ManifestEntry[] }
  if (!Array.isArray(data.entries) || !data.entries.every((e) => isHostChild(path, e)))
    throw new Error('Invalid listing')
  return { entries: data.entries, legacy: false, etag: response.headers.get('etag') }
}

/** Panes and background metadata reconciliation share a single HTTP read. */
export function readHostFolder(path: string, previous?: HostListing): Promise<HostListing> {
  const active = pending.get(path)
  if (active) return active
  const request = requestFolder(path, previous).finally(() => {
    if (pending.get(path) === request) pending.delete(path)
  })
  pending.set(path, request)
  return request
}

/** Writes must never join a read which began before publication. */
export function invalidateFolderReads(matches: (path: string) => boolean) {
  for (const path of pending.keys()) if (matches(path)) pending.delete(path)
}
