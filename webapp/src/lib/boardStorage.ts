import { ref } from 'vue'

type RecordType = 'object' | 'card' | 'file' | 'handle'
type Stored = { kind: RecordType; id: string; value: unknown }
export type CardInfo = { name: string; size: number; preview?: string }
export function boardStorage(board: string) {
  const failed = ref(false)
  let db: IDBDatabase | undefined
  function write(kind: RecordType, id: string, value: unknown, deleted = false) {
    if (!db) return
    try {
      const tx = db.transaction('data', 'readwrite')
      tx.onabort = () => {
        failed.value = true
      }
      const store = tx.objectStore('data')
      const key = [board, kind, id]
      store.put({ kind, id, value }, key)
      if (deleted) {
        store.delete([board, 'card', id])
        store.delete([board, 'file', id])
        store.delete([board, 'handle', id])
      }
      // Start committing now, even if navigation interrupts the next event loop turn.
      if ('commit' in tx) tx.commit()
    } catch {
      failed.value = true
    }
  }
  async function load() {
    try {
      db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('disc-board', 1)
        request.onupgradeneeded = () => request.result.createObjectStore('data')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? Error())
      })
      const store = db.transaction('data').objectStore('data')
      return await new Promise<Stored[]>((resolve, reject) => {
        const request = store.getAll(IDBKeyRange.bound([board], [board, []]))
        request.onsuccess = () => resolve(request.result as Stored[])
        request.onerror = () => reject(request.error ?? Error())
      })
    } catch {
      failed.value = true
      return []
    }
  }
  return { failed, load, write }
}
export type BoardStorage = ReturnType<typeof boardStorage>
