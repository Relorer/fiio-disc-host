import { expect, type Page, type Route } from '@playwright/test'
import { readFileSync } from 'node:fs'

import { test } from './fixtures'

/**
 * End-to-end SoundCloud flows without a real Host or any SoundCloud network:
 * every `/api/soundcloud/*` answer is mocked in the browser from the contract
 * in docs/soundcloud.md, card uploads go to an in-memory `/files` mock that
 * also feeds the card library scan, and any external request is aborted.
 */

const FIXTURES = new URL('../fixtures/soundcloud/', import.meta.url)
const AUDIO_PARTS: Buffer[] = [
  readFileSync(new URL('hls/init.mp4', FIXTURES)),
  readFileSync(new URL('hls/data000.m4s', FIXTURES)),
  readFileSync(new URL('hls/data001.m4s', FIXTURES)),
  readFileSync(new URL('hls/data002.m4s', FIXTURES)),
]
const COVER_PNG = readFileSync(new URL('./fixtures/cover.png', import.meta.url))
/** The fixture HLS parts are 6.023 s long; prepare reports the same duration in ms. */
const AUDIO_DURATION_MS = 6023
const BASE_MTIME = 1_790_000_000

interface Track {
  id: string
  title: string
  artist: string
  permalink: string
  durationMs: number
  hasCover: boolean
  unavailableReason: string | null
}

function track(
  id: string,
  title: string,
  artist: string,
  options: Partial<Omit<Track, 'id' | 'title' | 'artist'>> = {},
): Track {
  const slug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
  return {
    id,
    title,
    artist,
    permalink: `https://soundcloud.com/${slug(artist)}/${slug(title)}`,
    durationMs: AUDIO_DURATION_MS,
    hasCover: false,
    unavailableReason: null,
    ...options,
  }
}

const DAYLIGHT = track('1000001', 'Daylight Test Tone', 'Synthetic Artist', {
  permalink: 'https://soundcloud.com/synthetic-artist/daylight-test-tone',
  hasCover: true,
})
const NIGHT = track('1000002', 'Night Drive', 'Other Artist', { durationMs: 125000 })
const THIRD = track('1000003', 'Third Track', 'Third Artist', { durationMs: 65000 })
const CATALOG = [DAYLIGHT, NIGHT, THIRD]

interface MockReply {
  status?: number
  json?: unknown
  body?: string | Buffer
  contentType?: string
  headers?: Record<string, string>
  abort?: 'failed' | 'timedout' | 'blockedbyclient'
  /** A delayed reply the page may abort (cancel) before it is fulfilled. */
  ignoreFailure?: boolean
}

type Handler<T> = (input: T, call: number) => MockReply | Promise<MockReply>

interface MockConfig {
  search?: Handler<{ q: string; offset: number }>
  resolve?: Handler<{ url: string }>
  prepare?: Handler<{ id: string }>
  part?: Handler<{ session: string; index: number }>
  cover?: Handler<{ id: string }>
  state?: unknown
}

interface Upload {
  path: string
  bytes: Buffer
  contentType: string
}

interface MockSoundCloud {
  searchCalls: { q: string; offset: number }[]
  resolveCalls: string[]
  prepareCalls: string[]
  partCalls: { session: string; index: number }[]
  coverCalls: string[]
  sessionDeletes: string[]
  uploads: Upload[]
  audioUploads: () => Upload[]
  files: Map<string, { bytes: Buffer; mtime: number }>
  listingCalls: string[]
  manifestCalls: number
  externalRequests: string[]
}

function rateLimited(retryAfterSec: number): MockReply {
  return {
    status: 429,
    json: { code: 'rate_limited', retryAfterSec },
    headers: { 'Retry-After': String(retryAfterSec), 'Cache-Control': 'no-store' },
  }
}

function errorReply(status: number, code: string, retryAfterSec?: number): MockReply {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' }
  if (retryAfterSec !== undefined) headers['Retry-After'] = String(retryAfterSec)
  return {
    status,
    json: { code, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) },
    headers,
  }
}

function preparedReply(id: string): MockReply {
  return {
    json: {
      session: `e2e-session-${id}`,
      quality: 'aac_160k',
      partCount: AUDIO_PARTS.length,
      durationMs: AUDIO_DURATION_MS,
      hasInit: true,
    },
    headers: { 'Cache-Control': 'no-store' },
  }
}

function partReply(index: number): MockReply {
  const bytes = AUDIO_PARTS.at(index)
  if (!bytes) return errorReply(400, 'bad_request')
  return { body: bytes, contentType: 'application/octet-stream', headers: { 'Cache-Control': 'no-store' } }
}

function pageReply(items: Track[], nextOffset: number | null = null): MockReply {
  return { json: { items, nextOffset }, headers: { 'Cache-Control': 'no-store' } }
}

function parentOf(path: string): string {
  if (path === '/') return '/'
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

function baseName(path: string): string {
  return path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1)
}

function cardPathFromUrl(url: URL): string {
  const raw = url.pathname.replace(/^\/files\/?/, '')
  const parts = raw
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part)
      } catch {
        return part
      }
    })
  return parts.length ? `/${parts.join('/')}` : '/'
}

function cardType(path: string): string {
  if (/\.m4a$/i.test(path)) return 'audio/mp4'
  if (/\.png$/i.test(path)) return 'image/png'
  if (/\.jpe?g$/i.test(path)) return 'image/jpeg'
  return 'application/octet-stream'
}

async function deliver(route: Route, reply: MockReply): Promise<void> {
  if (reply.abort) {
    await route.abort(reply.abort)
    return
  }
  try {
    const options: Parameters<Route['fulfill']>[0] = { status: reply.status ?? 200 }
    if (reply.headers) options.headers = reply.headers
    if (reply.contentType) options.contentType = reply.contentType
    if (reply.json !== undefined) options.json = reply.json
    else if (reply.body !== undefined) options.body = reply.body
    await route.fulfill(options)
  } catch (error) {
    if (!reply.ignoreFailure) throw error
  }
}

/**
 * Marks the page as served by Host (card mode), mocks `/api/host/state`,
 * `/api/manifest`, `/files` and `/api/soundcloud/*`, and blocks every external
 * request. The returned state records what the app asked and uploaded.
 */
async function setup(page: Page, baseURL: string | undefined, config: MockConfig = {}): Promise<MockSoundCloud> {
  if (!baseURL) throw new Error('Missing base URL')
  const origin = new URL(baseURL).origin
  const mock: MockSoundCloud = {
    searchCalls: [],
    resolveCalls: [],
    prepareCalls: [],
    partCalls: [],
    coverCalls: [],
    sessionDeletes: [],
    uploads: [],
    audioUploads: () => mock.uploads.filter((upload) => /\.m4a$/i.test(upload.path)),
    files: new Map(),
    listingCalls: [],
    manifestCalls: 0,
    externalRequests: [],
  }
  const folders = new Set<string>(['/'])
  let version = 1
  const ensureFolder = (path: string) => {
    for (let part = path; part && part !== '/'; part = parentOf(part)) folders.add(part)
    folders.add('/')
  }
  const children = (folder: string) => {
    const entries: Array<{ name: string; path: string; is_dir: number; size: number; mtime: number }> = []
    for (const [path, file] of mock.files) {
      if (parentOf(path) !== folder) continue
      entries.push({
        name: baseName(path),
        path,
        is_dir: 0,
        size: file.bytes.byteLength,
        mtime: file.mtime,
      })
    }
    for (const path of folders) {
      if (path === '/' || path === folder || parentOf(path) !== folder) continue
      entries.push({ name: baseName(path), path, is_dir: 1, size: 0, mtime: BASE_MTIME })
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name))
  }

  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await page.route(origin + '/', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })

  await page.route(
    (url) => url.origin === origin && url.pathname === '/api/host/state',
    (route) =>
      route.fulfill({
        json:
          route.request().method() === 'PUT'
            ? { ok: true }
            : (config.state ?? {
                version: 1,
                settings: { musicImportFolder: '/Music' },
                likes: [],
                playlists: [],
                updatedAt: 0,
              }),
        headers: { 'Cache-Control': 'no-store' },
      }),
  )

  await page.route(
    (url) => url.origin === origin && url.pathname === '/api/manifest',
    (route) => {
      mock.manifestCalls++
      const entries = [...mock.files.entries()].map(([path, file]) => ({
        name: baseName(path),
        path,
        size: file.bytes.byteLength,
        mtime: file.mtime,
        is_dir: 0,
      }))
      return route.fulfill({
        json: {
          root: '/',
          deviceId: 'e2e-device',
          cardId: 'e2e-card',
          revision: `r${version}`,
          truncated: false,
          entries,
        },
        headers: { ETag: `"e2e-${version}"`, 'Cache-Control': 'no-store' },
      })
    },
  )

  await page.route(
    (url) => url.origin === origin && (url.pathname === '/files' || url.pathname.startsWith('/files/')),
    async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const path = cardPathFromUrl(url)
      const method = request.method()
      if (method === 'GET' && url.searchParams.get('list') === '1') {
        mock.listingCalls.push(path)
        if (path !== '/' && !folders.has(path)) return route.fulfill({ status: 404, body: 'No such folder\n' })
        return route.fulfill({
          json: { entries: children(path) },
          headers: { 'Cache-Control': 'no-store' },
        })
      }
      if (method === 'MKCOL') {
        ensureFolder(path)
        version++
        return route.fulfill({ status: 201, body: '' })
      }
      if (method === 'PUT') {
        const bytes = request.postDataBuffer() ?? Buffer.alloc(0)
        mock.uploads.push({ path, bytes, contentType: request.headers()['content-type'] ?? '' })
        ensureFolder(parentOf(path))
        mock.files.set(path, { bytes, mtime: BASE_MTIME + version })
        version++
        return route.fulfill({
          status: 201,
          json: { path, bytes: bytes.byteLength, indexed: false, replaced: false },
          headers: { 'Cache-Control': 'no-store' },
        })
      }
      if (method === 'GET' || method === 'HEAD') {
        const file = mock.files.get(path)
        if (!file) return route.fulfill({ status: 404, body: 'Missing file\n' })
        const length = file.bytes.byteLength
        const headers: Record<string, string> = {
          'Content-Type': cardType(path),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        }
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers()['range'] ?? '')
        if (range) {
          const start = Number(range[1])
          const end = range[2] ? Math.min(Number(range[2]), length - 1) : length - 1
          if (start >= length || start > end) {
            return route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${length}` } })
          }
          const body = file.bytes.subarray(start, end + 1)
          return route.fulfill({
            status: 206,
            body: method === 'HEAD' ? undefined : body,
            headers: {
              ...headers,
              'Content-Range': `bytes ${start}-${end}/${length}`,
              'Content-Length': String(body.byteLength),
            },
          })
        }
        return route.fulfill({
          status: 200,
          body: method === 'HEAD' ? undefined : file.bytes,
          headers: { ...headers, 'Content-Length': String(length) },
        })
      }
      if (method === 'DELETE') {
        mock.files.delete(path)
        version++
        return route.fulfill({ status: 200, body: '' })
      }
      return route.fulfill({ status: 405, body: 'Method not allowed\n' })
    },
  )

  const searchHandler: Handler<{ q: string; offset: number }> = config.search ?? (() => pageReply([DAYLIGHT]))
  const resolveHandler: Handler<{ url: string }> =
    config.resolve ??
    (({ url }) => {
      const found = CATALOG.find((item) => item.permalink === url)
      return found ? { json: found } : errorReply(404, 'not_found')
    })
  const prepareHandler: Handler<{ id: string }> =
    config.prepare ?? (({ id }) => (/^[1-9][0-9]{0,19}$/.test(id) ? preparedReply(id) : errorReply(400, 'bad_request')))
  const partHandler: Handler<{ session: string; index: number }> = config.part ?? (({ index }) => partReply(index))
  const coverHandler: Handler<{ id: string }> =
    config.cover ??
    (() => ({
      body: COVER_PNG,
      contentType: 'image/png',
      headers: { 'Cache-Control': 'no-store' },
    }))

  await page.route(
    (url) => url.origin === origin && url.pathname.startsWith('/api/soundcloud/'),
    async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const routeName = url.pathname.slice('/api/soundcloud/'.length)
      const method = request.method()
      if (routeName === 'session' && method === 'DELETE') {
        mock.sessionDeletes.push(url.searchParams.get('session') ?? '')
        return route.fulfill({ status: 204, headers: { 'Cache-Control': 'no-store' } })
      }
      if (method !== 'GET') {
        return deliver(route, errorReply(405, 'method_not_allowed'))
      }
      if (routeName === 'search') {
        const q = url.searchParams.get('q') ?? ''
        const offset = Number(url.searchParams.get('offset') ?? '0')
        if (!q.trim() || !Number.isInteger(offset) || offset < 0) {
          return deliver(route, errorReply(400, 'bad_request'))
        }
        const call = mock.searchCalls.length
        mock.searchCalls.push({ q, offset })
        return deliver(route, await searchHandler({ q, offset }, call))
      }
      if (routeName === 'resolve') {
        const target = url.searchParams.get('url') ?? ''
        if (!target) return deliver(route, errorReply(400, 'bad_request'))
        const call = mock.resolveCalls.length
        mock.resolveCalls.push(target)
        return deliver(route, await resolveHandler({ url: target }, call))
      }
      if (routeName === 'prepare') {
        const id = url.searchParams.get('id') ?? ''
        if (!/^[1-9][0-9]{0,19}$/.test(id)) return deliver(route, errorReply(400, 'bad_request'))
        const call = mock.prepareCalls.length
        mock.prepareCalls.push(id)
        return deliver(route, await prepareHandler({ id }, call))
      }
      if (routeName === 'part') {
        const session = url.searchParams.get('session') ?? ''
        const index = Number(url.searchParams.get('index') ?? '-1')
        if (!session || !Number.isInteger(index) || index < 0) {
          return deliver(route, errorReply(400, 'bad_request'))
        }
        const call = mock.partCalls.length
        mock.partCalls.push({ session, index })
        return deliver(route, await partHandler({ session, index }, call))
      }
      if (routeName === 'cover') {
        const id = url.searchParams.get('id') ?? ''
        if (!/^[1-9][0-9]{0,19}$/.test(id)) return deliver(route, errorReply(400, 'bad_request'))
        const call = mock.coverCalls.length
        mock.coverCalls.push(id)
        return deliver(route, await coverHandler({ id }, call))
      }
      return deliver(route, errorReply(404, 'not_found'))
    },
  )

  // Registered last, so it sees every request first and lets same-origin ones
  // fall through to the mocks above while aborting anything external.
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.fallback()
    mock.externalRequests.push(url.href)
    return route.abort('blockedbyclient')
  })

  return mock
}

function trackRow(page: Page, id: string) {
  return page.locator('main').locator(`[data-track-id="${id}"]`)
}

async function search(page: Page, term: string): Promise<void> {
  const main = page.locator('main')
  await main.getByRole('searchbox').fill(term)
  await main.getByRole('button', { name: 'Search', exact: true }).click()
}

test('SoundCloud search, pagination, download to the card and library', async ({ page, baseURL, isMobile }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const pages: Record<number, MockReply> = {
    0: pageReply([DAYLIGHT, NIGHT], 2),
    2: pageReply([NIGHT, THIRD], null),
  }
  const mock = await setup(page, baseURL, {
    search: ({ q, offset }) =>
      q.toLowerCase() === 'daylight' ? (pages[offset] ?? pageReply([], null)) : pageReply([], null),
  })

  await page.goto('/#/albums')
  await expect(page.getByRole('heading', { name: 'Albums', level: 1 })).toBeVisible()
  if (!isMobile) {
    await page.keyboard.press('/')
    const palette = page.getByTestId('search-palette')
    const field = palette.getByRole('combobox')
    await field.fill('daylight')
    await palette.getByRole('option', { name: /Search SoundCloud for/ }).click()
  } else {
    await page.goto('/#/search')
    await page.getByTestId('search-field').fill('daylight')
    await page.getByRole('link', { name: /Search SoundCloud for/ }).click()
  }
  await expect(page).toHaveURL(/#\/soundcloud\?q=daylight$/)
  const main = page.locator('main')
  await expect(main.getByRole('heading', { name: 'SoundCloud', level: 1 })).toBeVisible()
  await expect(main.getByRole('searchbox')).toHaveValue('daylight')
  await expect(trackRow(page, DAYLIGHT.id)).toContainText(DAYLIGHT.title)
  await expect(trackRow(page, NIGHT.id)).toContainText(NIGHT.title)
  expect(mock.searchCalls).toEqual([{ q: 'daylight', offset: 0 }])

  await main.getByTestId('sc-load-more').click()
  await expect(main.locator('[data-track-id]')).toHaveCount(3)
  await expect(trackRow(page, NIGHT.id)).toHaveCount(1)
  await expect(trackRow(page, THIRD.id)).toContainText(THIRD.title)
  expect(mock.searchCalls).toEqual([
    { q: 'daylight', offset: 0 },
    { q: 'daylight', offset: 2 },
  ])
  expect(await main.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)

  await main.getByRole('button', { name: `Download to player · ${DAYLIGHT.title}` }).click()
  await expect(trackRow(page, DAYLIGHT.id)).toContainText('Saved', { timeout: 30_000 })
  await expect.poll(() => mock.audioUploads().length).toBe(1)

  expect(mock.prepareCalls).toEqual([DAYLIGHT.id])
  expect(mock.partCalls.map((call) => call.index)).toEqual([0, 1, 2, 3])
  // The row preview and the save pipeline both fetch the cover through the Host.
  expect(mock.coverCalls.length).toBeGreaterThan(0)
  expect(mock.coverCalls.every((id) => id === DAYLIGHT.id)).toBe(true)
  expect(mock.sessionDeletes).toHaveLength(1)

  const audio = mock.audioUploads().at(0)
  if (!audio) throw new Error('Missing audio upload')
  expect(audio.path).toBe('/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a')
  expect(audio.contentType).toBe('audio/mp4')
  expect(audio.bytes.subarray(4, 8).toString('latin1')).toBe('ftyp')
  expect(audio.bytes.includes(Buffer.from('moov', 'latin1'))).toBe(true)
  expect(audio.bytes.includes(Buffer.from('mdat', 'latin1'))).toBe(true)
  expect(audio.bytes.includes(Buffer.from([0xa9, ...Buffer.from('nam', 'latin1')]))).toBe(true)
  expect(audio.bytes.includes(Buffer.from([0xa9, ...Buffer.from('ART', 'latin1')]))).toBe(true)
  expect(audio.bytes.includes(Buffer.from([0xa9, ...Buffer.from('alb', 'latin1')]))).toBe(true)
  expect(audio.bytes.includes(Buffer.from('covr', 'latin1'))).toBe(true)
  expect(audio.bytes.includes(Buffer.from(DAYLIGHT.title, 'utf8'))).toBe(true)
  expect(audio.bytes.includes(Buffer.from(DAYLIGHT.artist, 'utf8'))).toBe(true)
  expect(audio.bytes.includes(Buffer.from('SoundCloud', 'utf8'))).toBe(true)
  expect(audio.bytes.byteLength).toBeGreaterThan(90_000)

  const cover = mock.uploads.find((upload) => upload.path.endsWith('.png'))
  expect(cover?.path).toBe('/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].png')
  expect(cover?.bytes.equals(COVER_PNG)).toBe(true)

  // The card index refresh reads the new folder and the open tab reloads the
  // collection after the incremental index applies, without a page reload.
  await expect.poll(() => mock.listingCalls).toContain('/Music/SoundCloud')
  await page.evaluate(() => {
    ;(window as unknown as { __soundCloudNoReload?: boolean }).__soundCloudNoReload = true
    window.location.hash = '#/tracks'
  })
  const libraryRow = page.locator('main [role=row]').filter({ hasText: DAYLIGHT.title })
  await expect(libraryRow).toBeVisible({ timeout: 30_000 })
  await expect(libraryRow).toContainText(DAYLIGHT.artist)
  expect(
    await page.evaluate(() => (window as unknown as { __soundCloudNoReload?: boolean }).__soundCloudNoReload),
  ).toBe(true)
  expect(mock.externalRequests).toEqual([])
})

test('SoundCloud pasted track link resolves and downloads without a search', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const direct = track('1000010', 'Direct Link Track', 'Link Artist', {
    permalink: 'https://soundcloud.com/link-artist/direct-link-track',
  })
  const mock = await setup(page, baseURL, {
    resolve: ({ url }) => (url === direct.permalink ? { json: direct } : errorReply(404, 'not_found')),
  })
  await page.goto('/#/soundcloud')
  const main = page.locator('main')
  await expect(main.getByRole('heading', { name: 'SoundCloud', level: 1 })).toBeVisible()
  await search(page, direct.permalink)
  await expect(trackRow(page, direct.id)).toContainText(direct.title)
  await expect(trackRow(page, direct.id)).toContainText(direct.artist)
  expect(mock.searchCalls).toEqual([])
  expect(mock.resolveCalls).toEqual([direct.permalink])

  await main.getByRole('button', { name: `Download to player · ${direct.title}` }).click()
  await expect(trackRow(page, direct.id)).toContainText('Saved', { timeout: 30_000 })
  const audio = mock.audioUploads()
  expect(audio).toHaveLength(1)
  expect(audio[0]?.path).toBe('/Music/SoundCloud/Link Artist - Direct Link Track [1000010].m4a')
  expect(mock.coverCalls).toEqual([])
  expect(mock.uploads.filter((upload) => upload.path.endsWith('.png'))).toEqual([])
  expect(mock.externalRequests).toEqual([])
})

test('SoundCloud unavailable tracks disable download and upload nothing', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const preview = track('1000011', 'Preview Track', 'Synthetic Artist', { unavailableReason: 'preview_only' })
  const drm = track('1000012', 'DRM Track', 'Synthetic Artist', { unavailableReason: 'drm' })
  const blocked = track('1000013', 'Blocked Track', 'Synthetic Artist', { unavailableReason: 'blocked' })
  const noAudio = track('1000014', 'Silent Track', 'Synthetic Artist', { unavailableReason: 'no_audio' })
  const playable = track('1000016', 'Playable Track', 'Synthetic Artist')
  const mock = await setup(page, baseURL, {
    search: () => pageReply([preview, drm, blocked, noAudio, playable]),
  })
  await page.goto('/#/soundcloud?q=mix')
  const expected: Array<[Track, string]> = [
    [preview, 'Preview only · full track is not downloadable'],
    [drm, 'DRM-protected · cannot be downloaded'],
    [blocked, 'Blocked or not streamable'],
    [noAudio, 'No downloadable audio'],
  ]
  for (const [item, reason] of expected) {
    const row = trackRow(page, item.id)
    await expect(row).toContainText(item.title)
    await expect(row).toContainText(reason)
    await expect(row.getByRole('button', { name: `Download to player · ${item.title}` })).toBeDisabled()
  }
  await expect(
    trackRow(page, playable.id).getByRole('button', { name: `Download to player · ${playable.title}` }),
  ).toBeEnabled()
  expect(mock.prepareCalls).toEqual([])
  expect(mock.partCalls).toEqual([])
  expect(mock.audioUploads()).toEqual([])
  expect(mock.uploads).toEqual([])
  expect(mock.externalRequests).toEqual([])
})

test('SoundCloud rate limits show retryAfterSec and the download queue retries after it', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const limited = track('1000030', 'Limited Track', 'Busy Artist')
  const mock = await setup(page, baseURL, {
    search: (_input, call) => (call === 0 ? rateLimited(7) : pageReply([limited])),
    prepare: ({ id }, call) => (call === 0 ? rateLimited(1) : preparedReply(id)),
  })
  await page.goto('/#/soundcloud?q=busy')
  const main = page.locator('main')
  const error = main.getByTestId('sc-error')
  await expect(error).toContainText('SoundCloud is rate limiting requests. Try again in 7s.')
  await error.getByRole('button', { name: 'Retry search' }).click()
  await expect(trackRow(page, limited.id)).toContainText(limited.title)

  await main.getByRole('button', { name: `Download to player · ${limited.title}` }).click()
  await expect(trackRow(page, limited.id)).toContainText('Retry in 1s · Attempt 2/3', { timeout: 10_000 })
  await expect(trackRow(page, limited.id)).toContainText('Saved', { timeout: 30_000 })
  expect(mock.prepareCalls).toEqual([limited.id, limited.id])
  expect(mock.audioUploads()).toHaveLength(1)
  expect(mock.audioUploads()[0]?.path).toBe('/Music/SoundCloud/Busy Artist - Limited Track [1000030].m4a')
  expect(mock.externalRequests).toEqual([])
})

test('SoundCloud segment failure writes no partial file and Retry failed completes the job', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  let failuresLeft = 3
  const mock = await setup(page, baseURL, {
    search: () => pageReply([THIRD]),
    part: ({ index }) => {
      if (index === 2 && failuresLeft > 0) {
        failuresLeft--
        return errorReply(503, 'upstream_unavailable', 1)
      }
      return partReply(index)
    },
  })
  await page.goto('/#/soundcloud?q=third')
  const main = page.locator('main')
  await main.getByRole('button', { name: `Download to player · ${THIRD.title}` }).click()
  const row = trackRow(page, THIRD.id)
  await expect(row).toContainText('SoundCloud is temporarily unavailable. Try again later.', { timeout: 15_000 })
  expect(mock.audioUploads()).toEqual([])
  expect(mock.uploads).toEqual([])
  expect(mock.prepareCalls).toEqual([THIRD.id, THIRD.id, THIRD.id])
  expect(mock.sessionDeletes).toHaveLength(3)

  await main.locator('[data-testid="sc-queue"] summary').click()
  await main.getByRole('button', { name: 'Retry failed' }).click()
  await expect(row).toContainText('Saved', { timeout: 30_000 })
  expect(mock.prepareCalls).toHaveLength(4)
  expect(mock.sessionDeletes).toHaveLength(4)
  const audio = mock.audioUploads()
  expect(audio).toHaveLength(1)
  expect(audio[0]?.path).toBe('/Music/SoundCloud/Third Artist - Third Track [1000003].m4a')
  expect(audio[0]?.bytes.subarray(4, 8).toString('latin1')).toBe('ftyp')
  expect(mock.externalRequests).toEqual([])
})

test('SoundCloud manual retry reuses the same deterministic file name after a terminal error', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const retryable = track('1000031', 'Manual Retry Track', 'Retry Artist')
  const mock = await setup(page, baseURL, {
    search: () => pageReply([retryable]),
    prepare: ({ id }, call) => (call === 0 ? errorReply(422, 'unavailable') : preparedReply(id)),
  })
  await page.goto('/#/soundcloud?q=retry')
  const main = page.locator('main')
  await main.getByRole('button', { name: `Download to player · ${retryable.title}` }).click()
  const row = trackRow(page, retryable.id)
  await expect(row).toContainText('Track is unavailable for download.')
  expect(mock.audioUploads()).toEqual([])
  expect(mock.prepareCalls).toEqual([retryable.id])

  await row.getByRole('button', { name: `Retry download · ${retryable.title}` }).click()
  await expect(row).toContainText('Saved', { timeout: 30_000 })
  expect(mock.prepareCalls).toEqual([retryable.id, retryable.id])
  const audio = mock.audioUploads()
  expect(audio).toHaveLength(1)
  expect(audio[0]?.path).toBe('/Music/SoundCloud/Retry Artist - Manual Retry Track [1000031].m4a')
  expect(mock.externalRequests).toEqual([])
})

test('SoundCloud cancel during a part download writes nothing and closes the Host session', async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const slow = track('1000041', 'Slow Track', 'Slow Artist')
  let startSecondPart!: () => void
  const secondPartStarted = new Promise<void>((resolve) => {
    startSecondPart = resolve
  })
  let releasePart!: () => void
  const partGate = new Promise<void>((resolve) => {
    releasePart = resolve
  })
  const mock = await setup(page, baseURL, {
    search: () => pageReply([slow]),
    part: async ({ index }) => {
      if (index === 1) {
        startSecondPart()
        await partGate
        return { ...partReply(index), ignoreFailure: true }
      }
      return partReply(index)
    },
  })
  await page.goto('/#/soundcloud?q=slow')
  const main = page.locator('main')
  await main.getByRole('button', { name: `Download to player · ${slow.title}` }).click()
  await secondPartStarted
  const row = trackRow(page, slow.id)
  await row.getByRole('button', { name: `Cancel · ${slow.title}` }).click()
  await expect(row).toContainText('Cancelled')
  releasePart()
  await expect.poll(() => mock.sessionDeletes.length).toBe(1)
  expect(mock.audioUploads()).toEqual([])
  expect(mock.uploads).toEqual([])
  await expect(row.getByRole('button', { name: `Download to player · ${slow.title}` })).toBeEnabled()
  expect(mock.externalRequests).toEqual([])
})

test('SoundCloud shows an unsupported Host and a network error, then recovers on retry', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  let mode: 'old' | 'network' | 'ok' = 'old'
  const mock = await setup(page, baseURL, {
    search: () => {
      if (mode === 'old') return { status: 404, body: 'Not found\n', contentType: 'text/plain; charset=utf-8' }
      if (mode === 'network') return { abort: 'failed' }
      return pageReply([DAYLIGHT])
    },
  })
  await page.goto('/#/soundcloud?q=recover')
  const main = page.locator('main')
  const error = main.getByTestId('sc-error')
  await expect(error).toContainText('Could not load SoundCloud results')
  await expect(error).toContainText(
    'This Host does not support SoundCloud yet. Update the Host to search and download from SoundCloud.',
  )
  expect(mock.searchCalls).toHaveLength(1)

  mode = 'network'
  await error.getByRole('button', { name: 'Retry search' }).click()
  await expect(error).toContainText('Could not reach the Host. Check the connection and try again.')
  expect(mock.searchCalls).toHaveLength(2)

  mode = 'ok'
  await error.getByRole('button', { name: 'Retry search' }).click()
  await expect(trackRow(page, DAYLIGHT.id)).toContainText(DAYLIGHT.title)
  expect(mock.searchCalls).toHaveLength(3)
  expect(mock.uploads).toEqual([])
  expect(mock.externalRequests).toEqual([])
})
