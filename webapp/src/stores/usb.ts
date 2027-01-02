import { ref } from 'vue'
import { cardTransport } from '../gateway/address'

interface DiscDevice {
  productName: string
  serialNumber: string
  configuration?: {
    interfaces: {
      interfaceNumber: number
      alternate: { interfaceClass: number; endpoints: { direction: string; type: string; endpointNumber: number }[] }
    }[]
  }
  open(): Promise<void>
  close(): Promise<void>
  selectConfiguration(n: number): Promise<void>
  claimInterface(n: number): Promise<void>
  transferOut(n: number, data: Uint8Array): Promise<{ status: string; bytesWritten: number }>
  transferIn(n: number, size: number): Promise<{ status: string; data: DataView }>
}
interface Bus {
  getDevices(): Promise<DiscDevice[]>
  requestDevice(opts: { filters: { vendorId: number; productId: number; serialNumber: string }[] }): Promise<DiscDevice>
  addEventListener(event: string, listener: (e: { device: DiscDevice }) => void): void
}
const bus = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { usb?: Bus }).usb
export const usbState = ref<'off' | 'setup' | 'unsupported' | 'ready' | 'pairing' | 'connected' | 'error' | 'sending'>(
  'off',
)
export const usbLastError = ref('')
export const usbConnectError = ref(false)
function recordUsbError(stage: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err)
  usbLastError.value = `${stage}: ${msg}`
  console.error(`[USB] ${stage} failed:`, err)
}
const block = 16384
export const usbPayload = 16 * block - 16
const magic = 0x324f4946
const table = Uint32Array.from({ length: 256 }, (_, c) => {
  for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  return c
})
export function usbCRC(c: number, bytes: Uint8Array) {
  for (const byte of bytes) c = (table[(c ^ byte) & 255] ?? 0) ^ (c >>> 8)
  return c
}
export function usbFrame(op: number, pos: number, n: number, data?: Uint8Array) {
  const bytes = new Uint8Array(block * Math.ceil((16 + (data?.length ?? 0)) / block))
  const view = new DataView(bytes.buffer)
  ;[magic, op, pos, n].forEach((v, i) => view.setUint32(i * 4, v, true))
  if (data) bytes.set(data, 16)
  return bytes
}
let device: DiscDevice | undefined
let serial = ''
let proxyToken = ''
let heartbeat: ReturnType<typeof setInterval> | undefined
export const usbWebReady = ref(false)
export const usbWebError = ref(false)
let bridgeAttempt: AbortController | undefined
const bridgeProbe = '/api/shares?usb-check=1'
export const certificatePath = '/api/usb/certificate.cer'

let generation = 0
function releaseUsb() {
  generation++
  bridgeAttempt?.abort()
  bridgeAttempt = undefined
  clearInterval(heartbeat)
  proxyToken = ''
  usbWebReady.value = false
  usbWebError.value = false
  usbConnectError.value = false
  device = undefined
  openReadPath = ''
  openReadSize = 0
}

async function serveUsbRequest(
  port: MessagePort,
  request: { url: string; method: string; headers: [string, string][]; body: ArrayBuffer },
) {
  try {
    const url = new URL(request.url)
    const headers = new Headers(request.headers)
    const method = request.method
    if (url.origin !== location.origin) throw Error('Invalid origin')
    // The text editor needs the HTTP ETag for a conditional save. Raw USB
    // reads only expose bytes and are still used for streaming media.
    const response =
      method === 'GET' &&
      url.pathname.startsWith('/files/') &&
      !url.pathname.endsWith('/') &&
      headers.get('accept') !== 'text/plain'
        ? await readUSB(decodeURIComponent(url.pathname.slice(6)), headers.get('range'))
        : await fetchUSB(url, { method, headers, body: request.body.byteLength ? request.body : undefined })
    if (!response) throw Error('USB request failed')
    const body = method === 'HEAD' ? null : response.body
    const outgoing = new Headers(response.headers)
    outgoing.set('X-Disc-Transport', 'usb')
    port.postMessage({ body, status: response.status, headers: [...outgoing] }, body ? [body] : [])
  } catch {
    port.postMessage(null)
  } finally {
    port.close()
  }
}

function handleUsbRequest(event: MessageEvent) {
  const port = event.ports[0]
  if (!port || event.data !== 'disc-usb-request' || event.source !== navigator.serviceWorker.controller) return
  if (!isUsbConnected()) {
    port.postMessage('offline')
    return
  }
  port.onmessage = ({ data }: MessageEvent<Parameters<typeof serveUsbRequest>[1]>) => {
    const url = new URL(data.url)
    if (!usbWebReady.value && url.pathname + url.search !== bridgeProbe) {
      port.postMessage('offline')
      port.close()
      return
    }
    void serveUsbRequest(port, data)
  }
  port.postMessage('ready')
}

async function startUsbBridge(d: DiscDevice, signal: AbortSignal) {
  const sw = navigator.serviceWorker
  sw.addEventListener('message', handleUsbRequest)
  // An offline reload already has a controller. During upgrades wait for
  // the new shell to finish installing before allowing the radio to sleep.
  const entry = import.meta.url
  const installed =
    sw.controller &&
    typeof caches !== 'undefined' &&
    (await caches.keys()).some((name) => name.startsWith('disc-usb-shell-')) &&
    (await caches.match(entry))
  const previous = sw.controller
  const registration = installed ? undefined : await sw.register('/usb-worker.js')
  signal.throwIfAborted()
  if (!sw.controller || (sw.controller === previous && (registration?.installing || registration?.waiting))) {
    await new Promise<void>((resolve, reject) => {
      sw.addEventListener('controllerchange', () => resolve(), { once: true, signal })
      signal.addEventListener('abort', () => reject(new Error('USB worker activation timed out')), { once: true })
    })
  }
  if (device !== d) return
  const probe = await fetch(bridgeProbe, { cache: 'no-store', signal })
  if (!probe.ok || probe.headers.get('X-Disc-Transport') !== 'usb') throw Error('USB probe failed')
  signal.throwIfAborted()
  const pulse = () =>
    withUsbLock(async () => {
      if (device === d && !signal.aborted) await commandRaw(d, 9, 0, 0)
    })
  await pulse()
  if (device !== d || signal.aborted) return
  usbWebReady.value = true
  usbWebError.value = false
  usbConnectError.value = false
  usbLastError.value = ''
  clearInterval(heartbeat)
  let checking = false
  const timer = setInterval(() => {
    if (device !== d || heartbeat !== timer) clearInterval(timer)
    else if (!checking) {
      checking = true
      void pulse()
        .catch((error: unknown) => recoverUsb(d, 'heartbeat', error))
        .finally(() => {
          checking = false
        })
    }
  }, 20000)
  heartbeat = timer
}

export async function connectUsbWeb(): Promise<void> {
  const d = device
  if (!d || usbState.value !== 'connected' || usbWebReady.value || bridgeAttempt) return
  const controller = new AbortController()
  bridgeAttempt = controller
  usbWebError.value = false
  usbConnectError.value = false
  usbLastError.value = ''
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    await Promise.race([
      startUsbBridge(d, controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('USB web connection timed out')), {
          once: true,
        })
      }),
    ])
  } catch (err) {
    if (device === d && bridgeAttempt === controller) {
      recordUsbError('web', err)
      usbWebError.value = true
      usbConnectError.value = true
    }
  } finally {
    clearTimeout(timer)
    if (bridgeAttempt === controller) bridgeAttempt = undefined
  }
}

let epOut = 0,
  epIn = 0
let listening = false
let openReadPath = ''
let openReadSize = 0
let usbQueue: Promise<void> = Promise.resolve()

function withUsbLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = usbQueue.then(fn, fn)
  usbQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

async function commandRaw(d: DiscDevice, op: number, pos: number, n: number, data?: Uint8Array): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const exchange = async () => {
    const bytes = usbFrame(op, pos, n, data)
    const w = await d.transferOut(epOut, bytes)
    if (w.status !== 'ok' || w.bytesWritten !== bytes.length) throw Error('USB OUT')
    const r = await d.transferIn(epIn, 16)
    const u = (i: number) => r.data.getUint32(i * 4, true)
    if (r.status !== 'ok' || r.data.byteLength !== 16 || u(0) !== magic || u(3) !== op) throw Error('USB ACK')
    if (u(1) !== 0) {
      // Receiver status 6 means the session was lost, even on file open.
      if (u(1) === 6) throw Error('USB session lost')
      if (op === 5) return -1
      if (op === 8) return 0
      throw Error('USB ACK')
    }
    return u(2)
  }
  try {
    return await Promise.race([
      exchange(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('USB timeout')), 30000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function command(d: DiscDevice, op: number, pos: number, n: number, data?: Uint8Array) {
  const got = await commandRaw(d, op, pos, n, data)
  const expected = op === 3 ? (pos + n) >>> 0 : op === 4 ? pos >>> 0 : 0
  if (got !== expected) throw Error('USB ACK')
}

async function readChunk(d: DiscDevice, offset: number, want: number): Promise<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const exchange = async () => {
    const got = await commandRaw(d, 6, offset, want)
    if (got > want) throw Error('USB READ length')
    if (got === 0) return new Uint8Array(0)
    const out = new Uint8Array(got)
    let pos = 0
    while (pos < got) {
      const r = await d.transferIn(epIn, got - pos)
      if (r.status !== 'ok' || r.data.byteLength === 0) throw Error('USB IN')
      out.set(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength), pos)
      pos += r.data.byteLength
    }
    return out
  }
  try {
    return await Promise.race([
      exchange(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('USB timeout')), 30000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function isUsbConnected(): boolean {
  return Boolean((usbState.value === 'connected' || usbState.value === 'sending') && device)
}

function decodeChunkedBody(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = []
  let total = 0
  let pos = 0
  const dec = new TextDecoder()
  while (pos < bytes.length) {
    let end = -1
    for (let i = pos; i + 1 < bytes.length; i++) {
      if (bytes[i] === 13 && bytes[i + 1] === 10) {
        end = i
        break
      }
    }
    if (end < 0) break
    const sizeLine = dec.decode(bytes.subarray(pos, end)).split(';')[0]?.trim() ?? ''
    const size = parseInt(sizeLine, 16)
    if (!Number.isFinite(size) || size <= 0) break
    const start = end + 2
    if (start + size > bytes.length) break
    const chunk = bytes.subarray(start, start + size)
    parts.push(chunk)
    total += chunk.byteLength
    pos = start + size + 2
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function parseHttpResponse(raw: Uint8Array): Response | null {
  let headerEnd = -1
  for (let i = 0; i + 3 < raw.length; i++) {
    if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) {
      headerEnd = i
      break
    }
  }
  if (headerEnd < 0) return null
  const headerText = new TextDecoder().decode(raw.subarray(0, headerEnd))
  const lines = headerText.split('\r\n')
  const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(lines[0] ?? '')
  if (!statusMatch) return null
  const status = Number(statusMatch[1])
  const headers = new Headers()
  let isChunked = false
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const k = line.slice(0, colon).trim()
    const v = line.slice(colon + 1).trim()
    if (k.toLowerCase() === 'transfer-encoding' && v.toLowerCase().includes('chunked')) isChunked = true
    else if (k.toLowerCase() !== 'content-length') headers.append(k, v)
  }
  if (status === 204 || status === 304) return new Response(null, { status, headers })
  const rawBody = raw.subarray(headerEnd + 4)
  const body = isChunked ? decodeChunkedBody(rawBody) : rawBody
  return new Response(body as unknown as BodyInit, { status, headers })
}

export async function fetchUSB(input: RequestInfo | URL, init?: RequestInit): Promise<Response | null> {
  if (!isUsbConnected()) return null
  const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : input
  const baseOrigin = typeof location !== 'undefined' ? location.origin : 'https://fiio-host.local'
  let url: URL
  try {
    url = new URL(rawUrl, baseOrigin)
  } catch {
    return null
  }
  if (url.origin !== baseOrigin) return null
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  if (url.pathname.startsWith('/api/usb') && !(url.pathname === certificatePath && method === 'GET')) return null
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v))

  let bodyBytes: Uint8Array = new Uint8Array(0)
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') bodyBytes = new TextEncoder().encode(init.body)
    else if (init.body instanceof Uint8Array) bodyBytes = new Uint8Array(init.body)
    else if (init.body instanceof ArrayBuffer) bodyBytes = new Uint8Array(init.body)
    else if (init.body instanceof Blob) bodyBytes = new Uint8Array(await init.body.arrayBuffer())
    else return null
  }
  headers.set('X-Disc-USB', proxyToken)
  headers.delete('accept-encoding')

  const path = url.pathname + url.search
  const host = url.pathname === certificatePath ? url.hostname : '127.0.0.1'
  let reqHead = `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n`
  headers.forEach((v, k) => {
    const lk = k.toLowerCase()
    if (lk === 'host' || lk === 'connection' || lk === 'content-length') return
    reqHead += `${k}: ${v}\r\n`
  })
  if (bodyBytes.byteLength > 0 || method === 'PUT' || method === 'POST')
    reqHead += `Content-Length: ${bodyBytes.byteLength}\r\n`
  reqHead += '\r\n'
  const headBytes = new TextEncoder().encode(reqHead)
  if (headBytes.byteLength + bodyBytes.byteLength > 17 * 1024 * 1024) return null

  const reqBytes = new Uint8Array(headBytes.byteLength + bodyBytes.byteLength)
  reqBytes.set(headBytes, 0)
  if (bodyBytes.byteLength > 0) reqBytes.set(bodyBytes, headBytes.byteLength)

  return withUsbLock(async () => {
    const d = device
    if (!d || (usbState.value !== 'connected' && usbState.value !== 'sending')) return null
    try {
      let sent = 0
      while (reqBytes.length - sent > usbPayload) {
        const prefix = reqBytes.subarray(sent, sent + usbPayload)
        const accepted = await commandRaw(d, 10, sent, prefix.length, prefix)
        sent += prefix.length
        if (accepted !== sent) throw Error('USB request offset')
      }
      const tail = reqBytes.subarray(sent)
      const respLen = await commandRaw(d, 8, reqBytes.byteLength, tail.byteLength, tail)
      if (respLen === 0) return null
      const out = new Uint8Array(respLen)
      let pos = 0
      while (pos < respLen) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const r = await Promise.race([
          d.transferIn(epIn, Math.min(block, respLen - pos)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error('USB proxy timeout')), 30000)
          }),
        ]).finally(() => clearTimeout(timer))
        if (r.status !== 'ok' || r.data.byteLength === 0) throw Error('USB PROXY IN')
        out.set(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength), pos)
        pos += r.data.byteLength
      }
      return parseHttpResponse(out)
    } catch (err) {
      await recoverUsb(d, 'proxy', err)
      return null
    }
  })
}
type UsbStatus = { enabled: boolean; serial: string; token: string }
const sessionKey = 'disc-usb-session'
function savedSession(): UsbStatus | undefined {
  try {
    if (location.protocol !== 'https:') return
    const info = JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null') as UsbStatus | null
    if (
      info?.enabled === true &&
      typeof info.serial === 'string' &&
      info.serial &&
      typeof info.token === 'string' &&
      /^[A-F0-9]{64}$/.test(info.token)
    )
      return info
  } catch {
    /* Storage may be disabled. */
  }
}
function saveSession(info?: UsbStatus) {
  try {
    if (info) sessionStorage.setItem(sessionKey, JSON.stringify(info))
    else sessionStorage.removeItem(sessionKey)
  } catch {
    /* Online pairing still works. */
  }
}
export async function resumeUSB() {
  if (bus && savedSession()) await initUSB()
}
async function status(): Promise<UsbStatus> {
  const saved = savedSession()
  let response: Response
  try {
    response = await fetch('/api/usb', { cache: 'no-store', signal: AbortSignal.timeout(saved ? 1800 : 5000) })
  } catch (error) {
    if (saved) return saved
    throw error
  }
  saveSession()
  if (!response.ok) throw Error('USB unavailable')
  return (await response.json()) as UsbStatus
}
// A failed transfer can leave a late ACK in the bulk endpoint. Drop this
// session before opening a new one. Never replay the failed request.
async function recoverUsb(d: DiscDevice, stage: string, error: unknown) {
  if (device !== d) return
  const restore = usbWebReady.value
  const info = { enabled: true, serial, token: proxyToken }
  recordUsbError(stage, error)
  releaseUsb()
  const closed = generation
  usbState.value = 'error'
  await d.close().catch(() => {})
  if (!restore || !bus) return
  // Return the USB lock before pairing, since the bridge probe needs it.
  const reconnect = async () => {
    let expected = closed
    for (const delay of [500, 800, 1500]) {
      await new Promise((resolve) => setTimeout(resolve, delay))
      const devices = await bus.getDevices().catch(() => [])
      if (expected !== generation || device || usbState.value !== 'error') return
      const match = devices.find((item) => item.serialNumber === info.serial && item.productName === d.productName)
      if (!match) continue
      await pair(match, info)
      if (isUsbConnected() || generation !== expected + 1) return
      expected = generation
    }
  }
  void reconnect()
}

async function pair(d: DiscDevice, initial?: UsbStatus) {
  if (device || d.serialNumber !== serial || d.productName !== 'Disc Host USB') return
  device = d
  usbConnectError.value = false
  usbState.value = 'pairing'
  try {
    const info = initial ?? (await status())
    if (!info.enabled || info.serial !== serial || !info.token.match(/^[A-F0-9]{64}$/)) throw Error('USB disabled')
    await d.open()
    if (!d.configuration) await d.selectConfiguration(1)
    const iface = d.configuration?.interfaces.find((i) => i.alternate.interfaceClass === 255)
    if (!iface) throw Error('USB interface')
    await d.claimInterface(iface.interfaceNumber)
    const endpoint = (dir: string) => {
      const match = iface.alternate.endpoints.find((e) => e.direction === dir && e.type === 'bulk')
      if (!match) throw Error('USB bulk endpoint')
      return match.endpointNumber
    }
    epIn = endpoint('in')
    epOut = endpoint('out')
    openReadPath = ''
    openReadSize = 0
    await command(d, 1, 0, 64, new TextEncoder().encode(info.token))
    if (device === d) {
      proxyToken = info.token
      saveSession(info)
      usbLastError.value = ''
      usbConnectError.value = false
      usbWebReady.value = false
      usbWebError.value = false
      usbState.value = 'connected'
      if ('serviceWorker' in navigator) await connectUsbWeb()
      else usbWebError.value = true
    }
  } catch (err) {
    if (device === d) {
      recordUsbError('pair', err)
      releaseUsb()
      usbConnectError.value = true
      usbState.value = 'error'
    }
    await d.close().catch(() => {})
  }
}
export async function connectUSB() {
  if (!bus || !serial || device) return
  try {
    const d = await bus.requestDevice({ filters: [{ vendorId: 0x1d6b, productId: 0x0105, serialNumber: serial }] })
    await pair(d)
  } catch {
    if (!isUsbConnected() && usbState.value !== 'pairing') usbState.value = 'ready'
  }
}
export async function initUSB() {
  if (!cardTransport() || listening) return
  // Capture the incoming address before awaiting the status probe: the SPA
  // router may rewrite an unknown hash route (to Home) while the request is
  // in flight, and the HTTPS redirect must still keep the incoming path, query
  // and hash.
  const incoming = new URL(location.href || location.origin)
  try {
    const info = await status()
    if (!info.enabled) return
    if (location.protocol === 'http:') {
      // Keep the Vite session on its own origin when proxying the Host.
      if (import.meta.env.DEV) return
      if (new URLSearchParams(location.search).get('setup') === 'cert') {
        usbState.value = 'setup'
        return
      }
      try {
        const { syncPrefsBeforeRedirect } = await import('./hostState')
        await syncPrefsBeforeRedirect()
      } catch {
        // Proceed with redirect even if flushing preferences fails.
      }
      const target = new URL(incoming.href)
      target.protocol = 'https:'
      target.port = ''
      location.replace(target.href)
      return
    }
    if (!bus || !window.isSecureContext) {
      usbState.value = 'unsupported'
      return
    }
    serial = info.serial
    usbState.value = 'ready'
    listening = true
    bus.addEventListener('connect', (e) => void pair(e.device))
    bus.addEventListener('disconnect', (e) => {
      if (e.device === device) {
        saveSession()
        releaseUsb()
        usbLastError.value = ''
        usbState.value = 'ready'
      }
    })
    for (const d of await bus.getDevices()) await pair(d, info)
  } catch {
    usbState.value = 'off'
  }
}
function guessContentType(path: string): string {
  const lower = path.toLowerCase()
  if (lower.endsWith('.flac')) return 'audio/flac'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4'
  if (lower.endsWith('.aac')) return 'audio/aac'
  if (lower.endsWith('.ogg') || lower.endsWith('.oga')) return 'audio/ogg'
  if (lower.endsWith('.opus')) return 'audio/opus'
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.lrc') || lower.endsWith('.txt')) return 'text/plain; charset=utf-8'
  return 'application/octet-stream'
}

function parseRange(range: string | null, total: number): { start: number; end: number } | null {
  if (!range || !range.startsWith('bytes=')) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return null
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    const start = Math.max(0, total - suffix)
    return { start, end: total - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd === '' ? total - 1 : Math.min(total - 1, Number(rawEnd))
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) return null
  return { start, end }
}

// Read a file or byte range over USB when paired; returns null to allow HTTP fallback.
export async function readUSB(
  path: string,
  range: string | null = null,
  signal?: AbortSignal,
): Promise<Response | null> {
  if (!isUsbConnected() || /^\/apps\//i.test(path) || path.includes('/.') || path.includes('//')) return null
  const audio = !signal && usbWebReady.value && guessContentType(path).startsWith('audio/')
  const token = proxyToken
  let session = generation
  const name = new TextEncoder().encode(path)
  if (!name.length || name.length >= 4096) return null
  return withUsbLock(async () => {
    const d = device
    signal?.throwIfAborted()
    if (!d || session !== generation || !isUsbConnected()) return null
    try {
      if (openReadPath !== path) {
        openReadSize = await commandRaw(d, 5, 0, name.length, name)
        if (openReadSize < 0) {
          openReadPath = ''
          return new Response(null, { status: 404 })
        }
        openReadPath = path
      }
      const total = openReadSize
      const parsed = parseRange(range, total)
      const start = parsed ? parsed.start : 0
      const end = parsed ? parsed.end : Math.max(0, total - 1)
      const length = total === 0 ? 0 : end - start + 1
      if (range && !parsed)
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + String(total) } })
      // Release the device between chunks so playback does not block the rest of the UI.
      let pos = 0
      let source = d
      let cancelled = false
      let retried = false
      const nextChunk = () =>
        withUsbLock(async () => {
          signal?.throwIfAborted()
          if (cancelled) return null
          if (device !== source || session !== generation) throw Error('USB disconnected')
          try {
            if (openReadPath !== path) {
              openReadPath = ''
              openReadSize = await commandRaw(source, 5, 0, name.length, name)
              if (openReadSize !== total) return null
              openReadPath = path
            }
            return await readChunk(source, start + pos, Math.min(block, length - pos))
          } catch (error) {
            await recoverUsb(source, 'read', error)
            throw error
          }
        })
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true
        },
        async pull(controller) {
          if (pos === length) {
            controller.close()
            return
          }
          let chunk: Uint8Array | null
          try {
            chunk = await nextChunk()
          } catch (error) {
            // Keep the browser's audio range alive while the receiver re-pairs.
            // Never hold the USB lock while waiting for the bridge probe.
            if (!audio || retried) throw error
            retried = true
            for (let i = 0; i < 50 && !cancelled && !usbWebReady.value; i++)
              await new Promise((resolve) => setTimeout(resolve, 100))
            if (cancelled) return
            if (!usbWebReady.value || !device || proxyToken !== token) throw error
            source = device
            session = generation
            chunk = await nextChunk()
          }
          if (cancelled) return
          if (!chunk) throw Error('USB file changed')
          if (!chunk.byteLength) throw Error('USB short read')
          pos += chunk.byteLength
          controller.enqueue(chunk)
        },
      })
      const headers: Record<string, string> = {
        'Content-Type': guessContentType(path),
        'Content-Length': String(length),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      }
      if (parsed) {
        headers['Content-Range'] = `bytes ${start}-${start + length - 1}/${total}`
        return new Response(body, { status: 206, headers })
      }
      return new Response(body, { status: 200, headers })
    } catch (err) {
      await recoverUsb(d, 'read', err)
      return null
    }
  })
}

export function usbFallbackReason(path: string, file: File): string | null {
  if (!device) return 'no-device'
  if (usbState.value !== 'connected' && usbState.value !== 'sending') return `state:${usbState.value}`
  if (!file.size) return 'empty-file'
  if (file.size > Number.MAX_SAFE_INTEGER) return 'file-too-large'
  if (/^\/apps\//i.test(path)) return 'apps-path'
  if (path.includes('/.')) return 'hidden-path'
  if (new TextEncoder().encode(path).length >= 4096) return 'path-too-long'
  return null
}

// null allows HTTP only before any USB mutation. Never replay a lost ACK.
export async function uploadUSB(
  path: string,
  file: File,
  progress: (n: number) => void,
  signal?: AbortSignal,
): Promise<boolean | null> {
  if (signal?.aborted) return false
  const reason = usbFallbackReason(path, file)
  if (reason) {
    if (usbState.value === 'connected' || usbState.value === 'sending') {
      console.warn('[USB] upload fallback to Wi-Fi:', reason, path)
    }
    return null
  }
  const name = new TextEncoder().encode(path)
  return withUsbLock(async () => {
    if (signal?.aborted) return false
    const d = device
    if (!d || (usbState.value !== 'connected' && usbState.value !== 'sending')) return null
    usbState.value = 'sending'
    try {
      if (file.size <= 0xffffffff) {
        await command(d, 2, file.size, name.length, name)
      } else {
        const startData = new Uint8Array(8 + name.length)
        const view = new DataView(startData.buffer)
        view.setUint32(0, file.size >>> 0, true)
        view.setUint32(4, Math.floor(file.size / 0x100000000) >>> 0, true)
        startData.set(name, 8)
        await command(d, 7, 0, name.length, startData)
      }
      let crc = -1,
        pos = 0
      const batchSize = 16 * usbPayload
      while (pos < file.size) {
        if (signal?.aborted) throw Error('Cancelled')
        const batch = new Uint8Array(await file.slice(pos, pos + batchSize).arrayBuffer())
        if (!batch.length) throw Error('Empty read')
        for (let off = 0; off < batch.length; off += usbPayload) {
          if (signal?.aborted) throw Error('Cancelled')
          const chunk = batch.subarray(off, Math.min(off + usbPayload, batch.length))
          crc = usbCRC(crc, chunk)
          await command(d, 3, pos >>> 0, chunk.length, chunk)
          pos += chunk.length
          progress(pos)
        }
      }
      if (signal?.aborted) throw Error('Cancelled')
      await command(d, 4, pos >>> 0, ~crc)
      if (openReadPath === path) openReadPath = ''
      if (device === d) usbState.value = 'connected'
      return true
    } catch (err) {
      if (device === d) {
        if (!signal?.aborted) recordUsbError('upload', err)
        releaseUsb()
        usbState.value = signal?.aborted ? 'ready' : 'error'
      }
      await d.close().catch(() => {})
      return false
    }
  })
}
