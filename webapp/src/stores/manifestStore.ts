/**
 * Shared reactive manifest store with IndexedDB persistence, single-flight
 * deduplication, and stale-while-revalidate (SWR) background updates.
 *
 * Pages (Photos, Movies, Series, Files, Space, Podcasts) read the cached
 * snapshot immediately (0 ms on tab switch and reload) while a single
 * background request checks /api/manifest using ETag / If-None-Match.
 */
import { shallowRef } from 'vue'
import type { Manifest } from '../cardmode/scan'

const DB_NAME = 'fiio-disc-host-manifest'
const STORE_NAME = 'snapshots'
const KEY = 'current'
const STALE_MS = 12_000

interface StoredSnapshot {
  manifest: Manifest
  etag: string | null
  savedAt: number
}

export const manifestSnapshot = shallowRef<Manifest | null>(null)
export const manifestRefreshing = shallowRef(false)

let currentEtag: string | null = null
let lastFetchedAt = 0
let inflight: Promise<Manifest | null> | null = null
let idbLoaded = false
let idbPromise: Promise<void> | null = null

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function readIdb(): Promise<StoredSnapshot | null> {
  const db = await openDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      tx.oncomplete = tx.onabort = () => db.close()
      const req = tx.objectStore(STORE_NAME).get(KEY)
      req.onsuccess = () => resolve((req.result as StoredSnapshot | undefined) ?? null)
      req.onerror = () => resolve(null)
    } catch {
      db.close()
      resolve(null)
    }
  })
}

async function writeIdb(snap: StoredSnapshot): Promise<void> {
  const db = await openDb()
  if (!db) return
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put(snap, KEY)
      tx.oncomplete = tx.onabort = () => {
        db.close()
        resolve()
      }
    } catch {
      db.close()
      resolve()
    }
  })
}

function hydrateFromIdb(): Promise<void> {
  if (idbLoaded) return Promise.resolve()
  if (idbPromise) return idbPromise
  idbPromise = readIdb()
    .then((stored) => {
      if (
        stored &&
        Array.isArray(stored.manifest.entries) &&
        stored.manifest.entries.length &&
        !manifestSnapshot.value
      ) {
        manifestSnapshot.value = stored.manifest
        currentEtag = stored.etag ?? null
        lastFetchedAt = 0 // Always revalidate silently in background after reload.
      }
    })
    .finally(() => {
      idbLoaded = true
    })
  return idbPromise
}

async function fetchManifest(force: boolean): Promise<Manifest | null> {
  manifestRefreshing.value = true
  try {
    const headers: Record<string, string> = {}
    if (!force && currentEtag && manifestSnapshot.value) {
      headers['If-None-Match'] = currentEtag
    }
    const res = await fetch(force ? '/api/manifest?refresh=1' : '/api/manifest', {
      cache: force ? 'no-store' : 'no-cache',
      headers,
    })
    if (res.status === 304 && manifestSnapshot.value) {
      lastFetchedAt = Date.now()
      return manifestSnapshot.value
    }
    if (!res.ok) return force ? null : manifestSnapshot.value
    const next = (await res.json()) as Manifest
    const etag = res.headers.get('etag')
    currentEtag = etag
    lastFetchedAt = Date.now()
    manifestSnapshot.value = next
    void writeIdb({ manifest: next, etag, savedAt: lastFetchedAt })
    return next
  } catch {
    return force ? null : manifestSnapshot.value
  } finally {
    manifestRefreshing.value = false
    inflight = null
  }
}

/**
 * Returns the shared manifest snapshot immediately when cached, while
 * silently revalidating in the background if stale. Pass `force = true`
 * after mutations (upload/delete) to bypass ETag and rebuild on player.
 */
export async function getManifest(force = false): Promise<Manifest | null> {
  await hydrateFromIdb()

  if (!force && manifestSnapshot.value) {
    const stale = Date.now() - lastFetchedAt > STALE_MS
    if (stale && !inflight) {
      inflight = fetchManifest(false)
    }
    return manifestSnapshot.value
  }

  if (force && inflight) {
    // Wait for any in-flight request to settle, then force-refresh.
    await inflight.catch(() => null)
  }
  if (!inflight) {
    inflight = fetchManifest(force)
  }
  return inflight
}

/** Explicitly drops cached timestamp so the next call revalidates in background. */
export function markManifestStale(): void {
  lastFetchedAt = 0
}
