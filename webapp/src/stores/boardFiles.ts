import type { BoardStorage, CardInfo } from '../lib/boardStorage'
import { ref, shallowReactive } from 'vue'
import { saveBoardFile } from '../lib/boardDownload'
import { thumbnail } from '../lib/boardPreview'

type Channel = RTCDataChannel
type Attachment = {
  id: string
  name: string
  size: number
  source: Channel | null
  offline?: boolean
  needsPermission?: boolean
}
type Request = { source: Channel; id: string; finish: (bytes?: ArrayBuffer) => void }
const chunkSize = 60 * 1024
const valid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s)

export function useBoardFiles(peers: Set<Channel>, newId: () => string, storage: BoardStorage) {
  const files = shallowReactive(new Map<string, Attachment>())
  const local = new Map<string, File>()
  const handles = new Map<string, FileSystemFileHandle>()
  const previews = shallowReactive(new Map<string, string>())
  let queue = Promise.resolve()
  function sendPreview(peer: Channel, id: string) {
    const preview = previews.get(id)
    if (preview && peer.readyState === 'open') peer.send('file:' + JSON.stringify({ op: 'preview', id, preview }))
  }
  const pending = new Map<string, Request>()
  const serving = new Map<Channel, number>()
  const active = ref(''),
    progress = ref(0),
    error = ref(false)
  let controller: AbortController | undefined

  function announce(channel: Channel, f: Attachment, remove = false) {
    if (channel.readyState === 'open' && channel !== f.source)
      channel.send('file:' + JSON.stringify({ op: remove ? 'remove' : 'add', id: f.id, name: f.name, size: f.size }))
  }
  function publish(f: Attachment) {
    files.set(f.id, f)
    storage.write('card', f.id, { name: f.name, size: f.size, preview: previews.get(f.id) })
    if (!f.source && !f.offline) for (const peer of peers) announce(peer, f)
  }
  function restore(id: string, info: CardInfo) {
    files.set(id, { id, name: info.name, size: info.size, source: null, offline: true })
    if (info.preview) previews.set(id, info.preview)
  }
  function queuePreview(id: string, file: File) {
    if (previews.has(id)) return
    queue = queue
      .then(async () => {
        if (!local.has(id)) return
        const preview = await thumbnail(file)
        if (!preview || !local.has(id)) return
        previews.set(id, preview)
        storage.write('card', id, { name: file.name, size: file.size, preview })
        for (const peer of peers) sendPreview(peer, id)
      })
      .catch((err: unknown) => {
        console.warn('[board] preview failed', file.name, file.type, err)
      })
  }
  function attach(file: File, existing?: string, handle?: FileSystemFileHandle) {
    const id = existing ?? newId()
    local.set(id, file)
    if (handle) {
      handles.set(id, handle)
      storage.write('handle', id, handle)
    }
    const entry = { id, name: file.name, size: file.size, source: null }
    if (existing) files.set(id, entry)
    else publish(entry)
    queuePreview(id, file)
    return id
  }
  async function activateHandle(id: string, handle: FileSystemFileHandle) {
    const f = files.get(id)
    if (!f || f.source || handles.get(id) !== handle) return
    const file = await handle.getFile()
    if (!files.has(id) || handles.get(id) !== handle) return
    local.set(id, file)
    files.set(id, { ...f, name: file.name, size: file.size, offline: false, needsPermission: false })
    queuePreview(id, file)
  }
  async function restoreHandle(id: string, handle: FileSystemFileHandle) {
    const f = files.get(id)
    if (!f || f.source) return
    handles.set(id, handle)
    try {
      const permission =
        'queryPermission' in handle
          ? await (
              handle as FileSystemFileHandle & { queryPermission: (d: { mode: 'read' }) => Promise<PermissionState> }
            ).queryPermission({ mode: 'read' })
          : 'granted'
      if (permission === 'granted') {
        await activateHandle(id, handle)
      } else if (permission === 'prompt' && files.get(id) && handles.get(id) === handle) {
        files.set(id, { ...f, needsPermission: true })
      }
    } catch {
      return
    }
  }
  async function restoreAccess(id: string) {
    const handle = handles.get(id)
    const f = files.get(id)
    if (!handle || !f || f.source) return
    try {
      const permission =
        'requestPermission' in handle
          ? await (
              handle as FileSystemFileHandle & { requestPermission: (d: { mode: 'read' }) => Promise<PermissionState> }
            ).requestPermission({ mode: 'read' })
          : 'granted'
      if (permission === 'granted') {
        await activateHandle(id, handle)
      } else if (files.get(id) && handles.get(id) === handle) {
        files.set(id, { ...f, needsPermission: permission === 'prompt' })
      }
    } catch {
      return
    }
  }
  function remove(id: string) {
    const f = files.get(id)
    if (!f) return
    files.delete(id)
    previews.delete(id)
    local.delete(id)
    handles.delete(id)
    for (const req of pending.values()) if (req.id === id) req.finish()
    if (active.value === id) controller?.abort()
    if (!f.source && !f.offline) for (const peer of peers) announce(peer, f, true)
  }
  function disconnect(peer: Channel) {
    for (const f of files.values())
      if (f.source === peer) {
        files.set(f.id, { ...f, source: null, offline: true })
        for (const req of pending.values()) if (req.id === f.id) req.finish()
        if (active.value === f.id) controller?.abort()
      }
  }
  // Each reader pulls the next block only after consuming the previous one.

  async function read(f: Attachment, offset: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (files.get(f.id) !== f) throw Error()
    const end = Math.min(offset + chunkSize, f.size)
    const source = f.source
    if (!source) {
      const file = local.get(f.id)
      if (!file) throw Error()
      return file.slice(offset, end).arrayBuffer()
    }
    if (source.readyState !== 'open') throw Error()
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const token = newId()
      const cancel = () => finish()
      const timer = setTimeout(cancel, 30000)
      function finish(bytes?: ArrayBuffer) {
        pending.delete(token)
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (bytes?.byteLength === end - offset) resolve(bytes)
        else reject(Error())
      }
      pending.set(token, { source, id: f.id, finish })
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        source.send('file:' + JSON.stringify({ op: 'get', id: f.id, token, offset }))
      } catch {
        cancel()
      }
    })
  }
  async function serve(peer: Channel, f: Attachment, token: string, offset: number) {
    serving.set(peer, (serving.get(peer) ?? 0) + 1)
    const header = new TextEncoder().encode(token)
    try {
      const bytes = await read(f, offset)
      if (peer.readyState !== 'open' || files.get(f.id) !== f) return
      const packet = new Uint8Array(32 + bytes.byteLength)
      packet.set(header)
      packet.set(new Uint8Array(bytes), 32)
      peer.send(packet.buffer)
    } catch {
      if (peer.readyState === 'open') peer.send(header.buffer)
    } finally {
      const left = (serving.get(peer) ?? 1) - 1
      if (left) serving.set(peer, left)
      else serving.delete(peer)
    }
  }
  function message(peer: Channel, data: unknown) {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength >= 32 && data.byteLength <= 32 + chunkSize) {
        const req = pending.get(new TextDecoder().decode(data.slice(0, 32)))
        if (req?.source === peer) req.finish(data.slice(32))
      }
      return true
    }
    if (typeof data !== 'string' || !data.startsWith('file:')) return false
    if (data.length > 30000) return true
    try {
      const { op, id, name, size, offset, token, preview } = JSON.parse(data.slice(5)) as Record<string, unknown>
      if (!valid(id)) return true
      const f = files.get(id)
      if (
        op === 'preview' &&
        f?.source === peer &&
        typeof preview === 'string' &&
        preview.length <= 28000 &&
        !previews.has(id)
      ) {
        previews.set(id, preview)
        storage.write('card', id, { name: f.name, size: f.size, preview })
        return true
      }
      if (
        op === 'add' &&
        (!f || f.offline) &&
        typeof name === 'string' &&
        name.length > 0 &&
        name.length <= 512 &&
        typeof size === 'number' &&
        Number.isSafeInteger(size) &&
        size >= 0
      ) {
        publish({ id, name: name.replace(/[\\/]/g, '_'), size, source: peer })
      } else if (op === 'remove' && f?.source === peer) remove(id)
      else if (
        op === 'get' &&
        f &&
        !f.source &&
        !f.offline &&
        valid(token) &&
        typeof offset === 'number' &&
        Number.isSafeInteger(offset) &&
        offset >= 0 &&
        offset < f.size &&
        (serving.get(peer) ?? 0) < 1 &&
        peer.bufferedAmount < 1024 * 1024
      ) {
        void serve(peer, f, token, offset)
      }
    } catch {
      return true
    }
    return true
  }
  async function download(f: Attachment) {
    if (active.value) return
    active.value = f.id
    error.value = false
    progress.value = 0
    controller = new AbortController()
    const { signal } = controller
    try {
      await saveBoardFile(
        f.name,
        f.size,
        async (offset) => {
          const bytes = await read(f, offset, signal)
          progress.value = Math.floor((100 * (offset + bytes.byteLength)) / f.size)
          return bytes
        },
        signal,
      )
    } catch (e) {
      error.value = !signal.aborted && !(e instanceof DOMException && e.name === 'AbortError')
    } finally {
      active.value = ''
    }
  }
  return {
    files,
    previews,
    restore,
    restoreHandle,
    restoreAccess,
    attach,
    remove,
    active,
    progress,
    error,
    download,
    cancel: () => controller?.abort(),
    disconnect,
    message,
    sync(peer: Channel) {
      for (const f of files.values())
        if (!f.source && !f.offline) {
          announce(peer, f)
          sendPreview(peer, f.id)
        }
    },
  }
}
