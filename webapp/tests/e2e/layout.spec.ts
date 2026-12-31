import { expect, test, type Page } from '@playwright/test'

/** Synthetic Host media for the sidebar motion matrix: populated Series, Photos and Podcasts. */
async function mockHostMedia(page: Page, baseURL: string | undefined): Promise<void> {
  if (!baseURL) throw new Error('Missing base URL')
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const entries = [
    ...['Northline', 'Mira Sol'].flatMap((folder, folderIndex) =>
      ['Pilot', 'Second Light', 'Night Train', 'Quiet Hours'].map((name, index) => ({
        name: `${name}.mp4`,
        path: `/Series/${folder}/${name}.mp4`,
        size: 50_000_000 + folderIndex * 1000 + index * 1000,
        mtime: 1700000000 + index * 86_400,
        is_dir: false,
      })),
    ),
    ...Array.from({ length: 18 }, (_, index) => ({
      name: `IMG_${20240601 + index}.jpg`,
      path: `/Photos/${index < 12 ? 'Trip' : 'Studio'}/IMG_${20240601 + index}.jpg`,
      size: 2_400_000 + index * 1000,
      mtime: 1717200000 + index * 9 * 86_400,
      is_dir: false,
    })),
    ...['Sunset', 'Moonrise', 'Dawn'].map((name, index) => ({
      name: `${name}.wav`,
      path: `/Podcasts/Sky/${name}.wav`,
      size: 8000 * 30,
      mtime: 1700000000 + index * 3600,
      is_dir: false,
    })),
  ]
  await page.route('**/api/manifest*', (route) => route.fulfill({ json: { root: '/', truncated: false, entries } }))
  await page.route('**/files/**', (route) => {
    const url = new URL(route.request().url())
    if (/\.(jpe?g|png)$/i.test(url.pathname))
      return route.fulfill({ contentType: 'image/png', path: 'tests/e2e/fixtures/cover.png' })
    return route.fulfill({ status: 404, body: '' })
  })
  await page.route('**/api/podcasts/proxy?*', (route) =>
    route.fulfill({
      contentType: 'application/xml',
      body:
        '<rss><channel><title>Sky</title><description>Daily episodes from the north</description>' +
        ['Sunset', 'Moonrise', 'Dawn']
          .map((title) => `<item><title>${title}</title><enclosure url="https://example.test/${title}.mp3"/></item>`)
          .join('') +
        '</channel></rss>',
    }),
  )
  await page.route('**/api/podcasts/downloads', (route) => route.fulfill({ json: { jobs: [] } }))
  await page.route('**/api/podcasts/download', (route) => route.fulfill({ json: { ok: true } }))
  await page.route('**/api/usb', (route) => route.fulfill({ json: { enabled: false } }))
  await page.route('**/api/host/state', (route) => {
    if (route.request().method() === 'PUT') return route.fulfill({ json: {} })
    return route.fulfill({
      json: {
        version: 1,
        settings: {
          seriesFolders: ['/Series'],
          photoFolders: ['/Photos'],
          podcastFolders: ['/Podcasts'],
        },
        podcastSubscriptions: [
          {
            feedUrl: 'https://example.test/sky.xml',
            title: 'Sky',
            author: 'Studio',
            imageUrl: '',
            description: 'Daily episodes from the north',
            addedAt: 1700000000000,
            lastCheckedAt: 1700000000000,
          },
        ],
      },
    })
  })
}

async function expectPopulatedMedia(page: Page, path: string): Promise<void> {
  const main = page.locator('#main')
  if (path === 'series') {
    await expect(main.getByRole('heading', { name: 'Series', level: 1 })).toBeVisible()
    await expect(main.getByText('8 videos', { exact: true })).toBeVisible()
    await expect(main.getByRole('heading', { name: 'Northline', level: 2 })).toBeVisible()
    await expect(main.getByText('Pilot', { exact: true }).first()).toBeVisible()
    await expect(main.getByRole('navigation', { name: 'Media' }).getByRole('link', { name: 'Photos' })).toBeVisible()
  } else if (path === 'photos') {
    await expect(main.getByRole('heading', { name: 'Photos', level: 1 })).toBeVisible()
    await expect(main.getByText('18 items', { exact: true })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Albums', exact: true })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Favorites', exact: true })).toBeVisible()
    await expect(main.locator('img').first()).toBeVisible()
  } else if (path === 'podcasts') {
    await expect(main.getByRole('heading', { name: 'Podcasts', level: 1 })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Search', exact: true })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
    await expect(main.getByRole('heading', { name: 'My podcasts', level: 2 })).toBeVisible()
    await expect(main.getByRole('button', { name: /Sky/ }).first()).toBeVisible()
    await expect(main.getByRole('navigation', { name: 'Media' }).getByRole('link', { name: 'Series' })).toBeVisible()
  } else {
    await expect(main.locator('> *').first()).toBeVisible()
  }
}

for (const theme of ['light', 'dark']) {
  test(`snowfall covers the full viewport in the ${theme} theme`, async ({ page }) => {
    await page.addInitScript((appearance) => {
      localStorage.setItem('disc-player.appearance', appearance)
      localStorage.setItem('disc-player.snowfall', '1')
    }, theme)
    await page.goto('/#/')
    const snow = page.locator('canvas[aria-hidden="true"].fixed')
    await expect
      .poll(() => snow.evaluate((canvas) => canvas.getBoundingClientRect().bottom))
      .toBe(await page.evaluate(() => window.innerHeight))
    const viewport = page.viewportSize()
    if (!viewport) throw new Error('Missing test viewport')
    await page.setViewportSize({ width: viewport.width, height: viewport.height - 100 })
    await expect
      .poll(() => snow.evaluate((canvas) => canvas.getBoundingClientRect().bottom))
      .toBe(await page.evaluate(() => window.innerHeight))
  })
}

test('page zoom preserves the snowflakes and their displayed size', async ({ page, context }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('disc-player.snowfall', '1'))
  await page.goto('/#/')
  const snow = page.locator('canvas[aria-hidden="true"].fixed')
  const readFrame = () =>
    snow.evaluate((canvas) => {
      if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Missing snowfall canvas')
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Missing snowfall context')
      return new Promise<{ shapes: number[][]; size: number; width: number; viewportWidth: number }>((resolve) => {
        const shapes: number[][] = []
        const lineTo = ctx.lineTo.bind(ctx)
        const stroke = ctx.stroke.bind(ctx)
        let shape: number[] = []
        ctx.lineTo = function (x, y) {
          shape.push(x, y)
          lineTo(x, y)
        }
        ctx.stroke = function () {
          shapes.push(shape)
          shape = []
          stroke()
        }
        requestAnimationFrame(() => {
          ctx.lineTo = lineTo
          ctx.stroke = stroke
          const width = canvas.getBoundingClientRect().width
          const viewportScale = window.visualViewport?.scale ?? 1
          resolve({
            shapes,
            size: (ctx.getTransform().a * width * window.devicePixelRatio * viewportScale) / canvas.width,
            width,
            viewportWidth: window.visualViewport?.width ?? window.innerWidth,
          })
        })
      })
    })

  await expect.poll(async () => (await readFrame()).shapes.length).toBeGreaterThan(0)
  const before = await readFrame()
  const session = await context.newCDPSession(page)
  const zoom = 1.5
  if (testInfo.project.use.isMobile) {
    await session.send('Emulation.setPageScaleFactor', { pageScaleFactor: zoom })
  } else {
    const metrics = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      deviceScaleFactor: window.devicePixelRatio,
    }))
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: Math.round(metrics.width / zoom),
      height: Math.round(metrics.height / zoom),
      deviceScaleFactor: metrics.deviceScaleFactor * zoom,
      mobile: false,
    })
  }
  await expect.poll(async () => (await readFrame()).width).toBeLessThan(before.width)
  const after = await readFrame()
  expect(after.width).toBeCloseTo(after.viewportWidth, 1)
  expect(after.shapes).toEqual(before.shapes)
  expect(after.size).toBeCloseTo(before.size, 2)
})

test('snowfall stays visible while the sidebar collapses and expands', async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.isMobile === true, 'Phones use the bottom navigation')
  await page.addInitScript(() => {
    localStorage.setItem('disc-player.language', 'en')
    localStorage.setItem('disc-player.snowfall', '1')
  })
  await page.goto('/#/')
  await expect(page.locator('canvas[aria-hidden="true"].fixed')).toBeVisible()

  for (const [theme, action] of [
    ['light', 'Collapse sidebar'],
    ['dark', 'Expand sidebar'],
    ['dark', 'Collapse sidebar'],
    ['light', 'Expand sidebar'],
  ] as const) {
    await page.emulateMedia({ colorScheme: theme })
    const layers = await page.getByRole('button', { name: action }).evaluate(async (button) => {
      if (!(button instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
      const start = document.startViewTransition.bind(document)
      let transition: ViewTransition | undefined
      document.startViewTransition = (update) => (transition = start(update))
      try {
        button.click()
        if (!transition) throw new Error('Missing sidebar transition')
        await transition.ready
        const root = document.documentElement
        const group = getComputedStyle(root, '::view-transition-group(sidebar-snow)')
        const player = getComputedStyle(root, '::view-transition-group(sidebar-player)')
        const old = getComputedStyle(root, '::view-transition-old(sidebar-snow)')
        const live = getComputedStyle(root, '::view-transition-new(sidebar-snow)')
        const layers = {
          abovePlayer: Number(group.zIndex) > Number(player.zIndex),
          oldHidden: old.display === 'none',
          liveVisible: live.opacity === '1' && live.animationName === 'none' && live.mixBlendMode === 'normal',
        }
        await transition.finished
        return layers
      } finally {
        document.startViewTransition = start
      }
    })
    expect(layers).toEqual({ abovePlayer: true, oldHidden: true, liveVisible: true })
  }
})

test('Home backdrop stays on Home and respects increased contrast', async ({ page }) => {
  await page.goto('/#/')
  const backdrop = page.locator('.home-backdrop')
  await expect(backdrop).toBeVisible()
  await page.emulateMedia({ contrast: 'more' })
  await expect(backdrop).toBeHidden()
  await page.emulateMedia({ contrast: 'no-preference' })
  await page.goto('/#/albums')
  await expect(backdrop).toHaveCount(0)
})

test('Home shows one recently played shelf and opens My Wave', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.goto('/#/')
  await expect(page.getByRole('region', { name: /^(Recently played|Недавно слушали)$/ })).toHaveCount(1)
  await expect(page.locator('main h2').last()).toHaveText(/^(Recently added|Недавно добавленное)$/)
  const wave = page.getByRole('region', { name: /^(My Wave|Моя волна)$/ })
  await expect(page.locator('.home-title, .home-nav, .wave-art')).toHaveCount(0)
  await expect(wave.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(page.locator('.home-backdrop canvas')).toBeVisible()
  await expect(page.locator('main').getByRole('button', { name: /^(Refresh|All playlists)$/i })).toHaveCount(0)
  await expect(page.getByTestId('recent-albums')).toBeVisible()
  await wave.getByRole('link').click()
  await expect(page).toHaveURL(/#\/wave$/)
})

test('My Wave keeps its featured cover and track when playback starts', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await page.goto('/#/wave')
  const cover = page.getByTestId('wave-cover')
  const feature = page.getByRole('region', { name: 'My Wave', exact: true })
  const title = feature.getByRole('heading', { level: 2 })
  await expect(cover.locator('canvas, [data-testid="sleeve"]')).toBeVisible()
  const preview = await title.innerText()
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0)
  await feature.getByRole('button', { name: 'Start My Wave' }).click()
  await expect(feature.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(title).toHaveText(preview)
  await expect(cover.locator('canvas, [data-testid="sleeve"]')).toBeVisible()
  await feature.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(feature.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
})

for (const { path, name, selectors } of [
  {
    path: 'wave',
    name: 'My Wave',
    selectors: { controls: '.wave-feature .ui-toolbar', content: '[role="table"]', item: '[data-track-open]' },
  },
  {
    path: 'tracks',
    name: 'Tracks',
    selectors: { controls: 'main .ui-toolbar', content: '[role="table"]', item: '[data-track-open]' },
  },
  {
    path: 'playlists',
    name: 'Playlists',
    selectors: {
      controls: 'main .ui-stack-gap > button.ui-pill',
      content: '.library-tiles',
      item: '.library-tiles article h2',
    },
  },
]) {
  test(`${name} reflows its controls and content during the sidebar transition`, async ({ page }, info) => {
    test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
    const playlistGrid = path === 'playlists'
    // At 1280px the extra width from the collapsed rail used to add a column.
    await page.setViewportSize({ width: playlistGrid ? 1280 : 950, height: 900 })
    await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
    await page.goto('/#/' + path)
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
    await expect(page.locator(selectors.item).first()).toBeVisible()

    for (const [theme, action] of [
      ['light', 'Collapse sidebar'],
      ['dark', 'Expand sidebar'],
      ['dark', 'Collapse sidebar'],
      ['light', 'Expand sidebar'],
    ] as const) {
      await page.emulateMedia({ colorScheme: theme })
      const result = await page.getByRole('button', { name: action }).evaluate(
        async (button, { selectors: { controls, content, item }, playlistGrid }) => {
          if (!(button instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
          const workspace = document.querySelector('#workspace')
          const toolbar = workspace?.querySelector(controls)
          const collection = workspace?.querySelector(content)
          const entry = workspace?.querySelector(item)
          if (!workspace || !toolbar || !collection || !entry) throw new Error('Missing layout elements')
          const cover = playlistGrid ? entry.previousElementSibling : null
          if (playlistGrid && !cover) throw new Error('Missing playlist cover')
          const measureCover = (element: Element) => {
            const { width, height } = element.getBoundingClientRect()
            const columns = getComputedStyle(collection).gridTemplateColumns.split(' ').length
            return { width, height, columns }
          }
          const covers = cover ? [measureCover(cover)] : []
          const measure = () => ({
            controlsLeft: toolbar.getBoundingClientRect().left,
            collectionWidth: collection.getBoundingClientRect().width,
            itemLeft: entry.getBoundingClientRect().left,
          })
          const before = measure()
          const start = document.startViewTransition.bind(document)
          let transition: ViewTransition | undefined
          document.startViewTransition = (update) => (transition = start(update))
          try {
            button.click()
            if (!transition) throw new Error('Missing sidebar transition')
            await transition.ready
            const root = document.documentElement
            const old = getComputedStyle(root, '::view-transition-old(root)')
            const live = getComputedStyle(root, '::view-transition-new(root)')
            const showsLivePage = old.display === 'none' && live.animationName === 'none' && live.opacity === '1'
            const movement = workspace.getAnimations().find((animation) => {
              return animation instanceof CSSTransition && animation.transitionProperty === 'margin-left'
            })
            if (!movement) throw new Error('Missing workspace margin transition')
            movement.currentTime = 80
            const middle = measure()
            if (cover) {
              for (const time of [40, 80, 120]) {
                movement.currentTime = time
                covers.push(measureCover(cover))
              }
            }
            movement.finish()
            await transition.finished
            if (cover) covers.push(measureCover(cover))
            return { showsLivePage, before, middle, after: measure(), covers }
          } finally {
            document.startViewTransition = start
          }
        },
        { selectors, playlistGrid },
      )
      expect(result.showsLivePage).toBe(true)
      for (const key of ['controlsLeft', 'collectionWidth', 'itemLeft'] as const) {
        expect(result.middle[key]).toBeGreaterThan(Math.min(result.before[key], result.after[key]))
        expect(result.middle[key]).toBeLessThan(Math.max(result.before[key], result.after[key]))
      }
      if (playlistGrid) {
        expect(result.covers).toHaveLength(5)
        for (const [index, cover] of result.covers.entries()) {
          expect(cover.columns).toBe(5)
          expect(cover.width).toBeCloseTo(cover.height)
          if (index === 0) continue
          const previous = result.covers[index - 1]
          if (action === 'Collapse sidebar') expect(cover.width).toBeGreaterThan(previous.width)
          else expect(cover.width).toBeLessThan(previous.width)
        }
      }
    }
  })
}

for (const { path, name } of [
  { path: 'albums', name: 'Albums' },
  { path: 'artists', name: 'Artists' },
]) {
  test(`${name} keeps gallery cards on a live layout during the sidebar transition`, async ({ page }, info) => {
    test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
    await page.goto('/#/' + path)
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
    const grid = page.locator('.library-tiles')
    const cards = grid.locator('article')
    await expect(cards.first()).toBeVisible()

    for (const [theme, action] of [
      ['light', 'Collapse sidebar'],
      ['dark', 'Expand sidebar'],
      ['dark', 'Collapse sidebar'],
      ['light', 'Expand sidebar'],
    ] as const) {
      await page.emulateMedia({ colorScheme: theme })
      const result = await page.getByRole('button', { name: action }).evaluate(async (button) => {
        if (!(button instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
        const workspace = document.querySelector('#workspace')
        const grid = workspace?.querySelector('.library-tiles')
        const cards = grid ? [...grid.children].filter((el): el is HTMLElement => el instanceof HTMLElement) : []
        if (!(workspace instanceof HTMLElement) || !(grid instanceof HTMLElement) || !cards[0]) {
          throw new Error('Missing gallery elements')
        }
        const first = cards[0]
        const measure = () => {
          const rect = (el: Element) => {
            const { left, width } = el.getBoundingClientRect()
            return { left, width }
          }
          return {
            columns: getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length,
            grid: rect(grid),
            first: rect(first),
            sixth: cards[5] ? rect(cards[5]) : null,
          }
        }
        const before = measure()
        const start = document.startViewTransition.bind(document)
        let transition: ViewTransition | undefined
        document.startViewTransition = (update) => (transition = start(update))
        try {
          button.click()
          if (!transition) throw new Error('Missing sidebar transition')
          await transition.ready
          const root = document.documentElement
          const old = getComputedStyle(root, '::view-transition-old(root)')
          const live = getComputedStyle(root, '::view-transition-new(root)')
          const showsLivePage = old.display === 'none' && live.animationName === 'none' && live.opacity === '1'
          const blockSnapshots = [...document.querySelectorAll('.sidebar-transition-block')].length
          const movement = workspace.getAnimations().find((animation) => {
            return animation instanceof CSSTransition && animation.transitionProperty === 'margin-left'
          })
          if (!movement) throw new Error('Missing workspace margin transition')
          const samples = []
          for (const time of [40, 80, 120]) {
            movement.currentTime = time
            samples.push(measure())
          }
          movement.finish()
          await transition.finished
          return { showsLivePage, blockSnapshots, before, samples, after: measure() }
        } finally {
          document.startViewTransition = start
        }
      })
      expect(result.showsLivePage).toBe(true)
      expect(result.blockSnapshots).toBe(0)
      expect(result.before.columns).toBe(result.after.columns)
      expect(result.samples).toHaveLength(3)
      for (const [index, sample] of result.samples.entries()) {
        expect(sample.columns).toBe(result.before.columns)
        for (const key of ['grid', 'first'] as const) {
          for (const prop of ['left', 'width'] as const) {
            const before = result.before[key][prop]
            const after = result.after[key][prop]
            const value = sample[key][prop]
            expect(value).toBeGreaterThan(Math.min(before, after))
            expect(value).toBeLessThan(Math.max(before, after))
            if (index === 0) continue
            const previous = result.samples[index - 1][key][prop]
            if (after > before) expect(value).toBeGreaterThan(previous)
            else expect(value).toBeLessThan(previous)
          }
        }
      }
      if (result.before.sixth && result.after.sixth) {
        for (const [index, sample] of result.samples.entries()) {
          const sixth = sample.sixth
          if (!sixth) throw new Error('Missing sixth card sample')
          for (const prop of ['left', 'width'] as const) {
            const before = result.before.sixth[prop]
            const after = result.after.sixth[prop]
            const value = sixth[prop]
            expect(value).toBeGreaterThan(Math.min(before, after))
            expect(value).toBeLessThan(Math.max(before, after))
            if (index === 0) continue
            const previous = result.samples[index - 1].sixth
            if (!previous) throw new Error('Missing previous sixth card sample')
            if (after > before) expect(value).toBeGreaterThan(previous[prop])
            else expect(value).toBeLessThan(previous[prop])
          }
        }
      }
    }
  })
}

const hostMediaRoutes = new Set(['series', 'podcasts', 'photos'])
const sidebarContentRoutes = [
  { path: '', name: 'Home' },
  { path: 'series', name: 'Series' },
  { path: 'podcasts', name: 'Podcasts' },
  { path: 'photos', name: 'Photos' },
  { path: 'torrents', name: 'Transfers' },
  { path: 'podcast-downloads', name: 'Podcast downloads' },
  { path: 'uploads', name: 'Uploads' },
  { path: 'stats', name: 'Stats' },
  { path: 'board', name: 'Board' },
  { path: 'settings', name: 'Settings' },
  { path: 'card', name: 'Card' },
  { path: 'card/files', name: 'Card files' },
  { path: 'card/trash', name: 'Card trash' },
  { path: 'card/state', name: 'Card state' },
] as const

for (const { path, name } of sidebarContentRoutes) {
  for (const width of [950, 1280] as const) {
    test(`${name} keeps captured content visible at ${width}px during the sidebar transition`, async ({
      page,
      baseURL,
    }, info) => {
      test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
      await page.setViewportSize({ width, height: 900 })
      await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
      if (hostMediaRoutes.has(path)) await mockHostMedia(page, baseURL)
      await page.goto('/#/' + path)
      await expectPopulatedMedia(page, path)

      for (const [theme, action] of [
        ['light', 'Collapse sidebar'],
        ['dark', 'Expand sidebar'],
        ['dark', 'Collapse sidebar'],
        ['light', 'Expand sidebar'],
      ] as const) {
        await page.emulateMedia({ colorScheme: theme })
        const result = await page.getByRole('button', { name: action }).evaluate(async (button) => {
          if (!(button instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
          const root = document.documentElement
          const sidebar = document.querySelector<HTMLElement>('.app-navigation')
          if (!sidebar) throw new Error('Missing sidebar')
          const beforeSidebarWidth = sidebar.getBoundingClientRect().width
          const start = document.startViewTransition.bind(document)
          let transition: ViewTransition | undefined
          document.startViewTransition = (update) => (transition = start(update))
          try {
            button.click()
            if (!transition) throw new Error('Missing sidebar transition')
            await transition.ready
            const animations = document.getAnimations().filter((animation) => {
              const effect = animation.effect as KeyframeEffect | null
              const pseudo = effect?.pseudoElement ?? ''
              return (
                pseudo.startsWith('::view-transition') ||
                (effect?.target instanceof Element && effect.target.id === 'workspace')
              )
            })
            for (const animation of animations) {
              try {
                animation.pause()
                animation.currentTime = 0
              } catch {
                // A finished transition animation may already be gone.
              }
            }
            const blockNames = [
              ...new Set(
                [...document.querySelectorAll('.sidebar-transition-block')]
                  .map((block) => getComputedStyle(block).viewTransitionName)
                  .filter((value) => value && value !== 'none'),
              ),
            ]
            const names = [
              'sidebar-workspace',
              'sidebar-topbar',
              'sidebar-search',
              'sidebar-actions',
              'sidebar-breadcrumbs',
              ...blockNames,
            ]
            const samples = [0, 40, 80, 120, 160].map((time) => {
              for (const animation of animations) {
                try {
                  animation.currentTime = time
                } catch {
                  // Finished transitions are measured at their final layout.
                }
              }
              const layers = names.map((layerName) => {
                const old = getComputedStyle(root, `::view-transition-old(${layerName})`)
                const live = getComputedStyle(root, `::view-transition-new(${layerName})`)
                return {
                  name: layerName,
                  oldHidden: old.display === 'none',
                  liveDisplay: live.display,
                  liveOpacity: live.opacity,
                  liveAnimation: live.animationName,
                  liveMix: live.mixBlendMode,
                }
              })
              const oldSidebar = getComputedStyle(root, '::view-transition-old(sidebar)')
              const liveSidebar = getComputedStyle(root, '::view-transition-new(sidebar)')
              return {
                time,
                layers,
                sidebar: {
                  oldDisplay: oldSidebar.display,
                  oldOpacity: Number(oldSidebar.opacity),
                  oldWidth: parseFloat(oldSidebar.width),
                  oldAnimation: oldSidebar.animationName,
                  liveDisplay: liveSidebar.display,
                  liveOpacity: Number(liveSidebar.opacity),
                  liveWidth: parseFloat(liveSidebar.width),
                  liveAnimation: liveSidebar.animationName,
                },
              }
            })
            const openWidth = parseFloat(getComputedStyle(root).getPropertyValue('--sidebar-open-width'))
            for (const animation of animations) {
              try {
                animation.finish()
              } catch {
                // Already finished.
              }
            }
            await transition.finished
            await Promise.resolve()
            return {
              blockCount: blockNames.length,
              openWidth,
              beforeSidebarWidth,
              samples,
              rootClean: !root.classList.contains('sidebar-transition'),
              leftoverBlocks: document.querySelectorAll('.sidebar-transition-block').length,
              sidebarWidth: sidebar.getBoundingClientRect().width,
            }
          } finally {
            document.startViewTransition = start
          }
        }, action === 'Collapse sidebar')
        expect(result.blockCount).toBeGreaterThan(0)
        expect(result.rootClean).toBe(true)
        expect(result.leftoverBlocks).toBe(0)
        const expectedWidth = action === 'Collapse sidebar' ? 74 : result.openWidth
        expect(result.beforeSidebarWidth).toBeCloseTo(action === 'Collapse sidebar' ? result.openWidth : 74, 1)
        expect(result.sidebarWidth).toBeCloseTo(expectedWidth, 1)
        for (const sample of result.samples) {
          for (const layer of sample.layers) {
            expect(layer.oldHidden, `${layer.name} old at ${sample.time}ms`).toBe(true)
            expect(layer.liveDisplay, `${layer.name} display at ${sample.time}ms`).toBe('block')
            expect(layer.liveOpacity, `${layer.name} opacity at ${sample.time}ms`).toBe('1')
            expect(layer.liveAnimation, `${layer.name} animation at ${sample.time}ms`).toBe('none')
            expect(layer.liveMix, `${layer.name} mix-blend-mode at ${sample.time}ms`).toBe('normal')
          }
          const sidebar = sample.sidebar
          expect(sidebar.oldDisplay, `sidebar old display at ${sample.time}ms`).toBe('block')
          expect(sidebar.liveDisplay, `sidebar live display at ${sample.time}ms`).toBe('block')
          expect(sidebar.oldWidth, `sidebar old width at ${sample.time}ms`).toBeCloseTo(
            action === 'Collapse sidebar' ? result.openWidth : 74,
            1,
          )
          expect(sidebar.liveWidth, `sidebar live width at ${sample.time}ms`).toBeCloseTo(
            action === 'Collapse sidebar' ? 74 : result.openWidth,
            1,
          )
          expect(sidebar.oldOpacity + sidebar.liveOpacity, `sidebar fade at ${sample.time}ms`).toBeCloseTo(1, 2)
          if (sample.time === 0) {
            expect(sidebar.oldAnimation).toBe('sidebar-fade-out')
            expect(sidebar.liveAnimation).toBe('sidebar-fade-in')
            expect(sidebar.oldOpacity).toBeCloseTo(1, 2)
            expect(sidebar.liveOpacity).toBeCloseTo(0, 2)
          } else if (sample.time === 160) {
            expect(sidebar.oldOpacity).toBeCloseTo(0, 2)
            expect(sidebar.liveOpacity).toBeCloseTo(1, 2)
          } else {
            expect(sidebar.oldOpacity).toBeGreaterThan(0)
            expect(sidebar.oldOpacity).toBeLessThan(1)
            expect(sidebar.liveOpacity).toBeGreaterThan(0)
            expect(sidebar.liveOpacity).toBeLessThan(1)
          }
        }
      }
    })
  }
}

for (const { path, name } of [
  { path: '', name: 'Home' },
  { path: 'series', name: 'Series' },
  { path: 'photos', name: 'Photos' },
  { path: 'podcasts', name: 'Podcasts' },
]) {
  test(`${name} keeps captured content visible on both sides of the 1100px breakpoint`, async ({
    page,
    baseURL,
  }, info) => {
    test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
    await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
    if (hostMediaRoutes.has(path)) await mockHostMedia(page, baseURL)
    for (const width of [1100, 1101] as const) {
      await page.setViewportSize({ width, height: 900 })
      await page.goto('/#/' + path)
      await expectPopulatedMedia(page, path)
      const openWidth = width <= 1100 ? 190 : 224
      for (const [theme, action] of [
        ['light', 'Collapse sidebar'],
        ['dark', 'Expand sidebar'],
        ['dark', 'Collapse sidebar'],
        ['light', 'Expand sidebar'],
      ] as const) {
        await page.emulateMedia({ colorScheme: theme })
        const result = await page.getByRole('button', { name: action }).evaluate(async (button) => {
          if (!(button instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
          const root = document.documentElement
          const start = document.startViewTransition.bind(document)
          let transition: ViewTransition | undefined
          document.startViewTransition = (update) => (transition = start(update))
          try {
            button.click()
            if (!transition) throw new Error('Missing sidebar transition')
            await transition.ready
            const oldSidebar = getComputedStyle(root, '::view-transition-old(sidebar)')
            const liveSidebar = getComputedStyle(root, '::view-transition-new(sidebar)')
            const old = getComputedStyle(root, '::view-transition-old(sidebar-workspace)')
            const live = getComputedStyle(root, '::view-transition-new(sidebar-workspace)')
            const layer = {
              oldWidth: parseFloat(oldSidebar.width),
              liveWidth: parseFloat(liveSidebar.width),
              regressed:
                old.display === 'none' &&
                live.display === 'block' &&
                live.opacity === '1' &&
                live.animationName === 'none',
            }
            await transition.finished
            return layer
          } finally {
            document.startViewTransition = start
          }
        })
        expect(result.regressed).toBe(true)
        expect(result.oldWidth).toBeCloseTo(action === 'Collapse sidebar' ? openWidth : 74, 1)
        expect(result.liveWidth).toBeCloseTo(action === 'Collapse sidebar' ? 74 : openWidth, 1)
      }
    }
  })
}

test('sidebar toggling works without View Transitions and with reduced motion', async ({ page }, info) => {
  test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/#/')
  const sidebar = page.getByRole('complementary', { name: 'Main navigation' })
  const width = () => sidebar.evaluate((element) => element.getBoundingClientRect().width)
  await page.evaluate(() => {
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: undefined })
  })
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect.poll(width).toBeCloseTo(74, 1)
  await expect(page.locator('html')).not.toHaveClass(/sidebar-transition/)
  await page.getByRole('button', { name: 'Expand sidebar' }).click()
  await expect.poll(width).toBeCloseTo(224, 1)
  await expect(page.locator('html')).not.toHaveClass(/sidebar-transition/)

  await page.reload()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect.poll(width).toBeCloseTo(74, 1)
  await expect(page.locator('html')).not.toHaveClass(/sidebar-transition/)
  await page.getByRole('button', { name: 'Expand sidebar' }).click()
  await expect.poll(width).toBeCloseTo(224, 1)
  await expect(page.locator('html')).not.toHaveClass(/sidebar-transition/)
})

test('My Wave and Stats share the library heading position in Russian', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'ru'))
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    let position: number[] | undefined
    for (const [path, name] of [
      ['tracks', 'Треки'],
      ['stats', 'Статистика'],
      ['wave', 'Моя волна'],
    ] as const) {
      await page.goto('/#/' + path)
      const heading = page.locator('main .ui-title h1')
      await expect(heading).toHaveText(name)
      const box = await heading.evaluate((el) => {
        const { x, y, height } = el.getBoundingClientRect()
        return [x, y, height]
      })
      position ??= box
      expect(box, path).toEqual(position)
    }
    await expect(page.locator('main .ui-title p')).toHaveText(/\d+ трек/)
    await expect(page.getByRole('button', { name: 'Запустить Мою волну' })).toBeEnabled()
    await expect(page.locator('main a[href="#/clap"]')).toBeVisible()
  }
})

test('starts and pauses My Wave without leaving Home', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.goto('/#/')
  const wave = page.getByRole('region', { name: /^(My Wave|Моя волна)$/ })
  const play = wave.getByRole('button', { name: /^(Play My Wave|Слушать Мою волну)$/ })
  const pause = wave.getByRole('button', { name: /^(Pause|Пауза)$/ })
  await play.click()
  await expect(pause).toBeVisible()
  await expect(page).toHaveURL(/#\/$/)
  await pause.click()
  await expect(play).toBeVisible()
  await play.click()
  await expect(pause).toBeVisible()
})

test('keeps global search within reach when scrolling the collection', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  await page.setViewportSize({ width: page.viewportSize()?.width ?? 375, height: 480 })
  await page.goto('/#/albums')
  await expect(page.locator('.album-grid article').first()).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, 180))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
  const search = page.getByRole('banner').getByRole('button', { name: /^(Search|Поиск)$/ })
  await expect(search).toBeInViewport()
})

test('section switches keep shared navigation and controls in place', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Mock gateway')
  // The mock supplies the display language with the initial collection.
  await page.goto('/#/albums')
  await expect(page.locator('.album-grid article').first()).toBeVisible()
  const groups = [
    ['albums', 'artists', 'tracks', 'genres', 'playlists'],
    ['movies', 'series', 'photos', 'podcasts'],
    ['uploads', 'torrents', 'podcast-downloads'],
    ['card', 'card/files'],
    ['settings', 'settings?part=media'],
  ]
  let titlePosition: number[] | undefined
  for (const group of groups) {
    let positions: number[][] | undefined
    for (const route of group) {
      await page.goto('/#/' + route)
      const nav = page.locator('main .ui-stack-gap > nav.ui-tabs')
      await expect(nav.locator('a[aria-current="page"]')).toHaveAttribute('href', '#/' + route)
      const result = await page.evaluate(() => {
        const main = document.querySelector('main')
        const element = main?.querySelector('.ui-stack-gap > nav.ui-tabs')
        const title = main?.querySelector('h1')
        if (!main || !element || !title) throw new Error('Missing section header')
        const bounds = (el: Element) => {
          const box = el.getBoundingClientRect()
          return [box.x, box.y, box.width, box.height].map(Math.round)
        }
        return {
          heading: [...bounds(title).slice(0, 2), main.clientWidth],
          tabs: [...element.querySelectorAll('a')].map(bounds),
          overflow: main.scrollWidth - main.clientWidth,
          shadows: [...element.children].filter((el) => getComputedStyle(el).boxShadow !== 'none').length,
        }
      })
      titlePosition ??= result.heading
      positions ??= result.tabs
      expect(result.heading, route).toEqual(titlePosition)
      expect(result.tabs, route).toEqual(positions)
      expect(result.overflow, route).toBe(0)
      expect(result.shadows, route).toBe(0)
    }
  }
})
