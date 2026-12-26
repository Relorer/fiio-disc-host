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
let epOut = 0,
  epIn = 0
let listening = false
async function command(d: DiscDevice, op: number, pos: number, n: number, data?: Uint8Array) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const exchange = async () => {
    const bytes = usbFrame(op, pos, n, data)
    const w = await d.transferOut(epOut, bytes)
    if (w.status !== 'ok' || w.bytesWritten !== bytes.length) throw Error('USB OUT')
    const r = await d.transferIn(epIn, 16)
    const u = (i: number) => r.data.getUint32(i * 4, true)
    const expected = op === 3 ? pos + n : op === 4 ? pos : 0
    if (
      r.status !== 'ok' ||
      r.data.byteLength !== 16 ||
      u(0) !== magic ||
      u(1) !== 0 ||
      u(2) !== expected ||
      u(3) !== op
    )
      throw Error('USB ACK')
  }
  try {
    await Promise.race([
      exchange(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('USB timeout')), 30000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
async function status() {
  const response = await fetch('/api/usb', { cache: 'no-store' })
  if (!response.ok) throw Error('USB unavailable')
  return (await response.json()) as { enabled: boolean; serial: string; token: string }
}
async function pair(d: DiscDevice) {
  if (device || d.serialNumber !== serial || d.productName !== 'Disc Host USB') return
  device = d
  usbState.value = 'pairing'
  try {
    const info = await status()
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
    await command(d, 1, 0, 64, new TextEncoder().encode(info.token))
    if (device === d) usbState.value = 'connected'
  } catch {
    if (device === d) {
      device = undefined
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
    usbState.value = 'ready'
  }
}
export async function initUSB() {
  if (!cardTransport() || listening) return
  try {
    const info = await status()
    if (!info.enabled) return
    if (location.protocol === 'http:') {
      if (new URLSearchParams(location.search).get('setup') === 'cert') {
        usbState.value = 'setup'
        return
      }
      const target = new URL('https://fiio-host.local/')
      target.pathname = location.pathname
      target.search = location.search
      target.hash = location.hash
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
        device = undefined
        usbState.value = 'ready'
      }
    })
    for (const d of await bus.getDevices()) await pair(d)
  } catch {
    usbState.value = 'off'
  }
}
// null allows HTTP only before any USB mutation. Never replay a lost ACK.
export async function uploadUSB(path: string, file: File, progress: (n: number) => void): Promise<boolean | null> {
  const d = device
  if (
    !d ||
    usbState.value !== 'connected' ||
    !file.size ||
    file.size > 0x7fffffff ||
    /^\/apps\//i.test(path) ||
    path.includes('/.')
  )
    return null
  const name = new TextEncoder().encode(path)
  if (name.length >= 4096) return null
  usbState.value = 'sending'
  try {
    await command(d, 2, file.size, name.length, name)
    let crc = -1,
      pos = 0
    while (pos < file.size) {
      const chunk = new Uint8Array(await file.slice(pos, pos + usbPayload).arrayBuffer())
      if (!chunk.length) throw Error('Empty read')
      crc = usbCRC(crc, chunk)
      await command(d, 3, pos, chunk.length, chunk)
      pos += chunk.length
      progress(pos)
    }
    await command(d, 4, pos, ~crc)
    if (device === d) usbState.value = 'connected'
    return true
  } catch {
    if (device === d) {
      device = undefined
      usbState.value = 'error'
    }
    await d.close().catch(() => {})
    return false
  }
}
