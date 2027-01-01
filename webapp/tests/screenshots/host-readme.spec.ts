/**
 * The Host README's seven web screenshots in the managed preview set
 * (scripts/preview/readme_assets.py: web-*.jpg). They are taken from the mock
 * gateway's fictional collection with the reference demo's covers, frozen at
 * one time with seeded randomness and no network beyond the mock. Each file is
 * written to SCREENSHOTS_DIR (default work/screenshots/host), never to the
 * regular README screenshots' docs/images.
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { connectAndPair, watchErrors } from '../e2e/helpers'
import { prepareDemoCovers } from './demo-covers'
import { COVERS } from './playwright.config'

const OUT = process.env.SCREENSHOTS_DIR ?? 'work/screenshots/host'
const NOW = Date.parse('2026-12-26T12:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW / 1000)
const DAY_MS = 86_400_000

test.beforeAll(async ({ browser }) => {
  mkdirSync(OUT, { recursive: true })
  await prepareDemoCovers(browser)
})

interface PodcastEpisode {
  show: string
  title: string
  durationMs: number
  addedAt: number
  cover: number
}

const PODCAST_SHOWS = [
  {
    title: 'Midnight Tech',
    author: 'Studio Nord',
    description: 'Quiet engineering stories from the workshop.',
    cover: 5,
  },
  {
    title: 'Field Notes',
    author: 'Northline Audio',
    description: 'Dispatches from long recordings in the open air.',
    cover: 4,
  },
  { title: 'Signal Cast', author: 'Lumen Radio', description: 'Late-night radio about sound and places.', cover: 6 },
  { title: 'Tape Stories', author: 'Kite Lines', description: 'Short essays about rooms, tape and memory.', cover: 7 },
] as const

const PODCAST_EPISODES: readonly PodcastEpisode[] = [
  {
    show: 'Midnight Tech',
    title: 'Ep. 41 - Designing Calm Interfaces',
    durationMs: 2_463_000,
    addedAt: NOW_SECONDS - 4 * 86_400,
    cover: 5,
  },
  {
    show: 'Midnight Tech',
    title: 'Ep. 42 - Small Radios, Big Sound',
    durationMs: 2_196_000,
    addedAt: NOW_SECONDS - 3 * 86_400,
    cover: 5,
  },
  {
    show: 'Field Notes',
    title: 'Field Notes 12 - The Long Way North',
    durationMs: 2_854_000,
    addedAt: NOW_SECONDS - 5 * 86_400,
    cover: 4,
  },
  {
    show: 'Field Notes',
    title: 'Field Notes 13 - Recording Rain',
    durationMs: 1_918_000,
    addedAt: NOW_SECONDS - 1 * 86_400,
    cover: 4,
  },
  {
    show: 'Signal Cast',
    title: 'Signal 07 - Night Frequencies',
    durationMs: 2_744_000,
    addedAt: NOW_SECONDS - 6 * 86_400,
    cover: 6,
  },
  {
    show: 'Tape Stories',
    title: 'Tape 03 - A Room with Reels',
    durationMs: 2_382_000,
    addedAt: NOW_SECONDS - 2 * 86_400,
    cover: 7,
  },
]

const PODCAST_PATHS = PODCAST_EPISODES.map((episode) => podcastPath(episode))

function podcastPath(episode: PodcastEpisode): string {
  const file = `${episode.title.replace(/[^\w -]/g, '').trim()}.mp3`
  return `/Podcasts/${episode.show}/${file}`
}

const PODCAST_SUBSCRIPTIONS = PODCAST_SHOWS.map((show, index) => ({
  feedUrl: `https://example.test/feeds/${show.title.toLowerCase().replace(/\s+/g, '-')}.xml`,
  title: show.title,
  author: show.author,
  imageUrl: '',
  description: show.description,
  addedAt: NOW - (index + 8) * DAY_MS,
  lastCheckedAt: NOW - 3_600_000,
  lastOpenedAt: NOW - 1_800_000,
  latestPublishedAt: NOW - DAY_MS,
  latestEpisodeId: `example-episode-${index + 1}`,
  hasNewEpisodes: false,
}))

interface StatFixtureTrack {
  path: string
  title: string
  artist: string
  album: string
  genre: string
  plays: number
  totalMs: number
}

const STAT_TRACKS: readonly StatFixtureTrack[] = [
  {
    path: '/tmp/sdcard/Forma - Inner Space/04 Still Here.flac',
    title: 'Still Here',
    artist: 'Forma',
    album: 'Inner Space',
    genre: 'Ambient',
    plays: 24,
    totalMs: 6_240_000,
  },
  {
    path: '/tmp/sdcard/Mira Sol - Blue Hours/03 Window Seat.flac',
    title: 'Window Seat',
    artist: 'Mira Sol',
    album: 'Blue Hours',
    genre: 'Jazz',
    plays: 18,
    totalMs: 4_320_000,
  },
  {
    path: '/tmp/sdcard/Northline - Afterglow/03 Soft Focus.flac',
    title: 'Soft Focus',
    artist: 'Northline',
    album: 'Afterglow',
    genre: 'Electronic',
    plays: 15,
    totalMs: 3_600_000,
  },
  {
    path: '/tmp/sdcard/Parallel Lines - Patterns/01 Patterns.flac',
    title: 'Patterns',
    artist: 'Parallel Lines',
    album: 'Patterns',
    genre: 'Electronic',
    plays: 12,
    totalMs: 2_880_000,
  },
  {
    path: '/tmp/sdcard/June & the City - Velvet Season/01 Velvet Season.flac',
    title: 'Velvet Season',
    artist: 'June & the City',
    album: 'Velvet Season',
    genre: 'Soul',
    plays: 9,
    totalMs: 2_340_000,
  },
  {
    path: '/tmp/sdcard/Mira Sol - Blue Hours/01 Blue Hours.flac',
    title: 'Blue Hours',
    artist: 'Mira Sol',
    album: 'Blue Hours',
    genre: 'Jazz',
    plays: 7,
    totalMs: 1_800_000,
  },
  {
    path: '/tmp/sdcard/Берег - Тихий океан/03 Тихий океан.flac',
    title: 'Тихий океан',
    artist: 'Берег',
    album: 'Тихий океан',
    genre: 'Indie',
    plays: 5,
    totalMs: 1_200_000,
  },
]

interface StatsPayload {
  version: number
  byPath: Record<
    string,
    {
      path: string
      plays: number
      totalMs: number
      lastPlayedAt: number
      title: string
      artist: string
      album: string
      genre: string
    }
  >
  byDay: Record<string, { plays: number; ms: number }>
}

function statsFixture(nowMs: number): StatsPayload {
  const byPath: StatsPayload['byPath'] = {}
  STAT_TRACKS.forEach((track, index) => {
    byPath[track.path] = {
      ...track,
      lastPlayedAt: nowMs - (index + 1) * 3_600_000,
    }
  })
  const totalMs = STAT_TRACKS.reduce((sum, track) => sum + track.totalMs, 0)
  const totalPlays = STAT_TRACKS.reduce((sum, track) => sum + track.plays, 0)
  const weights = [12, 16, 14, 21, 18, 27, 24, 32, 22, 28, 34, 25, 38, 30]
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0)
  const byDay: StatsPayload['byDay'] = {}
  let remainingMs = totalMs
  let remainingPlays = totalPlays
  weights.forEach((weight, index) => {
    const date = new Date(nowMs - (weights.length - 1 - index) * DAY_MS)
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
    const last = index === weights.length - 1
    const ms = last ? remainingMs : Math.round((totalMs * weight) / weightSum)
    const plays = last ? remainingPlays : Math.round((totalPlays * weight) / weightSum)
    byDay[key] = { plays, ms }
    remainingMs -= ms
    remainingPlays -= plays
  })
  return { version: 1, byPath, byDay }
}

function hostStateFixture(options: { podcasts?: boolean; wave?: boolean } = {}): Record<string, unknown> {
  const older = statsFixture(NOW - 10 * DAY_MS)
  return {
    version: 1,
    likes: options.wave
      ? [
          '/tmp/sdcard/Forma - Inner Space/04 Still Here.flac',
          '/tmp/sdcard/Mira Sol - Blue Hours/03 Window Seat.flac',
          '/tmp/sdcard/Northline - Afterglow/03 Soft Focus.flac',
          '/tmp/sdcard/Parallel Lines - Patterns/01 Patterns.flac',
          '/tmp/sdcard/June & the City - Velvet Season/01 Velvet Season.flac',
          '/tmp/sdcard/Mira Sol - Blue Hours/01 Blue Hours.flac',
          '/tmp/sdcard/Берег - Тихий океан/03 Тихий океан.flac',
        ]
      : [],
    playlists: [],
    trackOverrides: {},
    podcastSubscriptions: options.podcasts ? PODCAST_SUBSCRIPTIONS : [],
    browserPrefs: {},
    listeningStats: options.wave ? older : null,
    updatedAt: NOW,
  }
}

interface FixtureOptions {
  theme?: 'light' | 'dark'
  podcasts?: boolean
  stats?: boolean
  wave?: boolean
}

interface InitScriptData {
  language: string
  hostState: Record<string, unknown> | null
  stats: StatsPayload | null
  podcastProgress: [string, { position: number; duration: number; played: boolean; updated: number }][] | null
}

interface DataTable {
  columns: string[]
  rows: unknown[][]
  rows_returned?: number
  truncated?: boolean
}

function podcastRows(columns: string[]): unknown[][] {
  return PODCAST_EPISODES.map((episode, index) => {
    const path = PODCAST_PATHS[index]
    const values: Record<string, unknown> = {
      ID: 9001 + index,
      PATH: path,
      NAME: path.slice(path.lastIndexOf('/') + 1),
      TITLE: episode.title,
      ALBUM: episode.show,
      ARTIST: episode.show,
      ALBUM_ARTIST: episode.show,
      GENRE: 'Podcast',
      DISC: 1,
      TRACK: index + 1,
      DURATION: episode.durationMs,
      SAMPLE_RATE: 44100,
      BIT_PER_SAMPLE: 16,
      CHANNELS: 2,
      BIT_RATE: 128000,
      SONG_MIMETYPE: 'audio/mpeg',
      SONG_PRODUCTION_YEAR: null,
      IS_CUE: 0,
      IS_ISO: 0,
      IS_DSD: 0,
      IS_M3U: 0,
      M3U_PATH: null,
      OFFSET: 0,
      ADD_TIME: episode.addedAt,
    }
    return columns.map((column) => values[column] ?? null)
  })
}

async function preparePage(page: Page, baseURL: string | undefined, options: FixtureOptions = {}): Promise<string[]> {
  if (!baseURL) throw new Error('baseURL is missing')
  const origin = new URL(baseURL).origin
  const init: InitScriptData = {
    language: 'en',
    hostState: options.podcasts || options.wave ? hostStateFixture(options) : null,
    stats: options.stats ? statsFixture(NOW) : null,
    podcastProgress: options.podcasts
      ? [
          [
            PODCAST_PATHS[3] ?? '',
            { position: 420_000, duration: PODCAST_EPISODES[3]?.durationMs ?? 0, played: false, updated: NOW },
          ],
          [
            PODCAST_PATHS[0] ?? '',
            { position: 0, duration: PODCAST_EPISODES[0]?.durationMs ?? 0, played: true, updated: NOW },
          ],
        ]
      : null,
  }
  await page.emulateMedia({ colorScheme: options.theme ?? 'light', reducedMotion: 'reduce' })
  await page.clock.setFixedTime(NOW)
  await page.addInitScript((data: InitScriptData) => {
    localStorage.setItem('disc-player.language', data.language)
    if (data.hostState) localStorage.setItem('fiio-disc-host.state.v1', JSON.stringify(data.hostState))
    if (data.stats) localStorage.setItem('fiio-disc-host.stats.v1', JSON.stringify(data.stats))
    if (data.podcastProgress) {
      localStorage.setItem('disc.podcast.progress.v1', JSON.stringify(data.podcastProgress))
    }
    // Wave's preview chooses tracks with Math.random; a fixed generator keeps every run identical.
    let seed = 0x2545f491
    Math.random = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let value = seed
      value = Math.imul(value ^ (value >>> 15), value | 1)
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
  }, init)

  // Every request outside the mock gateway is refused: the screenshots depend on no network.
  await page.route('**/*', (route) => {
    const url = route.request().url()
    if (url === origin || url.startsWith(`${origin}/`)) return route.continue()
    return route.abort()
  })
  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled: false } }))

  if (options.podcasts) {
    await page.route('**/api/data/library_summary*', async (route) => {
      const response = await route.fetch()
      const data = (await response.json()) as DataTable
      const row: Record<string, unknown> = {}
      data.columns.forEach((column, index) => {
        row[column] = data.rows[0]?.[index] ?? null
      })
      row.tracks = Number(row.tracks ?? 0) + PODCAST_EPISODES.length
      row.last_id = Math.max(Number(row.last_id ?? 0), 9000 + PODCAST_EPISODES.length)
      row.last_added = Math.max(Number(row.last_added ?? 0), ...PODCAST_EPISODES.map((episode) => episode.addedAt))
      data.rows = [data.columns.map((column) => row[column] ?? null)]
      data.rows_returned = 1
      return route.fulfill({ json: data })
    })
    await page.route('**/api/data/tracks*', async (route) => {
      const response = await route.fetch()
      const data = (await response.json()) as DataTable
      const url = new URL(route.request().url())
      if (Number(url.searchParams.get('offset') ?? 0) === 0) {
        data.rows = [...data.rows, ...podcastRows(data.columns)]
        data.rows_returned = data.rows.length
        data.truncated = false
      }
      return route.fulfill({ json: data })
    })
    await page.route('**/api/media/cover/**', (route) => {
      const path = decodeURIComponent(new URL(route.request().url()).pathname.slice('/api/media/cover'.length))
      const show = PODCAST_SHOWS.find(
        (entry) => path === `/Podcasts/${entry.title}` || path.startsWith(`/Podcasts/${entry.title}/`),
      )
      if (!show) return route.continue()
      return route.fulfill({
        contentType: 'image/png',
        body: readFileSync(`${COVERS}/cover-${String(show.cover)}.png`),
      })
    })
    await page.route('**/api/podcasts/downloads', (route) => route.fulfill({ json: { jobs: [] } }))
  }
  return watchErrors(page)
}

async function openApp(page: Page, baseURL: string | undefined, route: string, options: FixtureOptions = {}) {
  const errors = await preparePage(page, baseURL, options)
  await page.goto('/')
  await expect(page.locator('#main')).toBeAttached()
  await connectAndPair(page)
  // Leave the pointer out of the content so no row or chart bar is hovered.
  await page.mouse.move(1, 1)
  await page.goto(route)
  return errors
}

async function expectSettled(page: Page): Promise<void> {
  await expect(page.locator('#main [aria-busy="true"]')).toHaveCount(0)
  await expect(page.locator('#main .animate-pulse:visible')).toHaveCount(0)
  await page.evaluate(async () => {
    await document.fonts.ready
  })
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const width = window.innerWidth
          const height = window.innerHeight
          const visible = Array.from(document.querySelectorAll('#main canvas')).filter((canvas) => {
            const rect = canvas.getBoundingClientRect()
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              rect.bottom > 0 &&
              rect.top < height &&
              rect.right > 0 &&
              rect.left < width
            )
          })
          return visible.every((canvas) => canvas.classList.contains('opacity-100'))
        }),
      { timeout: 15_000 },
    )
    .toBe(true)
}

async function drawnCovers(page: Page, selector: string): Promise<number> {
  return page.locator(selector).evaluateAll(
    (nodes) =>
      nodes.filter((node) => {
        const rect = node.getBoundingClientRect()
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.top < window.innerHeight &&
          node.classList.contains('opacity-100')
        )
      }).length,
  )
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.mouse.move(1, 1)
  await expectSettled(page)
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })
  await page.waitForTimeout(400)
  await page.screenshot({
    path: `${OUT}/${name}.jpg`,
    type: 'jpeg',
    quality: 90,
    animations: 'disabled',
    caret: 'hide',
  })
}

async function expectAlbums(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Albums', level: 1 })).toBeVisible()
  await expect(page.locator('#main article')).toHaveCount(12)
  await expect.poll(() => drawnCovers(page, '#main article canvas'), { timeout: 15_000 }).toBeGreaterThanOrEqual(4)
}

test('desktop albums in the light theme', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop')
  const errors = await openApp(page, baseURL, '/#/albums', { theme: 'light' })
  await expectAlbums(page)
  await shoot(page, 'web-albums')
  expect(errors).toEqual([])
})

test('desktop albums in the dark theme', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop')
  const errors = await openApp(page, baseURL, '/#/albums', { theme: 'dark' })
  await expectAlbums(page)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await shoot(page, 'web-albums-dark')
  expect(errors).toEqual([])
})

test('desktop My Wave with its feature and queue', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop')
  const errors = await openApp(page, baseURL, '/#/wave', { wave: true })
  await expect(page.getByRole('heading', { name: 'My Wave', level: 1 })).toBeVisible()
  await expect(page.locator('[data-testid=wave-cover] canvas')).toHaveClass(/opacity-100/, { timeout: 15_000 })
  const queueRows = page.locator('#main [role=row]:has([role=cell])')
  await expect(queueRows).toHaveCount(7)
  await expect.poll(() => drawnCovers(page, '#main [role=row] canvas'), { timeout: 15_000 }).toBeGreaterThanOrEqual(4)
  await shoot(page, 'web-wave')
  expect(errors).toEqual([])
})

test('desktop podcasts hub', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop')
  const errors = await openApp(page, baseURL, '/#/podcasts', { podcasts: true })
  await expect(page.getByRole('heading', { name: 'Podcasts', level: 1 })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'My podcasts', level: 2 })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Latest downloads', level: 2 })).toBeVisible()
  for (const show of PODCAST_SHOWS) {
    await expect(page.getByText(show.title, { exact: true }).first()).toBeVisible()
  }
  await expect(page.getByText('Continue listening', { exact: false }).first()).toBeVisible()
  await expect(page.getByText('Field Notes 13 - Recording Rain').first()).toBeVisible()
  await expect.poll(() => drawnCovers(page, '#main canvas'), { timeout: 15_000 }).toBeGreaterThanOrEqual(6)
  await shoot(page, 'web-podcasts')
  expect(errors).toEqual([])
})

test('desktop listening stats', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop')
  const errors = await openApp(page, baseURL, '/#/stats', { stats: true })
  await expect(page.getByRole('heading', { name: 'Stats', level: 1 })).toBeVisible()
  await expect(page.getByTestId('stats-activity').getByRole('button')).toHaveCount(14)
  await expect(page.getByRole('heading', { name: 'Recently played', level: 2 })).toBeVisible()
  await expect(page.locator('#main')).toContainText('6h 13m')
  await expect(page.locator('#main')).toContainText('Still Here')
  await expect.poll(() => drawnCovers(page, '#main canvas'), { timeout: 15_000 }).toBeGreaterThanOrEqual(4)
  await shoot(page, 'web-stats')
  expect(errors).toEqual([])
})

test('desktop card space', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop')
  const errors = await openApp(page, baseURL, '/#/card', { theme: 'light' })
  await expect(page.getByRole('heading', { name: 'Card', level: 1 })).toBeVisible()
  await expect(page.getByTestId('card-usage')).toBeVisible()
  await expect(page.getByTestId('space-formats').getByRole('listitem')).not.toHaveCount(0)
  await expect(page.getByTestId('space-albums').getByRole('listitem').first()).toBeVisible()
  await expect(page.getByTestId('space-artists').getByRole('listitem').first()).toBeVisible()
  await expect(page.locator('#main')).not.toContainText('Measuring the collection')
  await expect
    .poll(() => drawnCovers(page, '[data-testid=space-albums] canvas'), { timeout: 15_000 })
    .toBeGreaterThanOrEqual(3)
  await shoot(page, 'web-card')
  expect(errors).toEqual([])
})

test('phone albums', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'phone')
  const errors = await openApp(page, baseURL, '/#/albums', { theme: 'light' })
  await expectAlbums(page)
  await shoot(page, 'web-phone')
  expect(errors).toEqual([])
})
