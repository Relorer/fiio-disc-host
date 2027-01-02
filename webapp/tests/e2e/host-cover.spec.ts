/**
 * Host-mode cover fallback and removal: a track played without any action
 * misses MusicBrainz/Cover Art Archive, picks the right second Invidious
 * result, writes the exact thumbnail bytes to the card and shows the picture
 * at once and after a reload; the track menu cancels or confirms removal
 * (one DELETE), leaves the cover empty across reload/play and restores it
 * manually. Separate cases cover a shared folder cover with a neighbour, an
 * embedded cover on a cold start, auto-save off, a CAA hit, disabled mirrors,
 * adding or replacing a mirror for the playing track, a forced retry during
 * the empty-result cooldown, a slow search racing an upload or removal, and
 * an old miss picking the right-duration Russian video as <stem>.jpg without
 * covering its album neighbour. Every network source is mocked; no live
 * external request is made.
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

import { test } from './fixtures'

import { MockHost, decodeUrlPath } from './fixtures/hostFiles'
import { taggedWav } from './fixtures/synthetic'

type Rgb = [number, number, number]

interface RecordedFileRequest {
  method: string
  path: string
  headers: Record<string, string>
  body: Buffer | null
}

interface ReleaseFixture {
  id: string
  title?: string
}

interface CoverImageFixture {
  body: Buffer
  contentType?: string
}

interface SetupOptions {
  files?: Record<string, Buffer>
  mirrors?: readonly string[]
  /** Mirror URLs whose search route answers 503 instead of the items. */
  failingMirrors?: readonly string[]
  /** Held open before an Invidious search answers, to act while it is running. */
  invidiousGate?: Promise<void>
  autoSaveOnlineMedia?: boolean
  mbReleases?: ReleaseFixture[]
  caa?: Record<string, CoverImageFixture>
  invidiousItems?: unknown[]
  thumbnails?: Record<string, Buffer>
}

interface CoverSetup {
  host: MockHost
  origin: string
  mirror: string
  requests: RecordedFileRequest[]
  counts: {
    mb: number
    caa: number
    invidious: number
    lrclib: number
    ytimg: number
    manifest: number
    thumbnails: string[]
  }
  unexpectedExternal: string[]
  setInvidiousItems(items: unknown[]): void
}

const LOOKUP_KEY = 'fiio-disc-host.media-lookup.v1'

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type, 'ascii')
  const body = Buffer.concat([name, data])
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  body.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(body), 8 + data.length)
  return chunk
}

/** A small solid-colour RGB PNG with the given centre colour. */
function solidPng(rgb: Rgb, width = 16, height = 16): Buffer {
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; ++x) {
    row[1 + x * 3] = rgb[0]
    row[2 + x * 3] = rgb[1]
    row[3 + x * 3] = rgb[2]
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function syncsafe(value: number): Buffer {
  return Buffer.from([(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f])
}

function id3Frame(id: string, body: Buffer): Buffer {
  const header = Buffer.alloc(10)
  header.write(id, 0, 4, 'ascii')
  header.writeUInt32BE(body.length, 4)
  return Buffer.concat([header, body])
}

function id3TextFrame(id: string, text: string): Buffer {
  return id3Frame(id, Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8'), Buffer.from([0])]))
}

/** A short PCM WAV carrying an ID3v2.3 chunk with text tags and an embedded PNG cover. */
function wavWithEmbeddedCover(title: string, artist: string, png: Buffer): Buffer {
  const apic = Buffer.concat([Buffer.from([0]), Buffer.from('image/png', 'ascii'), Buffer.from([0, 3, 0]), png])
  const frames = Buffer.concat([id3TextFrame('TIT2', title), id3TextFrame('TPE1', artist), id3Frame('APIC', apic)])
  const id3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0]), syncsafe(frames.length), frames])
  const id3Header = Buffer.alloc(8)
  id3Header.write('id3 ', 0, 4, 'ascii')
  id3Header.writeUInt32LE(id3.length, 4)
  const id3Chunk = Buffer.concat([id3Header, id3, id3.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)])
  const fmtBody = Buffer.alloc(16)
  fmtBody.writeUInt16LE(1, 0)
  fmtBody.writeUInt16LE(1, 2)
  fmtBody.writeUInt32LE(8000, 4)
  fmtBody.writeUInt32LE(16000, 8)
  fmtBody.writeUInt16LE(2, 12)
  fmtBody.writeUInt16LE(16, 14)
  const fmt = Buffer.concat([Buffer.from('fmt '), Buffer.from([16, 0, 0, 0]), fmtBody])
  const data = Buffer.alloc(1600)
  const dataHeader = Buffer.alloc(8)
  dataHeader.write('data', 0, 4, 'ascii')
  dataHeader.writeUInt32LE(data.length, 4)
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, id3Chunk, dataHeader, data])
  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 4, 'ascii')
  riff.writeUInt32LE(body.length, 4)
  return Buffer.concat([riff, body])
}

/**
 * A solid blue 16x16 JPEG thumbnail (291 bytes); its decoded centre pixel is
 * close to [34, 102, 237] and its bytes make the saved sidecar use .jpg.
 */
const BLUE_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCAAQABADAREAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAkK/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8Agdp4SXAAAf/Z',
  'base64',
)

function audioFile(title: string, artist: string, album = '', durationMs = 100): Buffer {
  const bytes = taggedWav({ title, artist, album })
  if (durationMs !== 100) {
    // taggedWav carries 1600 bytes at 16000 bytes/s; the declared data size drives the parsed duration.
    const dataHeader = bytes.length - 1600 - 8
    bytes.writeUInt32LE(Math.round((durationMs / 1000) * 16000), dataHeader + 4)
  }
  return bytes
}

/** One raw Invidious search result (the shape the API returns). */
function searchVideo(id: string, title: string, author: string, lengthSeconds = 20): unknown {
  return {
    type: 'video',
    videoId: id,
    title,
    author,
    lengthSeconds,
    videoThumbnails: [{ quality: 'maxresdefault', url: `/vi/${id}/maxresdefault.jpg` }],
    liveNow: false,
  }
}

async function setupHostCover(
  page: Page,
  baseURL: string | undefined,
  options: SetupOptions = {},
): Promise<CoverSetup> {
  if (!baseURL) throw new Error('baseURL missing')
  const origin = new URL(baseURL).origin
  const mirror = origin
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  const host = new MockHost(readFileSync(new URL('./fixtures/cover.png', import.meta.url)))
  for (const folder of ['/Notes', '/Archive', '/Conflicts', '/Empty', '/Photos']) host.removeTree(folder)
  for (const [path, bytes] of Object.entries(options.files ?? {})) host.writeFile(path, bytes)

  const requests: RecordedFileRequest[] = []
  const counts: CoverSetup['counts'] = {
    mb: 0,
    caa: 0,
    invidious: 0,
    lrclib: 0,
    ytimg: 0,
    manifest: 0,
    thumbnails: [],
  }
  const unexpectedExternal: string[] = []
  let invidiousItems = options.invidiousItems ?? []
  const failingMirrors = new Set((options.failingMirrors ?? []).map((value) => value.trim().replace(/\/+$/, '')))
  const settings = {
    invidiousMirrors: [...(options.mirrors ?? [mirror])],
    autoSaveOnlineMedia: options.autoSaveOnlineMedia ?? true,
  }

  // Lowest-priority safety net: any external request not matched by a mock
  // below is recorded and blocked instead of reaching the live network.
  await page.route(/^https?:\/\//, (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.fallback()
    unexpectedExternal.push(url.href)
    return route.abort('blockedbyclient')
  })

  await page.route('https://musicbrainz.org/**', (route) => {
    counts.mb++
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: JSON.stringify({ releases: options.mbReleases ?? [] }),
    })
  })

  await page.route('https://coverartarchive.org/**', (route) => {
    counts.caa++
    const url = new URL(route.request().url())
    const match = /^\/release\/([^/]+)\/front-500$/.exec(url.pathname)
    const releaseId = match?.[1] ? decodeURIComponent(match[1]) : ''
    const image = releaseId ? options.caa?.[releaseId] : undefined
    if (!image) {
      return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '' })
    }
    return route.fulfill({
      status: 200,
      headers: {
        'content-type': image.contentType ?? 'image/png',
        'access-control-allow-origin': '*',
      },
      body: image.body,
    })
  })

  await page.route('https://lrclib.net/**', (route) => {
    counts.lrclib++
    const url = new URL(route.request().url())
    if (url.pathname === '/api/get') {
      return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '' })
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: '[]',
    })
  })

  await page.route('https://i.ytimg.com/**', (route) => {
    counts.ytimg++
    return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '' })
  })

  await page.route(
    (url) => url.origin === mirror && url.pathname.endsWith('/api/v1/search'),
    async (route) => {
      const url = new URL(route.request().url())
      const base = url.origin + url.pathname.slice(0, -'/api/v1/search'.length)
      counts.invidious++
      if (options.invidiousGate) await options.invidiousGate
      if (failingMirrors.has(base)) {
        return route.fulfill({
          status: 503,
          headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' },
          body: 'down',
        })
      }
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
        body: JSON.stringify(invidiousItems),
      })
    },
  )

  await page.route(
    (url) => url.origin === mirror && url.pathname.includes('/vi/'),
    (route) => {
      const pathname = new URL(route.request().url()).pathname
      counts.thumbnails.push(pathname)
      const body = options.thumbnails?.[pathname]
      if (!body) return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '' })
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': pathname.endsWith('.jpg') ? 'image/jpeg' : 'image/png',
          'access-control-allow-origin': '*',
        },
        body,
      })
    },
  )

  await page.route('**/api/host/state', (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as {
        settings?: { invidiousMirrors?: unknown; autoSaveOnlineMedia?: unknown }
      }
      const next = body.settings
      if (Array.isArray(next?.invidiousMirrors)) {
        settings.invidiousMirrors = next.invidiousMirrors.filter((value): value is string => typeof value === 'string')
      }
      if (typeof next?.autoSaveOnlineMedia === 'boolean') settings.autoSaveOnlineMedia = next.autoSaveOnlineMedia
      return route.fulfill({ json: { ok: true } })
    }
    return route.fulfill({
      json: { version: 1, settings, likes: [], playlists: [], updatedAt: 0 },
    })
  })

  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled: false } }))

  await page.route('**/api/stock-db/**', (route) => {
    const pathname = new URL(route.request().url()).pathname
    return route.fulfill({ json: pathname.endsWith('/favorites') ? { favorites: [] } : { playlists: [] } })
  })

  await page.route('**/api/library/**', (route) => route.fulfill({ status: 404, body: 'No shared index\n' }))

  await page.route('**/api/manifest*', (route) => {
    counts.manifest++
    return route.fulfill({
      headers: { 'content-type': 'application/json', etag: `"m${host.version}"` },
      body: JSON.stringify({
        entries: host.manifestEntries(),
        root: '/',
        truncated: false,
        revision: String(host.version),
      }),
    })
  })

  await page.route(/\/files(\/|\?|$)/, (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const reply = host.handle(request.method(), url, request.headers(), request.postDataBuffer())
    requests.push({
      method: request.method(),
      path: decodeUrlPath(url),
      headers: request.headers(),
      body: request.postDataBuffer() ?? null,
    })
    return route.fulfill({ status: reply.status, headers: reply.headers, body: reply.body })
  })

  const root = new URL('/', baseURL).href
  await page.route(root, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })

  return {
    host,
    origin,
    mirror,
    requests,
    counts,
    unexpectedExternal,
    setInvidiousItems(items: unknown[]) {
      invidiousItems = items
    },
  }
}

function puts(setup: CoverSetup): RecordedFileRequest[] {
  return setup.requests.filter((request) => request.method === 'PUT')
}

function deletes(setup: CoverSetup): RecordedFileRequest[] {
  return setup.requests.filter((request) => request.method === 'DELETE')
}

async function openTracks(page: Page): Promise<void> {
  await page.goto('/#/tracks')
  await expect(page.getByRole('heading', { name: 'Tracks', level: 1 })).toBeVisible()
}

async function openTracksAfterReload(page: Page): Promise<void> {
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Tracks', level: 1 })).toBeVisible()
}

function trackRow(page: Page, title: string): Locator {
  return page
    .getByRole('row')
    .filter({ has: page.getByRole('button', { name: `Track actions: ${title}`, exact: true }) })
}

async function centerPixel(canvas: Locator): Promise<number[]> {
  return canvas.evaluate((element: HTMLCanvasElement) => {
    const context = element.getContext('2d')
    if (!context) return []
    const x = Math.max(0, Math.floor(element.width / 2))
    const y = Math.max(0, Math.floor(element.height / 2))
    return Array.from(context.getImageData(x, y, 1, 1).data)
  })
}

async function expectCoverColor(row: Locator, rgb: Rgb | null, tolerance = 0): Promise<void> {
  if (!rgb) {
    await expect(row.locator('canvas')).toHaveCount(0)
    await expect(row.getByTestId('sleeve')).toBeVisible()
    return
  }
  const canvas = row.locator('canvas')
  await expect(canvas).toHaveCount(1)
  await expect(canvas).toHaveClass(/opacity-100/)
  await expect
    .poll(async () => {
      const pixel = await centerPixel(canvas)
      if (pixel.length !== 4 || pixel[3] !== 255) return false
      return rgb.every((value, index) => Math.abs((pixel[index] ?? 255) - value) <= tolerance)
    })
    .toBe(true)
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function coverRecord(page: Page, path: string): Promise<Record<string, unknown> | null> {
  return page.evaluate(
    ({ key, trackPath }) => {
      const raw = localStorage.getItem(key)
      if (!raw) return null
      const cache = JSON.parse(raw) as Record<string, Record<string, unknown> | undefined>
      return cache[`cover:${trackPath}`] ?? null
    },
    { key: LOOKUP_KEY, trackPath: path },
  )
}

async function openMediaSettings(page: Page): Promise<void> {
  const status = page.getByTestId('cover-status')
  await expect(status).toBeVisible()
  await status.getByRole('link', { name: 'Open media settings', exact: true }).click()
  await expect(page).toHaveURL(/\/settings\?part=media/)
  await expect(page.getByRole('heading', { name: 'YouTube (Invidious)', exact: true })).toBeVisible()
}

async function saveMediaSettings(page: Page): Promise<void> {
  // The fixed player bar covers the bottom of the phone viewport, so submit by keyboard.
  const button = page.getByRole('button', { name: 'Save settings', exact: true })
  await button.focus()
  await page.keyboard.press('Enter')
}

async function uploadCover(page: Page, title: string, png: Buffer): Promise<void> {
  const chooserPromise = page.waitForEvent('filechooser')
  const menu = await openTrackMenu(page, title)
  await menu.getByRole('menuitem', { name: 'Upload cover', exact: true }).click()
  const chooser = await chooserPromise
  await chooser.setFiles({ name: 'upload.png', mimeType: 'image/png', buffer: png })
}

async function openTrackMenu(page: Page, title: string): Promise<Locator> {
  const row = trackRow(page, title)
  await row.getByRole('button', { name: `Track actions: ${title}`, exact: true }).click()
  const menu = page.getByRole('dialog', { name: 'Track actions' })
  await expect(menu).toBeVisible()
  return menu
}

async function activateMenuItem(page: Page, item: Locator): Promise<void> {
  await item.focus()
  await page.keyboard.press('Enter')
}

async function chooseMenuItem(page: Page, title: string, label: string): Promise<void> {
  const menu = await openTrackMenu(page, title)
  const item = menu.getByRole('menuitem', { name: label, exact: true })
  await expect(item).toBeEnabled()
  await activateMenuItem(page, item)
}

function confirmDialog(page: Page): Locator {
  return page.getByTestId('host-confirm-dialog')
}

async function playTrack(page: Page, title: string): Promise<Locator> {
  const row = trackRow(page, title)
  await row.getByRole('button', { name: `Play ${title}`, exact: true }).click()
  await expect(row).toHaveAttribute('aria-current', 'true')
  return row
}

test.describe('Host cover fallback and removal', () => {
  test.beforeEach(() => {
    test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  })

  test('play finds the right second video, saves exact bytes, then removal cancels, deletes and restores', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000)
    const thumb = solidPng([34, 102, 238])
    const setup = await setupHostCover(page, baseURL, {
      files: { '/Music/Night Drive.wav': audioFile('Night Drive', 'Northline') },
      mbReleases: [{ id: 'release-miss' }],
      invidiousItems: [
        searchVideo('bad-karaoke', 'Northline - Night Drive (Karaoke)', 'Karaoke Hits'),
        searchVideo('good-video-01', 'Northline - Night Drive (Official Video)', 'Northline - Topic'),
      ],
      thumbnails: { '/vi/good-video-01/maxresdefault.jpg': thumb },
    })

    await openTracks(page)
    const row = trackRow(page, 'Night Drive')
    await expectCoverColor(row, null)

    await playTrack(page, 'Night Drive')
    await expect.poll(() => puts(setup).length).toBe(1)
    const firstPut = puts(setup)[0]
    expect(firstPut.path).toBe('/Music/Night Drive.png')
    expect(firstPut.headers['content-type']).toBe('image/png')
    expect(firstPut.body?.equals(thumb)).toBe(true)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.caa).toBe(1)
    expect(setup.counts.invidious).toBe(1)
    expect(setup.counts.thumbnails).toEqual(['/vi/good-video-01/maxresdefault.jpg'])
    expect(setup.host.nodes.has('/Music/Night Drive.png')).toBe(true)
    await expectCoverColor(row, [34, 102, 238])

    await openTracksAfterReload(page)
    const reloaded = trackRow(page, 'Night Drive')
    await expectCoverColor(reloaded, [34, 102, 238])
    expect(puts(setup)).toHaveLength(1)

    // Cancelling the confirmation leaves the file and the shown cover alone.
    const cancelMenu = await openTrackMenu(page, 'Night Drive')
    const removeItem = cancelMenu.getByRole('menuitem', { name: 'Remove cover', exact: true })
    await expect(removeItem).toBeEnabled()
    await activateMenuItem(page, removeItem)
    const cancelConfirm = confirmDialog(page)
    await expect(cancelConfirm).toBeVisible()
    await expect(cancelConfirm).toContainText('Night Drive.png')
    await cancelConfirm.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(cancelConfirm).toHaveCount(0)
    expect(deletes(setup)).toHaveLength(0)
    await expectCoverColor(reloaded, [34, 102, 238])

    // Confirming deletes the private sidecar exactly once.
    await chooseMenuItem(page, 'Night Drive', 'Remove cover')
    const deleteConfirm = confirmDialog(page)
    await expect(deleteConfirm).toBeVisible()
    await deleteConfirm.getByRole('button', { name: 'Remove cover', exact: true }).click()
    await expect.poll(() => deletes(setup).length).toBe(1)
    expect(deletes(setup)[0]?.path).toBe('/Music/Night Drive.png')
    await expect(deleteConfirm).toHaveCount(0)
    await expect(page.getByTestId('toast')).toContainText('Cover removed.')
    await expectCoverColor(reloaded, null)
    expect(setup.host.nodes.has('/Music/Night Drive.png')).toBe(false)

    // After a reload and a new play the cover stays empty and nothing is refetched.
    // Let the automatic lookup run its lyrics branch again, so the recorded
    // miss proves it finished without searching for the removed cover.
    await page.evaluate((key) => {
      const raw = localStorage.getItem(key)
      const cache = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      const kept: Record<string, unknown> = {}
      for (const [name, entry] of Object.entries(cache)) if (!name.startsWith('lyrics:')) kept[name] = entry
      localStorage.setItem(key, JSON.stringify(kept))
    }, LOOKUP_KEY)
    const searchesBefore = setup.counts.invidious
    const lyricsBefore = setup.counts.lrclib
    await openTracksAfterReload(page)
    const emptyRow = trackRow(page, 'Night Drive')
    await expectCoverColor(emptyRow, null)
    await expect
      .poll(() =>
        page.evaluate(
          ({ key, trackPath }) => {
            const raw = localStorage.getItem(key)
            if (!raw) return null
            const cache = JSON.parse(raw) as Record<string, { status?: string } | undefined>
            return cache[`lyrics:${trackPath}`]?.status ?? null
          },
          { key: LOOKUP_KEY, trackPath: '/Music/Night Drive.wav' },
        ),
      )
      .toBe('miss')
    expect(setup.counts.lrclib).toBeGreaterThan(lyricsBefore)
    await playTrack(page, 'Night Drive')
    await expectCoverColor(emptyRow, null)
    expect(setup.counts.invidious).toBe(searchesBefore)
    expect(puts(setup)).toHaveLength(1)
    expect(deletes(setup)).toHaveLength(1)

    // Manual restore through Find cover & lyrics fetches and saves it again.
    await chooseMenuItem(page, 'Night Drive', 'Find cover & lyrics')
    await expect.poll(() => puts(setup).length).toBe(2)
    const secondPut = puts(setup)[1]
    expect(secondPut.path).toBe('/Music/Night Drive.png')
    expect(secondPut.body?.equals(thumb)).toBe(true)
    await expect(page.getByTestId('toast')).toContainText('Cover saved beside the track.')
    expect(setup.host.nodes.has('/Music/Night Drive.png')).toBe(true)
    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Night Drive'), [34, 102, 238])
    expect(puts(setup)).toHaveLength(2)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('a shared folder cover is hidden for one track only and never deleted', async ({ page, baseURL }) => {
    test.setTimeout(60_000)
    const shared = solidPng([200, 120, 40])
    const setup = await setupHostCover(page, baseURL, {
      files: {
        '/Music/Shared/First.wav': audioFile('First Song', 'Northline'),
        '/Music/Shared/Second.wav': audioFile('Second Song', 'Northline'),
        '/Music/Shared/folder.png': shared,
      },
    })

    await openTracks(page)
    const first = trackRow(page, 'First Song')
    const second = trackRow(page, 'Second Song')
    await expectCoverColor(first, [200, 120, 40])
    await expectCoverColor(second, [200, 120, 40])

    const menu = await openTrackMenu(page, 'First Song')
    const hideItem = menu.getByRole('menuitem', { name: 'Hide cover for this track', exact: true })
    await expect(hideItem).toBeEnabled()
    await activateMenuItem(page, hideItem)
    const confirm = confirmDialog(page)
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText('This only affects this browser')
    await confirm.getByRole('button', { name: 'Hide cover for this track', exact: true }).click()
    await expect(confirm).toHaveCount(0)
    await expect(page.getByTestId('toast')).toContainText('Cover removed.')
    expect(deletes(setup)).toHaveLength(0)
    await expectCoverColor(second, [200, 120, 40])
    const folder = setup.host.nodes.get('/Music/Shared/folder.png')
    expect(folder?.kind === 'file' ? folder.content.equals(shared) : false).toBe(true)

    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'First Song'), null)
    await expectCoverColor(trackRow(page, 'Second Song'), [200, 120, 40])
    expect(deletes(setup)).toHaveLength(0)
    expect(puts(setup)).toHaveLength(0)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('an embedded cover shows on a cold start and removing it is refused', async ({ page, baseURL }) => {
    test.setTimeout(60_000)
    const embedded = solidPng([40, 200, 80])
    const setup = await setupHostCover(page, baseURL, {
      files: { '/Music/Embedded/Covered.wav': wavWithEmbeddedCover('Covered', 'Northline', embedded) },
    })

    await openTracks(page)
    const row = trackRow(page, 'Covered')
    await expectCoverColor(row, [40, 200, 80])
    expect(setup.counts.mb).toBe(0)
    expect(setup.counts.caa).toBe(0)
    expect(setup.counts.invidious).toBe(0)

    const menu = await openTrackMenu(page, 'Covered')
    const removeItem = menu.getByRole('menuitem', { name: /Remove cover/ })
    await expect(removeItem).toBeDisabled()
    await expect(removeItem).toContainText('The cover is embedded in the audio file, so it cannot be removed here.')
    await expect(confirmDialog(page)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)

    await playTrack(page, 'Covered')
    await expect.poll(() => setup.counts.lrclib).toBeGreaterThan(0)
    await expectCoverColor(row, [40, 200, 80])
    expect(setup.counts.mb).toBe(0)
    expect(setup.counts.caa).toBe(0)
    expect(setup.counts.invidious).toBe(0)
    expect(puts(setup)).toHaveLength(0)
    expect(deletes(setup)).toHaveLength(0)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('with auto-save off the thumbnail is shown from the browser cache and never written', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000)
    const thumb = solidPng([12, 34, 56])
    const setup = await setupHostCover(page, baseURL, {
      files: { '/Music/Auto Save/Saving Off.wav': audioFile('Saving Off', 'Northline') },
      autoSaveOnlineMedia: false,
      mbReleases: [{ id: 'release-miss' }],
      invidiousItems: [searchVideo('saveoff-video', 'Northline - Saving Off (Official Video)', 'Northline - Topic')],
      thumbnails: { '/vi/saveoff-video/maxresdefault.jpg': thumb },
    })

    await openTracks(page)
    const row = await playTrack(page, 'Saving Off')
    await expectCoverColor(row, [12, 34, 56])
    expect(puts(setup)).toHaveLength(0)
    expect(setup.host.nodes.has('/Music/Auto Save/Saving Off.png')).toBe(false)
    expect(setup.counts.invidious).toBe(1)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.caa).toBe(1)

    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Saving Off'), [12, 34, 56])
    expect(puts(setup)).toHaveLength(0)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('a Cover Art Archive hit wins over mirrors and writes its image bytes', async ({ page, baseURL }) => {
    test.setTimeout(60_000)
    const caaImage = solidPng([250, 10, 20])
    const setup = await setupHostCover(page, baseURL, {
      files: { '/Music/Caa Hit/Caa Hit.wav': audioFile('Caa Hit', 'Northline') },
      mbReleases: [{ id: 'release-caa' }],
      caa: { 'release-caa': { body: caaImage, contentType: 'image/png' } },
      invidiousItems: [searchVideo('not-used', 'Northline - Caa Hit (Official Video)', 'Northline - Topic')],
      thumbnails: { '/vi/not-used/maxresdefault.jpg': solidPng([1, 2, 3]) },
    })

    await openTracks(page)
    const row = await playTrack(page, 'Caa Hit')
    await expect.poll(() => puts(setup).length).toBe(1)
    const put = puts(setup)[0]
    expect(put.path).toBe('/Music/Caa Hit/Caa Hit.png')
    expect(put.body?.equals(caaImage)).toBe(true)
    await expectCoverColor(row, [250, 10, 20])
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.caa).toBe(1)
    expect(setup.counts.invidious).toBe(0)
    expect(setup.counts.thumbnails).toEqual([])

    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Caa Hit'), [250, 10, 20])
    expect(puts(setup)).toHaveLength(1)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('with mirrors disabled no Invidious request is made and the miss is remembered', async ({ page, baseURL }) => {
    test.setTimeout(60_000)
    const path = '/Music/No Mirrors/Offline.wav'
    const setup = await setupHostCover(page, baseURL, {
      files: { [path]: audioFile('Offline', 'Northline') },
      mirrors: [],
      mbReleases: [{ id: 'release-miss' }],
      invidiousItems: [searchVideo('never', 'Northline - Offline (Official Video)', 'Northline - Topic')],
      thumbnails: { '/vi/never/maxresdefault.jpg': solidPng([4, 5, 6]) },
    })

    await openTracks(page)
    const row = await playTrack(page, 'Offline')
    await expect
      .poll(() => coverRecord(page, path))
      .toMatchObject({
        status: 'miss',
        reason: 'no-mirrors',
        mirrorConfig: '',
      })
    const record = await coverRecord(page, path)
    expect(record && 'youtube' in record).toBe(false)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.caa).toBe(1)
    expect(setup.counts.invidious).toBe(0)
    expect(setup.counts.thumbnails).toEqual([])
    expect(puts(setup)).toHaveLength(0)
    await expectCoverColor(row, null)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('hiding a shared cover updates the row immediately', async ({ page, baseURL }) => {
    test.setTimeout(60_000)
    const shared = solidPng([200, 120, 40])
    const setup = await setupHostCover(page, baseURL, {
      files: {
        '/Music/Shared/First.wav': audioFile('First Song', 'Northline'),
        '/Music/Shared/Second.wav': audioFile('Second Song', 'Northline'),
        '/Music/Shared/folder.png': shared,
      },
    })
    await openTracks(page)
    const first = trackRow(page, 'First Song')
    const second = trackRow(page, 'Second Song')
    await expectCoverColor(first, [200, 120, 40])
    await expectCoverColor(second, [200, 120, 40])
    const menu = await openTrackMenu(page, 'First Song')
    const hideItem = menu.getByRole('menuitem', { name: 'Hide cover for this track', exact: true })
    await expect(hideItem).toBeEnabled()
    await activateMenuItem(page, hideItem)
    const confirm = confirmDialog(page)
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: 'Hide cover for this track', exact: true }).click()
    await expect(confirm).toHaveCount(0)
    await expect(page.getByTestId('toast')).toContainText('Cover removed.')
    await expectCoverColor(first, null)
    await expectCoverColor(second, [200, 120, 40])
    expect(deletes(setup)).toHaveLength(0)
    expect(puts(setup)).toHaveLength(0)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('manual restore shows the found cover immediately', async ({ page, baseURL }) => {
    test.setTimeout(60_000)
    const path = '/Music/Restore Me/Restore Me.wav'
    const thumb = solidPng([34, 102, 238])
    const setup = await setupHostCover(page, baseURL, {
      files: { [path]: audioFile('Restore Me', 'Northline') },
      mbReleases: [{ id: 'release-miss' }],
      invidiousItems: [searchVideo('restore-video', 'Northline - Restore Me (Official Video)', 'Northline - Topic')],
      thumbnails: { '/vi/restore-video/maxresdefault.jpg': thumb },
    })
    await page.addInitScript(
      ({ key, trackPath }) => {
        const raw = localStorage.getItem(key)
        const cache = raw ? (JSON.parse(raw) as Record<string, { status: string; at: number }>) : {}
        cache[`cover:${trackPath}`] = { status: 'removed', at: Date.now() }
        localStorage.setItem(key, JSON.stringify(cache))
      },
      { key: LOOKUP_KEY, trackPath: path },
    )
    await openTracks(page)
    const row = trackRow(page, 'Restore Me')
    await expectCoverColor(row, null)
    await chooseMenuItem(page, 'Restore Me', 'Find cover & lyrics')
    await expect.poll(() => puts(setup).length).toBe(1)
    expect(puts(setup)[0]?.path).toBe('/Music/Restore Me/Restore Me.png')
    expect(puts(setup)[0]?.body?.equals(thumb)).toBe(true)
    await expect(page.getByTestId('toast')).toContainText('Cover saved beside the track.')
    await expectCoverColor(row, [34, 102, 238])
    expect(puts(setup)).toHaveLength(1)
    expect(deletes(setup)).toHaveLength(0)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('play automatically retries an old miss, saves the right Russian video as <stem>.jpg and leaves the album neighbour empty', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000)
    const trackPath = '/Music/Кино/Группа крови.wav'
    const neighbourPath = '/Music/Кино/Война.wav'
    const setup = await setupHostCover(page, baseURL, {
      files: {
        [trackPath]: audioFile('Группа крови', 'Кино', 'Группа крови', 200_000),
        [neighbourPath]: audioFile('Война', 'Кино', 'Группа крови', 200_000),
      },
      mbReleases: [],
      invidiousItems: [
        searchVideo('wrong-duration', 'Кино — Группа крови (Официальный клип)', 'Кино - Topic', 300),
        searchVideo('right-video', 'Кино — Группа крови (Официальный клип)', 'Кино - Topic', 200),
      ],
      thumbnails: {
        '/vi/wrong-duration/maxresdefault.jpg': solidPng([250, 10, 20]),
        '/vi/right-video/maxresdefault.jpg': BLUE_JPEG,
      },
    })
    // Seed the old-format cover miss once; the reload keeps the newer ok record.
    await page.addInitScript(
      ({ key, seededPath }) => {
        const raw = localStorage.getItem(key)
        const cache = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
        if (!cache[`cover:${seededPath}`]) {
          cache[`cover:${seededPath}`] = { status: 'miss', at: Date.now() - 60_000, youtube: true }
          localStorage.setItem(key, JSON.stringify(cache))
        }
      },
      { key: LOOKUP_KEY, seededPath: trackPath },
    )

    await openTracks(page)
    const row = trackRow(page, 'Группа крови')
    const neighbour = trackRow(page, 'Война')
    await expectCoverColor(row, null)
    await expectCoverColor(neighbour, null)

    // Just playing the track retries the legacy miss without opening the track menu.
    await playTrack(page, 'Группа крови')
    await expect.poll(() => puts(setup).length).toBe(1)
    const put = puts(setup)[0]
    expect(put.path).toBe('/Music/Кино/Группа крови.jpg')
    expect(put.headers['content-type']).toBe('image/jpeg')
    expect(put.body?.equals(BLUE_JPEG)).toBe(true)
    expect(setup.host.nodes.has('/Music/Кино/Группа крови.jpg')).toBe(true)
    expect(setup.host.nodes.has('/Music/Кино/Война.jpg')).toBe(false)
    await expectCoverColor(row, [34, 102, 237], 4)
    await expectCoverColor(neighbour, null)
    expect(setup.counts.invidious).toBe(1)
    expect(setup.counts.thumbnails).toEqual(['/vi/right-video/maxresdefault.jpg'])
    expect(setup.counts.mb).toBe(0)
    await expect.poll(() => coverRecord(page, trackPath)).toMatchObject({ status: 'ok' })

    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Группа крови'), [34, 102, 237], 4)
    await expectCoverColor(trackRow(page, 'Война'), null)
    expect(puts(setup)).toHaveLength(1)
    expect(setup.counts.invidious).toBe(1)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('adding a mirror after a no-mirrors miss retries the current track automatically and saves the cover', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000)
    const path = '/Music/Add Mirror/Offline.wav'
    const thumb = solidPng([20, 180, 90])
    const setup = await setupHostCover(page, baseURL, {
      files: { [path]: audioFile('Offline', 'Northline') },
      mirrors: [],
      mbReleases: [{ id: 'release-miss' }],
      invidiousItems: [searchVideo('added-mirror-video', 'Northline - Offline (Official Video)', 'Northline - Topic')],
      thumbnails: { '/vi/added-mirror-video/maxresdefault.jpg': thumb },
    })

    await openTracks(page)
    const row = await playTrack(page, 'Offline')
    await expect
      .poll(() => coverRecord(page, path))
      .toMatchObject({
        status: 'miss',
        reason: 'no-mirrors',
        mirrorConfig: '',
      })
    await expect(page.getByTestId('cover-status')).toContainText('No YouTube mirrors are configured.')
    await expectCoverColor(row, null)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.caa).toBe(1)
    expect(setup.counts.invidious).toBe(0)
    expect(puts(setup)).toHaveLength(0)

    await openMediaSettings(page)
    await page.getByRole('button', { name: '+ Add mirror', exact: true }).click()
    await page.getByPlaceholder('http://192.168.1.158:3000').fill(setup.mirror)
    await saveMediaSettings(page)

    await expect.poll(() => puts(setup).length).toBe(1)
    const put = puts(setup)[0]
    expect(put.path).toBe('/Music/Add Mirror/Offline.png')
    expect(put.body?.equals(thumb)).toBe(true)
    await expect.poll(() => setup.counts.invidious).toBe(1)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.thumbnails).toEqual(['/vi/added-mirror-video/maxresdefault.jpg'])
    expect(setup.host.nodes.has('/Music/Add Mirror/Offline.png')).toBe(true)

    await openTracks(page)
    await expectCoverColor(trackRow(page, 'Offline'), [20, 180, 90])
    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Offline'), [20, 180, 90])
    expect(puts(setup)).toHaveLength(1)
    expect(setup.counts.invidious).toBe(1)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('replacing a failing mirror after a search error retries the current track automatically', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000)
    if (!baseURL) throw new Error('baseURL missing')
    const origin = new URL(baseURL).origin
    const oldMirror = `${origin}/old`
    const newMirror = `${origin}/new`
    const path = '/Music/Replace Mirror/Song.wav'
    const thumb = solidPng([210, 60, 120])
    const setup = await setupHostCover(page, baseURL, {
      files: { [path]: audioFile('Song', 'Northline') },
      mirrors: [oldMirror],
      failingMirrors: [oldMirror],
      mbReleases: [],
      invidiousItems: [searchVideo('after-replace', 'Northline - Song (Official Video)', 'Northline - Topic')],
      thumbnails: { '/new/vi/after-replace/maxresdefault.jpg': thumb },
    })

    await openTracks(page)
    const row = await playTrack(page, 'Song')
    await expect.poll(() => coverRecord(page, path)).toMatchObject({ status: 'miss', reason: 'search-failed' })
    const miss = await coverRecord(page, path)
    expect(typeof miss?.mirrorConfig).toBe('string')
    expect(miss?.mirrorConfig).not.toBe('')
    await expect(page.getByTestId('cover-status')).toContainText('The YouTube mirror could not be reached.')
    await expectCoverColor(row, null)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.invidious).toBe(1)
    expect(puts(setup)).toHaveLength(0)

    await openMediaSettings(page)
    await page.getByPlaceholder('http://192.168.1.158:3000').fill(newMirror)
    await saveMediaSettings(page)

    await expect.poll(() => puts(setup).length).toBe(1)
    const put = puts(setup)[0]
    expect(put.path).toBe('/Music/Replace Mirror/Song.png')
    expect(put.body?.equals(thumb)).toBe(true)
    await expect.poll(() => setup.counts.invidious).toBe(2)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.thumbnails).toEqual(['/new/vi/after-replace/maxresdefault.jpg'])
    await expect.poll(() => coverRecord(page, path)).toMatchObject({ status: 'ok' })

    await openTracks(page)
    await expectCoverColor(trackRow(page, 'Song'), [210, 60, 120])
    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Song'), [210, 60, 120])
    expect(puts(setup)).toHaveLength(1)
    expect(setup.counts.invidious).toBe(2)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('an empty search result keeps its cooldown until Find cover & lyrics forces a retry', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000)
    const path = '/Music/Force Empty/Force.wav'
    const thumb = solidPng([60, 140, 220])
    const setup = await setupHostCover(page, baseURL, {
      files: { [path]: audioFile('Force', 'Northline') },
      mbReleases: [],
      invidiousItems: [],
      thumbnails: { '/vi/forced-video/maxresdefault.jpg': thumb },
    })

    await openTracks(page)
    const row = await playTrack(page, 'Force')
    await expect.poll(() => coverRecord(page, path)).toMatchObject({ status: 'miss', reason: 'no-results' })
    const miss = await coverRecord(page, path)
    expect(Date.now() - Number(miss?.at)).toBeLessThan(15 * 60 * 1000)
    await expect(page.getByTestId('cover-status')).toContainText('YouTube returned no results for this track.')
    await expectCoverColor(row, null)
    expect(setup.counts.mb).toBe(1)
    expect(setup.counts.invidious).toBe(1)
    expect(puts(setup)).toHaveLength(0)

    setup.setInvidiousItems([searchVideo('forced-video', 'Northline - Force (Official Video)', 'Northline - Topic')])
    await chooseMenuItem(page, 'Force', 'Find cover & lyrics')
    await expect.poll(() => puts(setup).length).toBe(1)
    const put = puts(setup)[0]
    expect(put.path).toBe('/Music/Force Empty/Force.png')
    expect(put.body?.equals(thumb)).toBe(true)
    await expect(page.getByTestId('toast')).toContainText('Cover saved beside the track.')
    await expectCoverColor(row, [60, 140, 220])
    expect(setup.counts.mb).toBe(2)
    expect(setup.counts.invidious).toBe(2)
    expect(setup.counts.thumbnails).toEqual(['/vi/forced-video/maxresdefault.jpg'])
    await expect.poll(() => coverRecord(page, path)).toMatchObject({ status: 'ok' })
    await expect(page.getByTestId('cover-status')).toHaveCount(0)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('a cover uploaded during a slow search wins over the online thumbnail', async ({ page, baseURL }) => {
    test.setTimeout(60_000)
    const path = '/Music/Slow Upload/Slow Upload.wav'
    const online = solidPng([220, 30, 30])
    const uploaded = solidPng([30, 200, 80])
    const gate = deferred()
    const setup = await setupHostCover(page, baseURL, {
      files: { [path]: audioFile('Slow Upload', 'Northline') },
      mbReleases: [],
      invidiousItems: [
        searchVideo('slow-upload-video', 'Northline - Slow Upload (Official Video)', 'Northline - Topic'),
      ],
      thumbnails: { '/vi/slow-upload-video/maxresdefault.jpg': online },
      invidiousGate: gate.promise,
    })

    await openTracks(page)
    const row = await playTrack(page, 'Slow Upload')
    await expect.poll(() => setup.counts.invidious).toBe(1)
    await expectCoverColor(row, null)

    await uploadCover(page, 'Slow Upload', uploaded)
    await expect.poll(() => puts(setup).length).toBe(1)
    expect(puts(setup)[0]?.path).toBe('/Music/Slow Upload/Slow Upload.png')
    expect(puts(setup)[0]?.body?.equals(uploaded)).toBe(true)
    await expectCoverColor(row, [30, 200, 80])

    gate.resolve()
    await expect.poll(() => setup.counts.thumbnails.length).toBe(1)
    // The online result finishes by discarding itself for the local upload.
    await page.waitForTimeout(150)
    expect(puts(setup)).toHaveLength(1)
    const saved = setup.host.nodes.get('/Music/Slow Upload/Slow Upload.png')
    expect(saved?.kind === 'file' ? saved.content.equals(uploaded) : false).toBe(true)
    await expectCoverColor(row, [30, 200, 80])

    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Slow Upload'), [30, 200, 80])
    expect(puts(setup)).toHaveLength(1)
    expect(setup.unexpectedExternal).toEqual([])
  })

  test('a cover removed during a slow search stays removed when the online result arrives', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000)
    const path = '/Music/Slow Remove/Slow Remove.wav'
    const online = solidPng([220, 30, 30])
    const temporary = solidPng([30, 200, 80])
    const gate = deferred()
    const setup = await setupHostCover(page, baseURL, {
      files: { [path]: audioFile('Slow Remove', 'Northline') },
      mbReleases: [],
      invidiousItems: [
        searchVideo('slow-remove-video', 'Northline - Slow Remove (Official Video)', 'Northline - Topic'),
      ],
      thumbnails: { '/vi/slow-remove-video/maxresdefault.jpg': online },
      invidiousGate: gate.promise,
    })

    await openTracks(page)
    const row = await playTrack(page, 'Slow Remove')
    await expect.poll(() => setup.counts.invidious).toBe(1)
    await expectCoverColor(row, null)

    await uploadCover(page, 'Slow Remove', temporary)
    await expect.poll(() => puts(setup).length).toBe(1)
    await expectCoverColor(row, [30, 200, 80])
    await chooseMenuItem(page, 'Slow Remove', 'Remove cover')
    const confirm = confirmDialog(page)
    await expect(confirm).toContainText('Slow Remove.png')
    await confirm.getByRole('button', { name: 'Remove cover', exact: true }).click()
    await expect.poll(() => deletes(setup).length).toBe(1)
    expect(deletes(setup)[0]?.path).toBe('/Music/Slow Remove/Slow Remove.png')
    await expectCoverColor(row, null)
    await expect.poll(() => coverRecord(page, path)).toMatchObject({ status: 'removed' })

    gate.resolve()
    await expect.poll(() => setup.counts.thumbnails.length).toBe(1)
    await page.waitForTimeout(150)
    expect(puts(setup)).toHaveLength(1)
    expect(deletes(setup)).toHaveLength(1)
    expect(setup.host.nodes.has('/Music/Slow Remove/Slow Remove.png')).toBe(false)
    await expectCoverColor(row, null)
    expect(await coverRecord(page, path)).toMatchObject({ status: 'removed' })

    await openTracksAfterReload(page)
    await expectCoverColor(trackRow(page, 'Slow Remove'), null)
    await playTrack(page, 'Slow Remove')
    await expectCoverColor(trackRow(page, 'Slow Remove'), null)
    expect(setup.counts.invidious).toBe(1)
    expect(puts(setup)).toHaveLength(1)
    expect(deletes(setup)).toHaveLength(1)
    expect(setup.unexpectedExternal).toEqual([])
  })
})
