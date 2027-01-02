import { expect, type Page } from '@playwright/test'
import { test } from './fixtures'
import { external, openSettings, watchErrors } from './helpers'
import { waveLocalRecord, type WaveSeedEntry } from './waveFixtures'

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
    durationMs: 252_000,
    addedAt: 1_790_006_000,
  },
  windowSeat: {
    title: 'Window Seat',
    artist: 'Mira Sol',
    album: 'Blue Hours',
    genre: 'Jazz',
    path: cardPath('Mira Sol', 'Blue Hours', 3, 'Window Seat'),
    durationMs: 210_000,
    addedAt: 1_790_002_002,
  },
  orbit: {
    title: 'Orbit',
    artist: 'Forma',
    album: 'Inner Space',
    genre: 'Ambient',
    path: cardPath('Forma', 'Inner Space', 1, 'Orbit'),
    durationMs: 261_000,
    addedAt: 1_790_003_000,
  },
  firstLight: {
    title: 'First Light',
    artist: 'Northline',
    album: 'Afterglow',
    genre: 'Electronic',
    path: cardPath('Northline', 'Afterglow', 1, 'First Light'),
    durationMs: 150_000,
    addedAt: 1_790_000_000,
  },
  afterglow: {
    title: 'Afterglow',
    artist: 'Northline',
    album: 'Afterglow',
    genre: 'Electronic',
    path: cardPath('Northline', 'Afterglow', 2, 'Afterglow'),
    durationMs: 203_000,
    addedAt: 1_790_000_001,
  },
  velvetSeason: {
    title: 'Velvet Season',
    artist: 'June & the City',
    album: 'Velvet Season',
    genre: 'Soul',
    path: cardPath('June & the City', 'Velvet Season', 1, 'Velvet Season'),
    durationMs: 178_000,
    addedAt: 1_790_004_000,
  },
  anOpenDoor: {
    title: 'An Open Door',
    artist: 'Mira Sol',
    album: 'Blue Hours',
    genre: 'Jazz',
    path: cardPath('Mira Sol', 'Blue Hours', 4, 'An Open Door'),
    durationMs: 263_000,
    addedAt: 1_790_002_003,
  },
  volny: {
    title: 'Волны',
    artist: 'Берег',
    album: 'Тихий океан',
    genre: 'Indie',
    path: cardPath('Берег', 'Тихий океан', 1, 'Волны'),
    durationMs: 261_000,
    addedAt: 1_790_001_000,
  },
} as const

const CALM_TAGS = { 137: 0.8, 279: 0.8, 246: 0.65, 271: 0.75, 2: 0.5 }
const ENERGETIC_TAGS = { 137: 0.8, 280: 0.75, 245: 0.6, 274: 0.5, 0: 0.5 }

const WAVE_SEED: WaveSeedEntry[] = [
  {
    path: TRACK.leto.path,
    durationMs: TRACK.leto.durationMs,
    addedAt: TRACK.leto.addedAt,
    ast: CALM_TAGS,
    language: 'ru',
    lyrics: 'confident',
    lidSource: 'lyrics',
  },
  {
    path: TRACK.orbit.path,
    durationMs: TRACK.orbit.durationMs,
    addedAt: TRACK.orbit.addedAt,
    ast: { ...CALM_TAGS, 2: 0, 0: 0.4 },
    language: 'foreign',
    lyrics: 'absent',
  },
  {
    path: TRACK.windowSeat.path,
    durationMs: TRACK.windowSeat.durationMs,
    addedAt: TRACK.windowSeat.addedAt,
    ast: ENERGETIC_TAGS,
    language: 'foreign',
    lyrics: 'absent',
  },
  {
    path: TRACK.afterglow.path,
    durationMs: TRACK.afterglow.durationMs,
    addedAt: TRACK.afterglow.addedAt,
    ast: ENERGETIC_TAGS,
    language: 'foreign',
    lyrics: 'absent',
  },
  {
    path: TRACK.velvetSeason.path,
    durationMs: TRACK.velvetSeason.durationMs,
    addedAt: TRACK.velvetSeason.addedAt,
    ast: ENERGETIC_TAGS,
    language: 'foreign',
    lyrics: 'absent',
  },
]

/** Seeds the local Wave index from the same origin before the app boots. */
async function seedWaveIndex(page: Page): Promise<void> {
  const record = waveLocalRecord(WAVE_SEED)
  await page.goto('/api/health')
  await page.evaluate(async (value) => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('disc-player', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('cache')
      request.onerror = () => reject(new Error(String(request.error)))
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction('cache', 'readwrite')
        tx.objectStore('cache').put(value, 'wave-index-v1')
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(new Error(String(tx.error)))
      }
    })
  }, record)
}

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
  await seedWaveIndex(page)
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
const DEFAULTS: Profile = [
  ['Mood', 'Any'],
  ['Language', 'Auto (Foreign)'],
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
    .toEqual(['Orbit', 'Meridian Line', 'Weightless', 'Blue Hours', 'Golden', 'Almost Sunday', 'Inner Space'])

  // Start: the real audio element plays the featured track, and the tail fills from profile A.
  await feature(page).getByRole('button', { name: 'Start My Wave' }).click()
  await expect(feature(page).getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(feature(page).locator('h2')).toHaveText(firstA.title)
  await expectSounding(page, firstA)
  await expect
    .poll(() => queueTitles(page))
    .toEqual([
      'Orbit',
      'Meridian Line',
      'Weightless',
      'Blue Hours',
      'Golden',
      'Almost Sunday',
      'Inner Space',
      'An Open Door',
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
      'Velvet Season',
      'Window Seat',
      'Golden',
      'Blue Hours',
      'Soft Focus',
      'Patterns',
      'Somewhere, Slowly',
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
  const next = TRACK.volny
  await expect(feature(page).locator('h2')).toHaveText(next.title)
  await expectSounding(page, next)
  await expect.poll(async () => (await queueTitles(page)).length).toBe(8)
  expect(await queueTitles(page)).not.toContain(next.title)

  // Reload keeps the saved profile and the wave picks from it again.
  await page.reload()
  await expectProfile(page, PROFILE_B)
  await expect(feature(page).locator('h2')).toHaveText('Afterglow')
  expect((await audioProbe(page)).paused).toBe(true)

  // Reset restores the defaults: automatic language follows the English interface (foreign).
  await panel(page).getByRole('button', { name: 'Reset', exact: true }).click()
  await expectProfile(page, DEFAULTS)
  await expect(feature(page).locator('h2')).toHaveText(TRACK.windowSeat.title)
  await expect
    .poll(() => queueTitles(page))
    .toEqual(['Afterglow', 'Orbit', 'Velvet Season', 'First Light', 'Patterns', 'Soft Focus', 'Side by Side'])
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

test('automatic language follows the interface until chosen; manual any and reload persist', async ({ page }) => {
  const errors = watchErrors(page)
  await openFixture(page)
  await page.goto('/#/wave')
  await expect(panel(page)).toBeVisible()
  await expectChecked(page, 'Language', 'Auto (Foreign)')
  expect(await page.evaluate(() => localStorage.getItem('fiio-disc-host.wave-preferences.v2'))).toBeNull()

  // Switching the interface before any choice moves the automatic value.
  await openSettings(page)
  await page.getByTestId('settings-appearance').getByRole('button', { name: 'Русский', exact: true }).click()
  await page.goto('/#/wave')
  await expect(panel(page)).toBeVisible()
  await expect(panel(page).getByText('Настройки волны', { exact: true })).toBeVisible()
  await expectChecked(page, 'Язык', 'Авто (Русскоязычные)')
  expect(await page.evaluate(() => localStorage.getItem('fiio-disc-host.wave-preferences.v2'))).toBeNull()

  // Clicking the manual option for the current computed language pins it.
  await choose(page, 'Язык', 'Русскоязычные')
  expect(
    JSON.parse((await page.evaluate(() => localStorage.getItem('fiio-disc-host.wave-preferences.v2'))) ?? 'null'),
  ).toMatchObject({ language: 'ru' })

  // After the choice the interface no longer changes the language.
  await openSettings(page)
  await page.getByTestId('settings-appearance').getByRole('button', { name: 'English', exact: true }).click()
  await page.goto('/#/wave')
  await expect(panel(page)).toBeVisible()
  await expectChecked(page, 'Language', 'Russian')
  await expect(panel(page).getByText('Auto (Foreign)', { exact: true })).toBeVisible()
  expect(await page.locator('input[name="wave-language"][value="auto"]').isChecked()).toBe(false)
  expect(await page.locator('input[name="wave-language"][value="foreign"]').isChecked()).toBe(false)

  // Reload keeps the pinned choice.
  await page.reload()
  await expectChecked(page, 'Language', 'Russian')

  // Manual Any is neutral, persists and ignores the interface language.
  await choose(page, 'Language', 'Any')
  expect(
    JSON.parse((await page.evaluate(() => localStorage.getItem('fiio-disc-host.wave-preferences.v2'))) ?? 'null'),
  ).toMatchObject({ language: 'any' })
  await page.reload()
  await expectChecked(page, 'Language', 'Any')
  await openSettings(page)
  await page.getByTestId('settings-appearance').getByRole('button', { name: 'Русский', exact: true }).click()
  await page.goto('/#/wave')
  await expectChecked(page, 'Язык', 'Любой')
  await expect(panel(page).getByText('Авто (Русскоязычные)', { exact: true })).toBeVisible()
  expect(await page.locator('input[name="wave-language"][value="auto"]').isChecked()).toBe(false)
  expect(errors).toEqual([])
})

test('migrates v1 preferences and Reset does not bring the old key back', async ({ page }) => {
  const errors = watchErrors(page)
  await openFixture(page)
  await page.evaluate(() => {
    localStorage.removeItem('fiio-disc-host.wave-preferences.v2')
    localStorage.setItem(
      'fiio-disc-host.wave-preferences.v1',
      JSON.stringify({ mood: 'calm', language: 'ru', familiarity: 'favorites', activity: 'sleep' }),
    )
  })
  await page.reload()
  await page.goto('/#/wave')
  await expect(panel(page)).toBeVisible()
  await expectChecked(page, 'Mood', 'Calm')
  await expectChecked(page, 'Language', 'Russian')
  await expectChecked(page, 'Familiar & new', 'Favorites')
  await expectChecked(page, 'Activity', 'Sleep')
  const migrated = await page.evaluate(() => ({
    v2: localStorage.getItem('fiio-disc-host.wave-preferences.v2'),
    v1: localStorage.getItem('fiio-disc-host.wave-preferences.v1'),
  }))
  expect(JSON.parse(migrated.v2 ?? 'null')).toEqual({
    mood: 'calm',
    language: 'ru',
    familiarity: 'favorites',
    activity: 'sleep',
  })
  expect(migrated.v1).not.toBeNull()

  // Reset clears both keys, returns automatic language and does not resurrect v1 on reload.
  await panel(page).getByRole('button', { name: 'Reset', exact: true }).click()
  await expectChecked(page, 'Language', 'Auto (Foreign)')
  await expectChecked(page, 'Mood', 'Any')
  expect(
    await page.evaluate(() => ({
      v2: localStorage.getItem('fiio-disc-host.wave-preferences.v2'),
      v1: localStorage.getItem('fiio-disc-host.wave-preferences.v1'),
    })),
  ).toEqual({ v2: null, v1: null })
  await page.reload()
  await expect(panel(page)).toBeVisible()
  await expectChecked(page, 'Language', 'Auto (Foreign)')
  await expectChecked(page, 'Mood', 'Any')
  expect(errors).toEqual([])
})

test('recovers from damaged Wave storage and still saves a new choice', async ({ page }) => {
  const errors = watchErrors(page)
  await openFixture(page)
  await page.evaluate(() => {
    localStorage.setItem('fiio-disc-host.wave-preferences.v2', '{broken')
    localStorage.setItem('fiio-disc-host.wave-preferences.v1', JSON.stringify({ mood: 'calm', language: 'ru' }))
  })
  await page.reload()
  await page.goto('/#/wave')
  await expect(panel(page)).toBeVisible()
  await expectChecked(page, 'Mood', 'Any')
  await expectChecked(page, 'Language', 'Auto (Foreign)')
  await choose(page, 'Mood', 'Happy')
  expect(
    JSON.parse((await page.evaluate(() => localStorage.getItem('fiio-disc-host.wave-preferences.v2'))) ?? 'null'),
  ).toMatchObject({ mood: 'happy', language: 'auto' })
  await page.reload()
  await expectChecked(page, 'Mood', 'Happy')
  await expectChecked(page, 'Language', 'Auto (Foreign)')
  expect(errors).toEqual([])
})
