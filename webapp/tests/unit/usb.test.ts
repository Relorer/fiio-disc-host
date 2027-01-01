import { expect, it, vi } from 'vitest'

vi.mock('../../src/gateway/address', () => ({ cardTransport: () => ({}) }))

it('uploads aligned USB batches, checks ACKs and does not replay a failed transfer', async () => {
  const events = new Map<string, (e: unknown) => void>()
  const blocks: Uint8Array[] = []
  let fail = false
  const device = {
    serialNumber: '123',
    productName: 'Disc Host USB',
    configuration: {
      interfaces: [
        {
          interfaceNumber: 0,
          alternate: {
            interfaceClass: 255,
            endpoints: [
              { endpointNumber: 1, direction: 'out', type: 'bulk' },
              { endpointNumber: 2, direction: 'in', type: 'bulk' },
            ],
          },
        },
      ],
    },
    open: vi.fn(),
    close: vi.fn(async () => {}),
    claimInterface: vi.fn(),
    transferOut: vi.fn((_ep, bytes: Uint8Array) => {
      blocks.push(bytes)
      return { status: 'ok', bytesWritten: bytes.length }
    }),
    transferIn: vi.fn(() => {
      const last = blocks.at(-1)
      if (!last) throw Error('missing packet')
      const view = new DataView(last.buffer)
      const op = view.getUint32(4, true),
        pos = view.getUint32(8, true),
        length = view.getUint32(12, true)
      const end = op === 3 ? pos + length : op === 4 ? pos : 0
      return { status: 'ok', data: new DataView(new Uint32Array([0x324f4946, fail ? 4 : 0, end, op]).buffer) }
    }),
  }
  vi.stubGlobal('navigator', {
    usb: {
      getDevices: () => Promise.resolve([device]),
      addEventListener: (name: string, fn: (e: unknown) => void) => events.set(name, fn),
    },
  })
  vi.stubGlobal('fetch', () =>
    Promise.resolve({
      ok: true,
      json: () => ({ enabled: true, serial: '123', token: 'A'.repeat(64) }),
    }),
  )
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://fiio-host.local' })
  const session = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => session.get(key),
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key),
  })
  vi.stubGlobal('window', { isSecureContext: true })
  try {
    const { uploadUSB, initUSB, usbState, usbCRC, usbPayload, usbWebError, usbWebReady, connectUsbWeb } =
      await import('../../src/stores/usb')
    const file = new File([new Uint8Array(usbPayload + 100)], 'Music.flac')
    expect(await uploadUSB('/Music/a', file, vi.fn())).toBeNull()
    await initUSB()
    expect(usbState.value).toBe('connected')
    expect(~usbCRC(-1, new TextEncoder().encode('123456789')) >>> 0).toBe(0xcbf43926)
    expect(await uploadUSB('/Music/a', file, vi.fn())).toBe(true)
    expect(blocks.map((b) => b.byteLength)).toEqual([16384, 16384, 262144, 16384, 16384])
    fail = true
    expect(await uploadUSB('/Music/a', file, vi.fn())).toBe(false)
    expect(await uploadUSB('/Music/a', file, vi.fn())).toBeNull()
    expect(blocks.length).toBe(6)
    fail = false
    events.get('connect')?.({ device })
    await vi.waitFor(() => expect(usbState.value).toBe('connected'))
    events.get('disconnect')?.({ device })
    expect(usbState.value).toBe('ready')

    // A worker registration failure must leave the paired bulk endpoints usable.
    const register = vi.fn().mockRejectedValueOnce(new Error('worker registration failed')).mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        addEventListener: (name: string, handler: (e: unknown) => void) => events.set(name, handler),
        register,
        controller: {},
      },
    })
    events.get('connect')?.({ device })
    await vi.waitFor(() => expect(usbWebError.value).toBe(true))
    expect(usbState.value).toBe('connected')
    expect(usbWebReady.value).toBe(false)
    expect(await uploadUSB('/Music/a', file, vi.fn())).toBe(true)

    const { fetchUSB, readUSB, certificatePath } = await import('../../src/stores/usb')
    expect(await fetchUSB('/api/usb')).toBeNull()
    expect(await fetchUSB(certificatePath, { method: 'PUT' })).toBeNull()
    expect(await fetchUSB('https://other.invalid' + certificatePath)).toBeNull()
    function ack(op: number, size: number) {
      return { status: 'ok', data: new DataView(new Uint32Array([0x324f4946, 0, size, op]).buffer) }
    }
    const reply = new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Type: application/pkix-cert\r\n\r\nDER')
    device.transferIn
      .mockReturnValueOnce(ack(8, reply.length))
      .mockReturnValueOnce({ status: 'ok', data: new DataView(reply.buffer) })
    vi.stubGlobal('location', { protocol: 'https:', origin: 'https://192.0.2.10' })
    expect(await (await fetchUSB(certificatePath))?.text()).toBe('DER')
    expect(new TextDecoder().decode(blocks.at(-1)?.slice(16))).toContain('Host: 192.0.2.10')
    vi.stubGlobal('location', { protocol: 'https:', origin: 'https://fiio-host.local' })
    expect(new TextDecoder().decode(blocks.at(-1)?.slice(16))).toContain('GET /api/usb/certificate.cer HTTP/1.1')
    device.transferIn
      .mockReturnValueOnce(ack(5, 3))
      .mockReturnValueOnce(ack(6, 3))
      .mockReturnValueOnce({ status: 'ok', data: new DataView(new Uint8Array([97, 98, 99]).buffer) })
    expect(await (await readUSB('/Music/a'))?.text()).toBe('abc')

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { headers: { 'X-Disc-Transport': 'usb' } }))),
    )
    await connectUsbWeb()
    expect(usbWebReady.value).toBe(true)
    expect((await import('../../src/stores/usb')).usbLastError.value).toBe('')
    expect(usbWebError.value).toBe(false)
    expect(register).toHaveBeenCalledTimes(2)
    // Text editing must receive the validator from the same HTTP read as
    // the bytes. A separate metadata request can race another editor.
    const textReply = new TextEncoder().encode('HTTP/1.1 200 OK\r\nETag: "edit-1"\r\n\r\nhello')
    device.transferIn
      .mockReturnValueOnce(ack(8, textReply.length))
      .mockReturnValueOnce({ status: 'ok', data: new DataView(textReply.buffer) })
    const port = {
      onmessage: undefined as ((event: unknown) => void) | undefined,
      postMessage: vi.fn(),
      close: vi.fn(),
    }
    events.get('message')?.({ data: 'disc-usb-request', ports: [port], source: navigator.serviceWorker.controller })
    expect(port.postMessage).toHaveBeenCalledWith('ready')
    port.onmessage?.({
      data: {
        url: location.origin + '/files/notes.txt',
        method: 'GET',
        headers: [['accept', 'text/plain']],
        body: new ArrayBuffer(0),
      },
    })
    await vi.waitFor(() => expect(port.close).toHaveBeenCalled())
    const response = port.postMessage.mock.calls.at(-1)?.[0] as { status: number; headers: string[][] }
    expect(response.status).toBe(200)
    expect(response.headers).toContainEqual(['etag', '"edit-1"'])
    // A failed bulk IN mid-stream must recover the same authorized device
    // without an unplug, a device chooser, or replaying the interrupted read.
    device.open.mockClear()
    device.transferIn.mockReturnValueOnce(ack(5, 3)).mockRejectedValueOnce(Error('USB IN'))
    const interrupted = await readUSB('/Photos/test.jpg')
    await expect(interrupted?.blob()).rejects.toThrow('USB IN')
    expect(usbWebReady.value).toBe(false)
    await vi.waitFor(() => expect(usbWebReady.value).toBe(true), { timeout: 2000 })
    expect(device.open).toHaveBeenCalledTimes(1)
    expect(usbState.value).toBe('connected')
    const { loadPhoto } = await import('../../src/views/photoThumbs')
    device.transferIn
      .mockReturnValueOnce(ack(5, 3))
      .mockReturnValueOnce(ack(6, 3))
      .mockReturnValueOnce({ status: 'ok', data: new DataView(new Uint8Array([97, 98, 99]).buffer) })
    const photo = loadPhoto('/files/Photos/test.jpg')
    expect(loadPhoto('/files/Photos/test.jpg')).toBe(photo)
    expect(await (await photo).text()).toBe('abc')
    expect(usbWebReady.value).toBe(true)
    const saved = new Map(session)
    expect(saved.size).toBe(1)
    events.get('disconnect')?.({ device })
    expect(usbWebReady.value).toBe(false)
    expect(session.size).toBe(0)

    // A reload destroys JS state but preserves the tab's session storage.
    for (const [key, value] of saved) session.set(key, value)
    vi.resetModules()
    const reloaded = await import('../../src/stores/usb')
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(new TypeError('offline'))
        .mockResolvedValue(new Response('{}', { headers: { 'X-Disc-Transport': 'usb' } })),
    )
    await reloaded.resumeUSB()
    expect(reloaded.usbWebReady.value).toBe(true)
    events.get('disconnect')?.({ device })

    for (const [key, value] of saved) session.set(key, value)
    vi.resetModules()
    const denied = await import('../../src/stores/usb')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })))
    device.open.mockClear()
    await denied.resumeUSB()
    expect(device.open).not.toHaveBeenCalled()
    expect(session.size).toBe(0)
  } finally {
    vi.unstubAllGlobals()
  }
})
