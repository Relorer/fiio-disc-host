import { expect } from '@playwright/test'
import { test } from './fixtures'

test.beforeEach(async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
})

test('a gateway advertising pairing still plays in the browser without a popup', async ({ page }) => {
  await page.goto('/#/album/Inner%20Space/Forma')
  await page.getByRole('button', { name: 'Play Weightless', exact: true }).click()
  await expect(page.getByTestId('toggle')).toHaveAccessibleName('Pause')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'DISC connection', includeHidden: true })).toHaveCount(0)
  await expect(page.getByText('Connect your DISC', { exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Serial number', { exact: true })).toHaveCount(0)
})

test('a reachable Host plays a track without opening a connection dialog', async ({ page, request }) => {
  await page.route(/\/$/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const path = '/Music/Test.wav'
  const listing = await request.get('/api/data/tracks?limit=1')
  const { columns, rows } = (await listing.json()) as { columns: string[]; rows: string[][] }
  const fixture = rows[0][columns.indexOf('PATH')].split('/').map(encodeURIComponent).join('/')
  await page.route('**/files/Music/Test.wav', async (route) => {
    await route.fulfill({
      response: await route.fetch({ url: new URL(`/api/media/audio${fixture}`, route.request().url()).href }),
    })
  })
  await page.route('**/api/manifest*', (route) =>
    route.fulfill({
      json: {
        entries: [{ path, name: 'Test.wav', size: 240044, mtime: 1, is_dir: false }],
        root: '/',
        truncated: false,
      },
    }),
  )

  await page.goto('/#/tracks')
  await page.getByRole('button', { name: 'Play Test', exact: true }).click()
  await expect(page.getByTestId('toggle')).toHaveAccessibleName('Pause')
  await expect(page.getByRole('button', { name: 'DISC connection', includeHidden: true })).toHaveCount(0)
  await expect(page.getByText('Connect your DISC', { exact: true })).toHaveCount(0)
})

function longWav(seconds: number): Buffer {
  const rate = 8000
  const audio = Buffer.alloc(44 + rate * seconds)
  audio.write('RIFF', 0)
  audio.writeUInt32LE(audio.length - 8, 4)
  audio.write('WAVEfmt ', 8)
  audio.writeUInt32LE(16, 16)
  audio.writeUInt16LE(1, 20)
  audio.writeUInt16LE(1, 22)
  audio.writeUInt32LE(rate, 24)
  audio.writeUInt32LE(rate, 28)
  audio.writeUInt16LE(1, 32)
  audio.writeUInt16LE(8, 34)
  audio.write('data', 36)
  audio.writeUInt32LE(audio.length - 44, 40)
  return audio
}

test('a Host receives playback pings for buffered audio and none after pause', async ({ page, request }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock Host only')
  await page.clock.install()
  await page.addInitScript(() => {
    const probe = window as Window & { __playedAudio?: HTMLMediaElement }
    const play = Reflect.get(HTMLMediaElement.prototype, 'play')
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      probe.__playedAudio = this
      return play.call(this)
    }
  })
  await page.route(/\/$/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const path = '/Music/Long.wav'
  const audio = longWav(120)
  await page.route('**/api/manifest*', (route) =>
    route.fulfill({
      json: {
        entries: [{ path, name: 'Long.wav', size: audio.length, mtime: 1, is_dir: false }],
        root: '/',
        truncated: false,
      },
    }),
  )
  await page.route('**/files/**', async (route) => {
    const range = await route.request().headerValue('range')
    const match = range?.match(/bytes=(\d+)-(\d*)/)
    const headers = { 'accept-ranges': 'bytes', 'content-type': 'audio/wav' }
    if (!match) {
      return route.fulfill({ headers, body: audio })
    }
    const start = Number(match[1])
    const end = match[2] ? Math.min(Number(match[2]), audio.length - 1) : audio.length - 1
    const body = audio.subarray(start, end + 1)
    return route.fulfill({
      status: 206,
      headers: {
        ...headers,
        'content-range': `bytes ${start}-${end}/${audio.length}`,
        'content-length': String(body.length),
      },
      body,
    })
  })
  type Ping = { method: string; body: string | null; origin: string | null }
  const pings = async () => (await (await request.get('/__mock/playback-pings')).json()) as Ping[]
  await request.delete('/__mock/playback-pings')

  await page.goto('/#/tracks')
  await page.getByRole('button', { name: 'Play Long', exact: true }).click()
  const toggle = page.getByTestId('toggle')
  await expect(toggle).toHaveAccessibleName('Pause')

  await expect.poll(async () => (await pings()).length).toBe(1)
  expect((await pings())[0]).toEqual({ method: 'POST', body: null, origin: new URL(page.url()).origin })

  const media = () =>
    page.evaluate(() => {
      const element = (window as Window & { __playedAudio?: HTMLAudioElement }).__playedAudio
      const buffered = element?.buffered
      return {
        src: element?.currentSrc ?? '',
        paused: element?.paused ?? true,
        duration: element?.duration ?? 0,
        bufferedEnd: buffered && buffered.length ? buffered.end(buffered.length - 1) : 0,
      }
    })
  await expect
    .poll(async () => {
      const state = await media()
      return { paused: state.paused, duration: Math.round(state.duration), buffered: state.bufferedEnd >= 60 }
    })
    .toEqual({ paused: false, duration: 120, buffered: true })
  expect(decodeURIComponent(new URL((await media()).src).pathname)).toBe(`/files${path}`)

  await page.clock.fastForward(20_000)
  await expect.poll(async () => (await pings()).length).toBe(2)
  await page.waitForTimeout(100)
  await page.clock.fastForward(20_000)
  await expect.poll(async () => (await pings()).length).toBe(3)

  await toggle.click()
  await expect(toggle).toHaveAccessibleName('Play')
  await page.clock.fastForward(60_000)
  await page.waitForTimeout(400)
  expect(await pings()).toHaveLength(3)
})

test('a missing gateway offers retry without offering pairing', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  let releaseHealth!: () => void
  const healthPending = new Promise<void>((resolve) => (releaseHealth = resolve))
  await page.route('**/api/health', async (route) => {
    await healthPending
    await route.fulfill({ status: 404 })
  })

  await page.goto('/#/tracks')
  await expect(page.getByRole('main')).toBeVisible()
  const connection = page.getByRole('button', { name: 'DISC connection', includeHidden: true })
  try {
    await expect(connection).toHaveCount(0)
  } finally {
    releaseHealth()
  }

  await expect(page.getByRole('heading', { name: 'The DISC service does not answer.' })).toBeVisible()
  await expect(connection).toHaveCount(0)
  const retryResponse = page.waitForResponse('**/api/health')
  await page.getByRole('button', { name: 'Try again' }).click()
  expect((await retryResponse).status()).toBe(404)
  await expect(page.getByText('Connect your DISC', { exact: true })).toHaveCount(0)
})
