import { ref, shallowRef, watch, type Ref } from 'vue'
import { encodeCardPath, type ManifestEntry } from '../cardmode/scan'
import { getManifest } from './manifestStore'

interface Listing {
  entries: readonly ManifestEntry[]
  legacy: boolean
  etag: string | null
}

interface Slot {
  listing?: Listing
  pending?: Promise<Listing>
}

const cache = new Map<string, Slot>()
const invalidated = shallowRef<(folder: string) => boolean>()
const MAX_FOLDERS = 24

function prefix(path: string) {
  return path === '/' ? '/' : path + '/'
}

function isChild(path: string, entry: ManifestEntry) {
  return (
    entry.name &&
    !entry.name.startsWith('.') &&
    !entry.name.includes('/') &&
    entry.name !== 'System Volume Information' &&
    entry.path === prefix(path) + entry.name
  )
}

async function fetchFolder(path: string, previous?: Listing): Promise<Listing> {
  if (
    !path.startsWith('/') ||
    (path !== '/' &&
      path
        .slice(1)
        .split('/')
        .some((part) => !part || part.startsWith('.') || part.includes('\\') || part === 'System Volume Information'))
  )
    throw new Error('Invalid folder')
  const response = await fetch('/files' + encodeCardPath(prefix(path)) + '?list=1', {
    cache: 'no-store',
    headers: previous?.etag ? { 'If-None-Match': previous.etag } : {},
  })
  if (response.status === 304 && previous) return previous
  if (!response.ok) throw new Error(String(response.status))
  if (response.headers.get('content-type')?.includes('text/html')) {
    // Older servers only render an HTML page at this URL.
    await response.body?.cancel()
    const manifest = await getManifest()
    if (!manifest || manifest.truncated) throw new Error('Incomplete manifest')
    return { entries: manifest.entries.filter((e) => isChild(path, e)), legacy: true, etag: null }
  }
  const data = (await response.json()) as { entries: ManifestEntry[] }
  if (!Array.isArray(data.entries) || !data.entries.every((e) => isChild(path, e))) throw new Error('Invalid listing')
  return { entries: data.entries, legacy: false, etag: response.headers.get('etag') }
}

function slotFor(path: string) {
  const slot = cache.get(path) ?? {}
  cache.delete(path)
  cache.set(path, slot)
  if (cache.size > MAX_FOLDERS) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  return slot
}

/** Invalidate exact parents and, separately, any moved/deleted subtrees. */
export function invalidateHostFolders(paths: Iterable<string>, subtrees: Iterable<string> = []) {
  const changed = new Set(paths)
  const trees = [...subtrees]
  const matches = (key: string) => changed.has(key) || trees.some((p) => key === p || key.startsWith(prefix(p)))
  for (const key of cache.keys()) {
    if (matches(key)) cache.delete(key)
  }
  invalidated.value = matches
}

/** The path is absolute, with no trailing slash except for the root. */
export function useHostFolder(path: Readonly<Ref<string>>) {
  const entries = shallowRef<readonly ManifestEntry[]>([])
  const loading = ref(false)
  const failed = ref(false)
  const legacy = ref(false)
  let generation = 0

  function show(listing?: Listing) {
    entries.value = listing?.entries ?? []
    legacy.value = listing?.legacy ?? false
  }

  async function refresh() {
    const folder = path.value
    const request = ++generation
    const slot = slotFor(folder)
    failed.value = false
    loading.value = true
    try {
      slot.pending ??= fetchFolder(folder, slot.listing)
        .then((listing) => {
          slot.listing = listing
          return listing
        })
        .finally(() => {
          delete slot.pending
        })
      const listing = await slot.pending
      if (request === generation) show(listing)
    } catch {
      if (request === generation) failed.value = true
    } finally {
      if (request === generation) loading.value = false
    }
  }
  watch(
    path,
    (folder) => {
      show(cache.get(folder)?.listing)
      void refresh()
    },
    { immediate: true, flush: 'sync' },
  )
  watch(
    invalidated,
    (matches) => {
      if (matches?.(path.value)) void refresh()
    },
    { flush: 'sync' },
  )
  return { entries, loading, failed, legacy, refresh }
}
