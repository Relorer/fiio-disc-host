// Prefer a writable file. On plain LAN HTTP stage Blob records in IndexedDB.
// Read back Blob handles, never concatenate the file's bytes in a JS buffer.
export async function saveBoardFile(
  name: string,
  size: number,
  next: (offset: number) => Promise<ArrayBuffer>,
  signal: AbortSignal,
) {
  const picker = (
    window as Window & { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle> }
  ).showSaveFilePicker
  if (picker) {
    const file = await picker.call(window, { suggestedName: name })
    signal.throwIfAborted()
    const stream = await file.createWritable()
    try {
      for (let offset = 0; offset < size;) {
        const chunk = await next(offset)
        await stream.write(chunk)
        offset += chunk.byteLength
      }
      signal.throwIfAborted()
      await stream.close()
    } catch (error) {
      await stream.abort().catch(() => undefined)
      throw error
    }
    return
  }
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('disc-board-downloads', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('blocks')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error ?? Error())
  })
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])
  function store(block?: Blob, index = 0) {
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction('blocks', 'readwrite')
      const table = tx.objectStore('blocks')
      if (block) table.put(block, [id, index])
      else table.delete(range)
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? Error())
    })
  }
  const discard = () => {
    void store().catch(() => undefined)
  }
  window.addEventListener('pagehide', discard)
  try {
    let index = 0
    for (let offset = 0; offset < size;) {
      const parts: ArrayBuffer[] = []
      const limit = Math.min(size, offset + 1024 * 1024)
      while (offset < limit) {
        const chunk = await next(offset)
        parts.push(chunk)
        offset += chunk.byteLength
      }
      await store(new Blob(parts), index++)
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
      const blocks: Blob[] = []
      const request = db.transaction('blocks').objectStore('blocks').openCursor(range)
      request.onerror = () => reject(request.error ?? Error())
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) {
          resolve(new Blob(blocks, { type: 'application/octet-stream' }))
          return
        }
        blocks.push(cursor.value as Blob)
        cursor.continue()
      }
    })
    signal.throwIfAborted()
    if (blob.size !== size) throw Error()
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
  } finally {
    try {
      await store()
    } finally {
      window.removeEventListener('pagehide', discard)
      db.close()
    }
  }
}
