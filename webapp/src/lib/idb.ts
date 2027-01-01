/**
 * A tiny IndexedDB key-value store for browser caches. Every call tolerates
 * unavailable storage (private windows, blocked site data): reads return
 * undefined and writes are dropped, and the app works without the cache.
 */
const DB = 'disc-player'
const STORE = 'cache'

let opening: Promise<IDBDatabase | null> | null = null

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(STORE)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return opening
}

export async function cacheGet<T>(key: string): Promise<T | undefined> {
  const db = await open()
  if (!db) return undefined
  return new Promise((resolve) => {
    try {
      const request = db.transaction(STORE).objectStore(STORE).get(key)
      request.onsuccess = () => resolve(request.result as T | undefined)
      request.onerror = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
}

/**
 * Writes a value and reports whether the transaction committed. Callers that
 * need to know whether data survived (CLAP pending changes) use this variant;
 * `cacheSet` keeps the forgiving fire-and-forget contract for other caches.
 */
export async function cacheSetChecked(key: string, value: unknown): Promise<boolean> {
  const db = await open()
  if (!db) return false
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const transaction = db.transaction(STORE, 'readwrite')
      transaction.objectStore(STORE).put(value, key)
      transaction.oncomplete = () => finish(true)
      transaction.onerror = () => finish(false)
      transaction.onabort = () => finish(false)
    } catch {
      finish(false)
    }
  })
}

export async function cacheSet(key: string, value: unknown): Promise<void> {
  await cacheSetChecked(key, value)
}

/** Deletes a key and reports whether the transaction committed. */
export async function cacheDeleteChecked(key: string): Promise<boolean> {
  const db = await open()
  if (!db) return false
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const transaction = db.transaction(STORE, 'readwrite')
      transaction.objectStore(STORE).delete(key)
      transaction.oncomplete = () => finish(true)
      transaction.onerror = () => finish(false)
      transaction.onabort = () => finish(false)
    } catch {
      finish(false)
    }
  })
}

export async function cacheDelete(key: string): Promise<void> {
  await cacheDeleteChecked(key)
}
