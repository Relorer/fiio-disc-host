import { expect } from '@playwright/test'
import { test } from './fixtures'
import { english } from './helpers'

test('podcasts merge RSS and local audio, resume playback and queue only new episodes', async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.emulateMedia({ colorScheme: isMobile ? 'dark' : 'light' })
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const audio = Buffer.alloc(44 + 8000 * 90)
  audio.write('RIFF')
  audio.writeUInt32LE(audio.length - 8, 4)
  audio.write('WAVEfmt ', 8)
  audio.writeUInt32LE(16, 16)
  audio.writeUInt16LE(1, 20)
  audio.writeUInt16LE(1, 22)
  audio.writeUInt32LE(8000, 24)
  audio.writeUInt32LE(8000, 28)
  audio.writeUInt16LE(1, 32)
  audio.writeUInt16LE(8, 34)
  audio.write('data', 36)
  audio.writeUInt32LE(audio.length - 44, 40)
  const path = '/Podcasts/Sky/Sunset.wav'
  await page.route('**/api/manifest*', (r) =>
    r.fulfill({
      json: {
        entries: [{ name: 'Sunset.wav', path, mtime: 1700000000, size: audio.length, is_dir: false }],
        root: '/',
        truncated: false,
      },
    }),
  )
  await page.route('**/files/**', async (r) => {
    const start = Number((await r.request().headerValue('range'))?.match(/bytes=(\d+)/)?.[1] || 0)
    return r.fulfill({
      status: 206,
      headers: {
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${audio.length - 1}/${audio.length}`,
      },
      body: audio.subarray(start),
      contentType: 'audio/wav',
    })
  })
  await page.route('**/api/usb', (r) => r.fulfill({ json: { enabled: false } }))
  let state = { version: 1 }
  await page.route('**/api/host/state', (r) => {
    if (r.request().method() === 'PUT') state = r.request().postDataJSON() as typeof state
    return r.fulfill({ json: state })
  })
  const url = new URL('/feed.xml', baseURL).href
  const titles = ['Dawn', 'Sunset']
  const proxy = '**/api/podcasts/proxy?*'
  let checks = 0
  const start = Date.now()
  await page.clock.setFixedTime(start)
  let directRequests = 0
  await page.route(url, (r) => {
    directRequests++
    return r.abort()
  })
  await page.route(proxy, (r) => {
    checks++
    return r.fulfill({
      contentType: 'application/xml',
      body:
        '<rss><channel><title>Sky</title><description>Daily episodes</description>' +
        titles
          .map(
            (title) =>
              '<item><title>' + title + '</title><enclosure url="https://example.test/' + title + '.mp3"/></item>',
          )
          .join('') +
        '</channel></rss>',
    })
  })
  const jobs: string[] = []
  await page.route('**/api/podcasts/downloads', (r) =>
    r.fulfill({
      json: {
        jobs: jobs.map((title, id) => ({
          title,
          id,
          state: 'queued',
          file: '/Podcasts/Sky/' + title + '.mp3',
          downloaded: 0,
          total: 1,
        })),
      },
    }),
  )
  await page.route('**/api/podcasts/download', (r) => {
    jobs.push((r.request().postDataJSON() as { title: string }).title)
    return r.fulfill({ json: { ok: true } })
  })
  await english(page)
  await page.goto('/#/podcasts')
  const main = page.locator('#main')
  const button = (name: string) => main.getByRole('button', { name, exact: true })
  await expect(main.getByText('Sunset', { exact: true })).toBeVisible()
  await main.getByRole('searchbox').fill(url)
  await button('Search').click()
  await expect(main.getByText('Daily episodes')).toBeVisible()
  expect(directRequests).toBe(0)
  await button('Subscribe').click()
  await expect.poll(() => state).toMatchObject({ podcastSubscriptions: [{ description: 'Daily episodes' }] })
  await main.getByRole('switch').click()
  expect(jobs).toEqual([])
  titles.unshift('Sunrise')
  await expect(button('Refresh')).toBeDisabled()
  await page.goto('/#/podcasts')
  const badge = main.getByRole('img', { name: 'New episodes' })
  await expect(badge).toHaveCount(0)
  await page.clock.setFixedTime(start + 6 * 3600000 - 1)
  await page.reload()
  const show = main.getByRole('button', { name: /Sky/ }).first()
  await show.click()
  await expect(main.getByText('Dawn')).toBeVisible()
  expect(checks).toBe(1)
  await page.goto('/#/podcasts')
  await page.clock.setFixedTime(start + 6 * 3600000)
  await page.reload()
  await expect(badge).toHaveCount(1)
  await show.click()
  await expect(main.getByText('Sunrise')).toBeVisible()
  await expect
    .poll(() => state)
    .toMatchObject({
      podcastSubscriptions: [
        { lastCheckedAt: start + 6 * 3600000, lastOpenedAt: start + 6 * 3600000, hasNewEpisodes: false },
      ],
    })
  await page.goto('/#/podcasts')
  await expect(badge).toHaveCount(0)
  await show.click()
  expect(checks).toBe(2)
  await expect.poll(() => jobs).toEqual(['Sunrise'])
  await button('Downloaded').click()
  await expect(main.getByText('Dawn')).toHaveCount(0)
  await button('Mark as played').click()
  await button('Unplayed').click()
  await expect(main.getByText('Sunset')).toHaveCount(0)
  await button('All').click()
  await button('Mark as unplayed').click()
  await button('Play Sunset').click()
  await expect(button('Pause Sunset')).toBeVisible()
  await button('Forward 30 seconds').click()
  await main.getByLabel('Playback speed').selectOption('1.5')
  await main.getByLabel('Sleep timer').selectOption('15')
  await button('Pause Sunset').click()
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            JSON.parse(localStorage.getItem('disc.podcast.progress.v1') || '[]') as [string, { position: number }][]
          ).find(([key]) => key.endsWith('/Sunset.wav'))?.[1].position,
      ),
    )
    .toBeGreaterThanOrEqual(30000)
  expect(await main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await button('Download to player Dawn').click()
  await expect.poll(() => jobs).toEqual(['Sunrise', 'Dawn'])
  await page.reload()
  await expect(main.getByText(/Continue listening.*0:3/)).toBeVisible()
  await expect(main.getByLabel('Playback speed')).toHaveValue('1.5')
  await page.goto('/#/')
  const homePodcasts = main.getByRole('region', { name: 'Podcasts', exact: true })
  await expect(homePodcasts.getByRole('heading', { name: 'Sunset' })).toBeVisible()
  await homePodcasts.getByRole('button', { name: 'Continue listening' }).click()
  await expect(homePodcasts.getByRole('button', { name: 'Pause' })).toBeVisible()
  await expect
    .poll(async () => Number(await homePodcasts.getByRole('progressbar').getAttribute('value')))
    .toBeGreaterThanOrEqual(30000)
  await homePodcasts.getByRole('button', { name: 'Pause' }).click()
  await page.goto('/#/podcast-downloads')
  await expect(main.getByText('Dawn')).toBeVisible()
})

test('RSS falls back to the browser on older Hosts and reports oversized feeds', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const url = new URL('/public-feed.xml', baseURL).href
  await page.route('**/api/podcasts/proxy?*', (r) => r.fulfill({ status: 502 }))
  await page.route(url, (r) =>
    r.fulfill({ contentType: 'application/xml', body: '<rss><channel><title>Fallback show</title></channel></rss>' }),
  )
  await english(page)
  await page.goto('/#/podcasts')
  const main = page.locator('#main')
  await main.getByRole('searchbox').fill(url)
  await main.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(main.getByRole('heading', { name: 'Fallback show' })).toBeVisible()
  await page.route('**/api/podcasts/proxy?*', (r) => r.fulfill({ status: 413 }))
  await page.route(url, (r) => r.abort())
  await main.getByRole('button', { name: 'Refresh' }).click()
  await expect(main.getByRole('status')).toContainText('4 MiB')
})

test('saved descriptions and controls stay in place while RSS updates', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const feedUrl = 'https://example.test/sky.xml'
  const entry = { name: 'Sunset.mp3', path: '/Podcasts/Sky/Sunset.mp3', mtime: 1700000000, size: 512, is_dir: false }
  await page.route('**/api/manifest*', (r) => r.fulfill({ json: { entries: [entry], root: '/', truncated: false } }))
  await page.route('**/files/**', (r) => r.fulfill({ body: Buffer.alloc(512) }))
  await page.route('**/api/usb', (r) => r.fulfill({ json: { enabled: false } }))
  await page.route(new URL('/', baseURL).href, async (r) => {
    const response = await r.fetch()
    await r.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  let description = 'Previously saved'
  const updated = 'New description with extra lines. '.repeat(24).trim()
  await page.route('**/api/host/state', (r) => {
    if (r.request().method() === 'PUT') {
      const payload = r.request().postDataJSON() as { podcastSubscriptions: { description: string }[] }
      description = payload.podcastSubscriptions[0].description
    }
    return r.fulfill({
      json: { version: 1, podcastSubscriptions: [{ title: 'Sky', feedUrl, description, author: 'Studio' }] },
    })
  })
  let release!: () => void
  const delay = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/podcasts/proxy?*', async (r) => {
    await delay
    await r.fulfill({
      contentType: 'application/xml',
      body: '<rss><channel><title>Sky</title><description>' + updated + '</description></channel></rss>',
    })
  })
  await english(page)
  await page.goto('/#/podcasts')
  const main = page.locator('#main')
  await expect(main.getByText('Sunset', { exact: true })).toBeVisible()
  await main.getByRole('button', { name: /Sky/ }).first().click()
  const refresh = main.getByRole('button', { name: 'Refresh' })
  const positions = () =>
    main
      .locator('button[aria-label="Refresh"],button[role=switch],h2,button[aria-label="Play Sunset"]')
      .evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().top))
  await expect(refresh).toBeDisabled()
  await expect(main.getByText('Previously saved')).toBeVisible()
  await main.getByRole('button', { name: 'Downloaded', exact: true }).click()
  await expect(main.getByRole('button', { name: 'Play Sunset' })).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => true))
  const before = await positions()
  release()
  await expect(main.getByText(updated)).toBeVisible()
  await expect(refresh).toBeDisabled()
  await expect.poll(() => description).toBe(updated)
  expect(await positions()).toEqual(before)
})

test('the Host throttles each show independently and old releases stay unmarked', async ({ page, baseURL }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  const now = Date.now()
  await page.clock.setFixedTime(now)
  const hour = 3600000
  const feeds = ['Recent', 'Due', 'Archive'].map((title, i) => ({
    title,
    feedUrl: 'https://example.test/' + title + '.xml',
    lastOpenedAt: now - 7 * hour,
    lastCheckedAt: now - (i ? 7 : 2) * hour,
    latestEpisodeId: 'old',
    latestPublishedAt: now - 10 * hour,
  }))
  let state = { version: 1, podcastSubscriptions: feeds }
  await page.route(new URL('/', baseURL).href, async (r) => {
    const response = await r.fetch()
    await r.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  await page.route('**/api/host/state', (r) => {
    if (r.request().method() === 'PUT') state = r.request().postDataJSON() as typeof state
    return r.fulfill({ json: state })
  })
  await page.route('**/api/usb', (r) => r.fulfill({ json: { enabled: false } }))
  await page.route('**/api/manifest*', (r) => r.fulfill({ json: { entries: [], root: '/', truncated: false } }))
  const requests: string[] = []
  await page.route('**/api/podcasts/proxy?*', (r) => {
    const url = new URL(r.request().url()).searchParams.get('url') || ''
    requests.push(url)
    const date = new Date(now - (url.includes('Due') ? 1 : 9) * hour).toUTCString()
    return r.fulfill({
      contentType: 'application/xml',
      body:
        '<rss><channel><title>News</title><item><pubDate>' +
        date +
        '</pubDate><guid>new</guid><enclosure url="https://example.test/1.mp3"/></item></channel></rss>',
    })
  })
  await english(page)
  await page.goto('/#/podcasts')
  const main = page.locator('#main')
  await expect.poll(() => state.podcastSubscriptions[2].lastCheckedAt).toBe(now)
  expect(requests).toEqual(feeds.slice(1).map((s) => s.feedUrl))
  await expect(main.getByRole('img', { name: 'New episodes' })).toHaveCount(1)
  await expect(main.getByRole('button', { name: /Due/ }).getByRole('img', { name: 'New episodes' })).toBeVisible()
  await main.getByRole('button', { name: /Recent/ }).click()
  await expect(main.getByText(/Next check at/)).toBeVisible()
  expect(requests).toHaveLength(2)
})
