import { expect, type Page } from '@playwright/test'
import { test } from './fixtures'
import { external, openSettings, watchErrors } from './helpers'

test.skip(() => external, 'Wave tuning uses the mock gateway library')

const MOCK_ROOT = '/tmp/sdcard'
const cardPath = (artist: string, album: string, track: number, title: string) =>
  `${MOCK_ROOT}/${artist} - ${album}/${String(track).padStart(2, '0')} ${title}.flac`

const TRACK = {
  leto: {
    title: 'Лето внутри',
    artist: 'Поля',
    album: 'Лето внутри',
    genre: 'Indie',
    path: cardPath('Поля', 'Лето внутри', 1, 'Лето внутри'),
  },
  windowSeat: {
    title: 'Window Seat',
    artist: 'Mira Sol',
    album: 'Blue Hours',
    genre: 'Jazz',
    path: cardPath('Mira Sol', 'Blue Hours', 3, 'Window Seat'),
  },
  orbit: {
    title: 'Orbit',
    artist: 'Forma',
    album: 'Inner Space',
    genre: 'Ambient',
    path: cardPath('Forma', 'Inner Space', 1, 'Orbit'),
  },
  firstLight: {
    title: 'First Light',
    artist: 'Northline',
    album: 'Afterglow',
    genre: 'Electronic',
    path: cardPath('Northline', 'Afterglow', 1, 'First Light'),
  },
  afterglow: {
    title: 'Afterglow',
    artist: 'Northline',
    album: 'Afterglow',
    genre: 'Electronic',
    path: cardPath('Northline', 'Afterglow', 2, 'Afterglow'),
  },
  velvetSeason: {
    title: 'Velvet Season',
    artist: 'June & the City',
    album: 'Velvet Season',
    genre: 'Soul',
    path: cardPath('June & the City', 'Velvet Season', 1, 'Velvet Season'),
  },
  anOpenDoor: {
    title: 'An Open Door',
    artist: 'Mira Sol',
    album: 'Blue Hours',
    genre: 'Jazz',
    path: cardPath('Mira Sol', 'Blue Hours', 4, 'An Open Door'),
  },
} as const

const LIKED = [TRACK.windowSeat.path, TRACK.leto.path]
const STATS = [
  { ...TRACK.orbit, plays: 5 },
  { ...TRACK.firstLight, plays: 1 },
]

/**
 * Deterministic library fixture: the mock collection's tracks, seeded likes/stats in the
 * browser stores (the mock gateway keeps no Host state), a fixed Math.random so jitter and
 * roulette are repeatable, and a probe of the real audio element's source and events.
 */
async function openFixture(page: Page, language: 'en' | 'ru' = 'en'): Promise<void> {
  await page.route('**/api/host/state', (route) => route.fulfill({ json: { version: 1 } }))
  await page.addInitScript(
    ({ language, liked, stats }) => {
      if (!localStorage.getItem('disc-player.language')) localStorage.setItem('disc-player.language', language)
      // Fix jitter (0.7 + 0.6 × 0) and the top-12 roulette roll (0) so every draw is exact.
      Math.random = () => 0
      const old = 1_700_000_000_000
      const byPath: Record<
        string,
        {
          path: string
          title: string
          artist: string
          album: string
          genre: string
          plays: number
          totalMs: number
          lastPlayedAt: number
        }
      > = {}
      for (const item of stats)
        byPath[item.path] = {
          path: item.path,
          title: item.title,
          artist: item.artist,
          album: item.album,
          genre: item.genre,
          plays: item.plays,
          totalMs: item.plays * 180_000,
          lastPlayedAt: old,
        }
      const byDay = {}
      localStorage.setItem(
        'fiio-disc-host.state.v1',
        JSON.stringify({
          version: 1,
          likes: liked,
          playlists: [],
          listeningStats: { byPath, byDay },
          updatedAt: 1,
        }),
      )
      localStorage.setItem('fiio-disc-host.stats.v1', JSON.stringify({ version: 1, byPath, byDay }))

      const probe = window as Window & {
        __waveAudio?: { type: string; src: string }[]
        __waveDeck?: HTMLAudioElement
      }
      probe.__waveAudio = []
      window.Audio = class extends Audio {
        constructor(src?: string) {
          super(src)
          this.addEventListener('loadstart', () => {
            probe.__waveAudio?.push({ type: 'loadstart', src: this.src })
          })
          this.addEventListener('playing', () => {
            probe.__waveDeck = this
            document.body.dataset.sounding = this.currentSrc
            probe.__waveAudio?.push({ type: 'playing', src: this.currentSrc })
          })
          this.addEventListener('pause', () => {
            probe.__waveAudio?.push({ type: 'pause', src: this.currentSrc })
          })
        }
      }
    },
    { language, liked: LIKED, stats: STATS },
  )
  await page.goto('/#/')
}

interface AudioProbe {
  src: string
  eventSrc: string
  paused: boolean
  position: number
  events: string[]
}

async function audioProbe(page: Page): Promise<AudioProbe> {
  return page.evaluate(() => {
    const probe = window as Window & {
      __waveDeck?: HTMLAudioElement
      __waveAudio?: { type: string; src: string }[]
    }
    const deck = probe.__waveDeck
    const pathname = (value: string | null | undefined) => {
      if (!value) return ''
      try {
        return decodeURIComponent(new URL(value, location.href).pathname)
      } catch {
        return ''
      }
    }
    return {
      src: pathname(deck?.currentSrc),
      eventSrc: pathname(document.body.dataset.sounding),
      paused: deck?.paused ?? true,
      position: deck?.currentTime ?? 0,
      events: (probe.__waveAudio ?? []).map((event) => event.type),
    }
  })
}

const audioPath = (path: string) => `/api/media/audio${path}`

async function expectSounding(page: Page, track: { path: string }): Promise<void> {
  const expected = audioPath(track.path)
  await expect
    .poll(async () => {
      const probe = await audioProbe(page)
      return { src: probe.src, eventSrc: probe.eventSrc, paused: probe.paused }
    })
    .toEqual({ src: expected, eventSrc: expected, paused: false })
  await expect.poll(async () => (await audioProbe(page)).position).toBeGreaterThan(0)
}

const panel = (page: Page) => page.getByTestId('wave-preferences')
const axis = (page: Page, legend: string) =>
  panel(page)
    .locator('fieldset')
    .filter({ has: page.locator('legend', { hasText: legend }) })
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const chip = (page: Page, legend: string, label: string) =>
  axis(page, legend)
    .locator('label')
    .filter({ hasText: new RegExp(`^\\s*${escape(label)}\\s*$`) })

async function choose(page: Page, legend: string, label: string): Promise<void> {
  const option = chip(page, legend, label)
  await option.click()
  await expect(option.locator('input')).toBeChecked()
}

async function expectChecked(page: Page, legend: string, label: string): Promise<void> {
  await expect(panel(page)).toBeVisible()
  await expect(chip(page, legend, label).locator('input')).toBeChecked()
}

const feature = (page: Page) => page.getByRole('main').getByRole('region', { name: 'My Wave', exact: true })
const rows = (page: Page) =>
  page
    .getByRole('main')
    .getByRole('row')
    .filter({ has: page.locator('[data-track-open]') })

async function queueTitles(page: Page): Promise<string[]> {
  return (await rows(page).locator('[data-track-open]').allInnerTexts()).map((title) => title.trim())
}

type Profile = readonly (readonly [legend: string, label: string])[]
const PROFILE_A: Profile = [
  ['Mood', 'Calm'],
  ['Language', 'Russian'],
  ['Familiar & new', 'Favorites'],
  ['Activity', 'Sleep'],
]
const PROFILE_B: Profile = [
  ['Mood', 'Energetic'],
  ['Language', 'Foreign'],
  ['Familiar & new', 'Discovery'],
  ['Activity', 'Workout'],
]
const NEUTRAL: Profile = [
  ['Mood', 'Any'],
  ['Language', 'Any'],
  ['Familiar & new', 'Balanced'],
  ['Activity', 'Any'],
]

async function chooseProfile(page: Page, profile: Profile): Promise<void> {
  for (const [legend, label] of profile) await choose(page, legend, label)
}

async function expectProfile(page: Page, profile: Profile): Promise<void> {
  for (const [legend, label] of profile) await expectChecked(page, legend, label)
}

test('tunes My Wave across all four axes, retunes a paused wave, plays Next and keeps the profile', async ({
  page,
}) => {
  const errors = watchErrors(page)
  await openFixture(page)

  // Open My Wave from Home through its tuning link.
  const wave = page.getByRole('region', { name: 'My Wave', exact: true })
  await expect(wave).toBeVisible()
  await wave.getByRole('link', { name: 'Tune wave' }).click()
  await expect(page).toHaveURL(/#\/wave$/)

  // All four preference groups are visible.
  await expect(panel(page)).toBeVisible()
  for (const legend of ['Mood', 'Language', 'Familiar & new', 'Activity'])
    await expect(panel(page).getByText(legend, { exact: true })).toBeVisible()
  await expect(panel(page).locator('fieldset')).toHaveCount(4)

  // Profile A: calm Russian favorites for sleep.
  await chooseProfile(page, PROFILE_A)
  await expectProfile(page, PROFILE_A)
  const firstA = TRACK.leto
  await expect(feature(page).locator('h2')).toHaveText(firstA.title)
  await expect
    .poll(() => queueTitles(page))
    .toEqual(['Orbit', 'Window Seat', 'Weightless', 'Meridian Line', 'Inner Space', 'Вишнёвый сад', 'Still Here'])

  // Start: the real audio element plays the featured track, and the tail fills from profile A.
  await feature(page).getByRole('button', { name: 'Start My Wave' }).click()
  await expect(feature(page).getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(feature(page).locator('h2')).toHaveText(firstA.title)
  await expectSounding(page, firstA)
  await expect
    .poll(() => queueTitles(page))
    .toEqual([
      'Orbit',
      'Window Seat',
      'Weightless',
      'Meridian Line',
      'Inner Space',
      'Вишнёвый сад',
      'Still Here',
      'Там, где свет',
    ])

  // Pause and remember the sounding track's identity and position.
  await feature(page).getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(feature(page).getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  await expect.poll(async () => (await audioProbe(page)).paused).toBe(true)
  const paused = await audioProbe(page)
  expect(paused.src).toBe(audioPath(firstA.path))

  // Retune on pause: the current track stays put, the old tail is replaced by profile B's tracks.
  await chooseProfile(page, PROFILE_B)
  await expectProfile(page, PROFILE_B)
  await expect(feature(page).locator('h2')).toHaveText(firstA.title)
  await expect
    .poll(() => queueTitles(page))
    .toEqual([
      'Afterglow',
      'Patterns',
      'Somewhere, Slowly',
      'Side by Side',
      'Stay a Little Longer',
      'In Between',
      'Night Drive',
      'A New Shape',
    ])
  const retuned = await audioProbe(page)
  expect(retuned.src).toBe(audioPath(firstA.path))
  expect(retuned.paused).toBe(true)
  expect(Math.abs(retuned.position - paused.position)).toBeLessThan(0.05)
  expect(retuned.events.filter((event) => event === 'playing')).toHaveLength(
    paused.events.filter((event) => event === 'playing').length,
  )

  // The actual Next plays a new-profile track, audible by its file path.
  await feature(page).getByRole('button', { name: 'Next', exact: true }).click()
  const next = TRACK.velvetSeason
  await expect(feature(page).locator('h2')).toHaveText(next.title)
  await expectSounding(page, next)
  await expect
    .poll(() => queueTitles(page))
    .toEqual(['Daybreak', 'Opening', 'Wide Open', 'Hallway', 'Good Things', 'Closing', 'Better Days', 'Encore'])

  // Reload keeps the saved profile and the wave picks from it again.
  await page.reload()
  await expectProfile(page, PROFILE_B)
  await expect(feature(page).locator('h2')).toHaveText('Afterglow')
  expect((await audioProbe(page)).paused).toBe(true)

  // Reset restores the defaults and the neutral preview choice.
  await panel(page).getByRole('button', { name: 'Reset', exact: true }).click()
  await expectProfile(page, NEUTRAL)
  await expect(feature(page).locator('h2')).toHaveText(TRACK.windowSeat.title)
  await expect
    .poll(() => queueTitles(page))
    .toEqual(['Golden', 'Blue Hours', 'Лето внутри', 'Волны', 'Вишнёвый сад', 'На другом берегу', 'Там, где свет'])
  expect(errors).toEqual([])
})

test('changing Wave preferences leaves an ordinary playback queue untouched', async ({ page }, info) => {
  await openFixture(page)

  // Start a normal album queue (not a wave) at Window Seat.
  await page.goto('/#/album/Blue%20Hours')
  await page.getByRole('button', { name: 'Play Window Seat', exact: true }).click()
  await expectSounding(page, TRACK.windowSeat)
  await expect(page.getByTestId('track-title')).toHaveText('Window Seat')

  // Change the wave profile while the normal queue plays.
  await page.goto('/#/wave')
  await expect(panel(page)).toBeVisible()
  await chooseProfile(page, PROFILE_B)
  await expectProfile(page, PROFILE_B)

  // The ordinary queue keeps playing its own track, then advances to its own next track.
  const playing = await audioProbe(page)
  expect(playing.src).toBe(audioPath(TRACK.windowSeat.path))
  expect(playing.paused).toBe(false)
  await expect(page.getByTestId('track-title')).toHaveText('Window Seat')

  if (info.project.name === 'phone') {
    await page.getByRole('button', { name: 'Open Now Playing panel' }).click()
    const now = page.getByRole('complementary', { name: 'Player view' })
    await now.getByRole('button', { name: 'Next track' }).click()
  } else {
    await page.getByRole('region', { name: 'Player', exact: true }).getByRole('button', { name: 'Next track' }).click()
  }
  await expectSounding(page, TRACK.anOpenDoor)
  await expect(page.getByTestId('track-title')).toHaveText('An Open Door')
})

test('switching the interface to English translates the Wave settings labels and choices', async ({ page }) => {
  await openFixture(page, 'ru')
  await page.goto('/#/wave')

  // Russian labels and a selected non-default value.
  await expect(panel(page)).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: 'Моя волна' })).toBeVisible()
  await expect(panel(page).getByText('Настройки волны', { exact: true })).toBeVisible()
  for (const legend of ['Настроение', 'Язык', 'Знакомое и новое', 'Занятие'])
    await expect(panel(page).getByText(legend, { exact: true })).toBeVisible()
  await expect(panel(page).getByRole('button', { name: 'Сбросить', exact: true })).toBeVisible()
  await choose(page, 'Настроение', 'Спокойное')
  await expectChecked(page, 'Настроение', 'Спокойное')

  // Switch to English in the appearance settings.
  await openSettings(page)
  await page.getByTestId('settings-appearance').getByRole('button', { name: 'English', exact: true }).click()
  await page.goto('/#/wave')

  // The same controls and chosen value now read in English.
  await expect(panel(page)).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: 'My Wave' })).toBeVisible()
  await expect(panel(page).getByText('Wave settings', { exact: true })).toBeVisible()
  for (const legend of ['Mood', 'Language', 'Familiar & new', 'Activity'])
    await expect(panel(page).getByText(legend, { exact: true })).toBeVisible()
  await expect(panel(page).getByRole('button', { name: 'Reset', exact: true })).toBeVisible()
  await expectChecked(page, 'Mood', 'Calm')
  await expect(panel(page).getByText('Energetic', { exact: true })).toBeVisible()
  await expect(panel(page).getByText('Balanced', { exact: true })).toBeVisible()
})
