import { computed, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue'
import type { ManifestEntry } from '../cardmode/scan'
import { invalidateFolderReads, isHostChild, readHostFolder, type HostListing as Listing } from '../lib/hostFolderRead'
import { getManifest } from './manifestStore'

interface Slot {
  listing?: Listing
  pending?: Promise<Listing>
}

const cache = new Map<string, Slot>()
const invalidated = shallowRef<(folder: string) => boolean>()
const MAX_FOLDERS = 24

async function fetchFolder(path: string, previous?: Listing): Promise<Listing> {
  const listing = await readHostFolder(path, previous)
  if (!listing.legacy) return listing
  const manifest = await getManifest()
  if (!manifest || manifest.truncated) throw new Error('Incomplete manifest')
  return { ...listing, entries: manifest.entries.filter((e) => isHostChild(path, e)) }
}

function slotFor(path: string) {
  const slot = cache.get(path) ?? shallowReactive<Slot>({})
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
  const trees = new Set(subtrees)
  const matches = (key: string) => {
    if (changed.has(key) || trees.has('/')) return true
    for (let part = key; part; part = part.slice(0, part.lastIndexOf('/'))) {
      if (trees.has(part)) return true
    }
    return false
  }
  invalidateFolderReads(matches)
  for (const key of cache.keys()) {
    if (matches(key)) cache.delete(key)
  }
  invalidated.value = matches
  invalidated.value = undefined
}

/** The path is absolute, with no trailing slash except for the root. */
export function useHostFolder(path: Readonly<Ref<string>>) {
  const current = shallowRef<Slot>(slotFor(path.value))
  const entries = computed<readonly ManifestEntry[]>(() => current.value.listing?.entries ?? [])
  const loading = ref(false)
  const failed = ref(false)
  const legacy = computed(() => current.value.listing?.legacy ?? false)
  let generation = 0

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
      await slot.pending
      if (request === generation) current.value = slot
    } catch {
      if (request === generation) failed.value = true
    } finally {
      if (request === generation) loading.value = false
    }
  }
  watch(
    path,
    (folder) => {
      current.value = slotFor(folder)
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
