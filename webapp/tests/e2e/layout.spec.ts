import { expect, type Locator, type Page } from '@playwright/test'
import { test } from './fixtures'
import { taggedWav } from './fixtures/synthetic'

/** Synthetic Host media for the sidebar motion matrix: populated Home, Series, Photos and Podcasts. */
async function mockHostMedia(page: Page, baseURL: string | undefined): Promise<void> {
  if (!baseURL) throw new Error('Missing base URL')
  await page.route(new URL('/', baseURL).href, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fio-disc-host': '1' } })
  })
  const wavs = new Map<string, Buffer>()
  const t = (title: string, artist: string, album: string, track: number) =>
    taggedWav({ title, artist, album, track: String(track) })
  const media: Array<{ path: string; name: string; bytes: Buffer; mtime: number }> = []
  const add = (path: string, bytes: Buffer, mtime: number) => {
    media.push({ path, name: path.slice(path.lastIndexOf('/') + 1), bytes, mtime })
    wavs.set(path, bytes)
  }
  const albums: Array<[string, string, string, number]> = [
    ['Afterglow', 'Northline', 'First Light', 1_717_200_000],
    ['Afterglow', 'Northline', 'Soft Focus', 1_717_200_600],
    ['Blue Hours', 'Mira Sol', 'Blue Hours', 1_717_150_000],
    ['Blue Hours', 'Mira Sol', 'Almost Sunday', 1_717_150_600],
    ['Night Lines', 'Mira Sol', 'Night Train', 1_717_100_000],
    ['Night Lines', 'Mira Sol', 'Pilot', 1_717_100_600],
    ['Тихий океан', 'Берег', 'Волны', 1_717_050_000],
    ['Тихий океан', 'Берег', 'Тёплый ветер', 1_717_050_600],
    ['Velvet Season', 'June & the City', 'Slow Motion', 1_717_000_000],
    ['Velvet Season', 'June & the City', 'Golden', 1_717_000_600],
  ]
  for (const [album, artist, title, mtime] of albums) {
    const n =
      title === 'First Light' ||
      title === 'Blue Hours' ||
      title === 'Night Train' ||
      title === 'Волны' ||
      title === 'Slow Motion'
        ? 1
        : 2
    const bytes = t(title, artist, album, n)
    const file = `${String(n).padStart(2, '0')} ${title}.wav`
    add(`/Music/${artist} - ${album}/${file}`, bytes, mtime)
  }
  for (const [index, title] of ['Sunset', 'Moonrise', 'Dawn'].entries()) {
    const bytes = t(title, 'Sky', 'Sky', index + 1)
    add(`/Podcasts/Sky/${title}.wav`, bytes, 1_700_000_000 + index * 3_600)
  }
  const photoDates = [
    ['20240601', ['090000', '090100', '090200', '090300', '090400', '090500']],
    ['20240531', ['120000', '120100', '120200']],
    ['20240530', ['160000', '160100', '160200', '160300', '160400', '160500']],
    ['20240529', ['180000', '180100', '180200']],
  ] as const
  const photos = photoDates.flatMap(([date, times]) =>
    times.map((time, index) => ({
      name: `IMG_${date}_${time}.jpg`,
      path: `/Photos/${Number(date.slice(6)) === 1 || date === '20240530' ? 'Trip' : 'Studio'}/IMG_${date}_${time}.jpg`,
      size: 2_400_000 + index * 1000,
      mtime: 1_717_200_000 + index * 86_400,
      is_dir: false,
    })),
  )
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
    ...['Open Air', 'Night Reel'].flatMap((folder, folderIndex) =>
      ['Arrival', 'Departure'].map((name, index) => ({
        name: `${folder} ${name}.mp4`,
        path: `/Movies/${folder}/${folder} ${name}.mp4`,
        size: 70_000_000 + folderIndex * 1000 + index * 1000,
        mtime: 1700100000 + index * 86_400,
        is_dir: false,
      })),
    ),
    ...photos,
    ...media.map(({ name, path, bytes, mtime }) => ({
      name,
      path,
      size: bytes.length,
      mtime,
      is_dir: false,
    })),
  ]
  await page.route('**/api/manifest*', (route) => route.fulfill({ json: { root: '/', truncated: false, entries } }))
  await page.route('**/files/**', (route) => {
    const url = new URL(route.request().url())
    const path = decodeURIComponent(url.pathname.replace(/^\/files/, ''))
    if (/\.(jpe?g|png)$/i.test(url.pathname))
      return route.fulfill({ contentType: 'image/png', path: 'tests/e2e/fixtures/cover.png' })
    const wav = wavs.get(path)
    if (wav) return route.fulfill({ contentType: 'audio/wav', body: wav })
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
          movieFolders: ['/Movies'],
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
  if (path === '') {
    await expect(main.getByRole('region', { name: /^(My Wave|Моя волна)$/ })).toBeVisible()
    await expect(main.getByRole('region', { name: /^(Podcasts|Подкасты)$/ })).toBeVisible()
    await expect(main.getByRole('link', { name: /^(My podcasts|Мои подкасты)$/ })).toBeVisible()
    // The subscription tile is replaced when the local episodes finish indexing.
    await expect(main.locator('.shows article').first()).toBeVisible()
    await expect(main.getByRole('button', { name: /^(All albums|Все альбомы)$/ })).toBeVisible()
    await expect(main.getByTestId('recent-albums').getByRole('article').first()).toBeVisible()
  } else if (path === 'movies') {
    await expect(main.getByRole('heading', { name: 'Movies', level: 1 })).toBeVisible()
    await expect(main.getByText('4 videos', { exact: true })).toBeVisible()
    await expect(main.getByText('Open Air Arrival', { exact: true }).first()).toBeVisible()
    await expect(main.getByRole('navigation', { name: 'Media' }).getByRole('link', { name: 'Series' })).toBeVisible()
  } else if (path === 'series') {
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
    await expect(main.locator('.photo-timeline section img').first()).toBeVisible()
  } else if (path === 'podcasts') {
    await expect(main.getByRole('heading', { name: 'Podcasts', level: 1 })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Search', exact: true })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
    await expect(main.getByRole('heading', { name: 'My podcasts', level: 2 })).toBeVisible()
    await expect(main.getByRole('button', { name: /Sky/ }).first()).toBeVisible()
    // Subscriptions arrive before the manifest. Measure the actual episode row.
    await expect(main.locator('.ui-media-row').first()).toContainText('Dawn')
    await expect(main.getByRole('navigation', { name: 'Media' }).getByRole('link', { name: 'Series' })).toBeVisible()
  } else if (path === 'torrents') {
    await expect(main.getByRole('heading', { name: 'Transfers', level: 1 })).toBeVisible()
    await expect(main.getByRole('article').first()).toBeVisible()
    await expect(main.getByText('Synthetic Album').first()).toBeVisible()
  } else if (path === 'podcast-downloads') {
    await expect(main.getByRole('heading', { name: 'Transfers', level: 1 })).toBeVisible()
    await expect(main.getByText('Synthetic episode').first()).toBeVisible()
  } else if (path === 'uploads') {
    await expect(main.getByRole('heading', { name: 'Transfers', level: 1 })).toBeVisible()
    await expect(main.getByText('Demo.flac').first()).toBeVisible()
  } else if (path === 'stats') {
    await expect(main.getByRole('heading', { name: 'Stats', level: 1 })).toBeVisible()
    await expect(main.locator('dl.totals')).toBeVisible()
    await expect(main.getByRole('button', { name: /Reset/ })).toBeVisible()
  } else if (path === 'board') {
    await expect(main.locator('.whiteboard')).toBeVisible()
    await expect(main.locator('.whiteboard nav.float')).toBeVisible()
  } else if (path === 'settings') {
    await expect(main.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible()
    await expect(main.getByTestId('settings-appearance')).toBeVisible()
  } else if (path === 'card') {
    await expect(main.locator('[data-testid="card-usage"]')).toBeVisible()
    await expect(main.locator('[data-testid="space-albums"] li').first()).toBeVisible()
  } else if (path === 'card/files') {
    await expect(main.locator('[data-testid="files-path"]')).toBeVisible()
  } else if (path === 'card/trash') {
    await expect(main.locator('[data-testid="trash-list"] li').first()).toBeVisible()
  } else if (path === 'card/state') {
    await expect(main.locator('[data-testid="card-state"]')).toBeVisible()
    await expect(main.locator('[data-testid="state-identified"]')).toBeVisible()
  } else {
    await expect(main.locator('> *').first()).toBeVisible()
  }
}

type ElementSpec = { selector: string; text?: readonly string[] }
type TransitionConfig = {
  elements: Record<string, ElementSpec>
  containers?: Record<string, ElementSpec>
  anchoredRight?: string[]
}
type ElementFrame =
  | { missing: true }
  | {
      missing: false
      left: number
      top: number
      width: number
      height: number
      opacity: number
      display: string
      visibility: string
      transform: string
      fontSize: number
      rightGap: number | null
    }
type ContainerFrame =
  { missing: true } | { missing: false; rows: number; cols: number; childCount: number; rowIndexes: number[] }
type FrameState = {
  wsLeft: number
  wsWidth: number
  wsMargin: number
  mainWidth: number
  elements: Record<string, ElementFrame>
  containers: Record<string, ContainerFrame>
  rootClass: boolean
  liveClass: boolean
  blocks: number
  oldRootDisplay: string
  newRootAnimation: string
  sidebar: {
    oldWidth: number
    newWidth: number
    oldOpacity: number
    newOpacity: number
    oldAnimation: string
    newAnimation: string
    groupWidth: number
    pairOverflow: string
    oldDisplay: string
    newDisplay: string
  }
  dataSidebar: string | null
}
type TransitionSample = {
  before: FrameState
  frames: Array<{ time: number; state: FrameState }>
  after: FrameState
  cleanup: {
    rootClean: boolean
    liveClean: boolean
    leftoverBlocks: number
    sidebarLiveWidth: number
    workspaceLeft: number
  }
}

async function sampleTransition(button: Locator, config: TransitionConfig): Promise<TransitionSample> {
  return button.evaluate(async (element, settings) => {
    if (!(element instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
    const root = document.documentElement
    const find = (spec: ElementSpec): Element | null => {
      const all = [...document.querySelectorAll(spec.selector)]
      const texts = spec.text
      if (texts && texts.length) {
        return all.find((candidate) => texts.some((text) => candidate.textContent.includes(text))) ?? null
      }
      return all[0] ?? null
    }
    const measure = (): FrameState => {
      const main = document.querySelector('#main')
      const workspace = document.querySelector('#workspace')
      const mainRect = main?.getBoundingClientRect()
      const mainPaddingRight = main ? parseFloat(getComputedStyle(main).paddingRight) : 0
      const elements: Record<string, ElementFrame> = {}
      for (const [key, spec] of Object.entries(settings.elements)) {
        const node = find(spec)
        if (!node) {
          elements[key] = { missing: true }
          continue
        }
        const rect = node.getBoundingClientRect()
        const style = getComputedStyle(node)
        elements[key] = {
          missing: false,
          left: rect.left,
          top: rect.top + window.scrollY,
          width: rect.width,
          height: rect.height,
          opacity: Number(style.opacity),
          display: style.display,
          visibility: style.visibility,
          transform: style.transform,
          fontSize: parseFloat(style.fontSize),
          rightGap: mainRect ? mainRect.right - mainPaddingRight - rect.right : null,
        }
      }
      const containers: Record<string, ContainerFrame> = {}
      for (const [key, spec] of Object.entries(settings.containers ?? {})) {
        const node = find(spec)
        if (!node) {
          containers[key] = { missing: true }
          continue
        }
        const kids = [...node.children].filter((child) => {
          const rect = child.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0
        })
        const rects = kids.map((child) => child.getBoundingClientRect())
        const topKeys = [...new Set(rects.map((rect) => Math.round(rect.top)))].sort((a, b) => a - b)
        const style = getComputedStyle(node)
        containers[key] = {
          missing: false,
          rows: topKeys.length,
          cols: style.display === 'grid' ? style.gridTemplateColumns.split(' ').filter(Boolean).length : 0,
          childCount: kids.length,
          rowIndexes: rects.map((rect) => topKeys.indexOf(Math.round(rect.top))),
        }
      }
      const oldRoot = getComputedStyle(root, '::view-transition-old(root)')
      const newRoot = getComputedStyle(root, '::view-transition-new(root)')
      const oldSidebar = getComputedStyle(root, '::view-transition-old(sidebar)')
      const newSidebar = getComputedStyle(root, '::view-transition-new(sidebar)')
      const sidebarGroup = getComputedStyle(root, '::view-transition-group(sidebar)')
      const sidebarPair = getComputedStyle(root, '::view-transition-image-pair(sidebar)')
      const workspaceRect = workspace?.getBoundingClientRect()
      return {
        wsLeft: workspaceRect?.left ?? 0,
        wsWidth: workspaceRect?.width ?? 0,
        wsMargin: workspace ? parseFloat(getComputedStyle(workspace).marginLeft) : 0,
        mainWidth: mainRect?.width ?? 0,
        elements,
        containers,
        rootClass: root.classList.contains('sidebar-transition'),
        liveClass: root.classList.contains('sidebar-live-workspace'),
        blocks: document.querySelectorAll('.sidebar-transition-block').length,
        oldRootDisplay: oldRoot.display,
        newRootAnimation: newRoot.animationName,
        sidebar: {
          oldWidth: parseFloat(oldSidebar.width),
          newWidth: parseFloat(newSidebar.width),
          oldOpacity: Number(oldSidebar.opacity),
          newOpacity: Number(newSidebar.opacity),
          oldAnimation: oldSidebar.animationName,
          newAnimation: newSidebar.animationName,
          groupWidth: parseFloat(sidebarGroup.width),
          pairOverflow: sidebarPair.overflow,
          oldDisplay: oldSidebar.display,
          newDisplay: newSidebar.display,
        },
        dataSidebar: root.dataset.sidebar ?? null,
      }
    }
    const before = measure()
    const start = document.startViewTransition.bind(document)
    let transition: ViewTransition | undefined
    document.startViewTransition = (update) => (transition = start(update))
    try {
      element.click()
      if (!transition) throw new Error('Missing sidebar transition')
      await transition.ready
      const animations = document.getAnimations().filter((animation) => {
        const effect = animation.effect as KeyframeEffect | null
        const pseudo = effect?.pseudoElement ?? ''
        const target = effect?.target
        return pseudo.startsWith('::view-transition') || (target instanceof Element && target.id === 'workspace')
      })
      for (const animation of animations) {
        try {
          animation.pause()
        } catch {
          // Already finished.
        }
      }
      const frames = [0, 40, 80, 120, 160].map((time) => {
        for (const animation of animations) {
          try {
            animation.currentTime = time
          } catch {
            // Already finished.
          }
        }
        return { time, state: measure() }
      })
      for (const animation of animations) {
        try {
          animation.finish()
        } catch {
          // Already finished.
        }
      }
      await transition.finished
      for (let attempt = 0; attempt < 10 && root.classList.contains('sidebar-transition'); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      const after = measure()
      const workspace = document.querySelector('#workspace')
      const sidebar = document.querySelector('.app-navigation')
      return {
        before,
        frames,
        after,
        cleanup: {
          rootClean: !root.classList.contains('sidebar-transition'),
          liveClean: !root.classList.contains('sidebar-live-workspace'),
          leftoverBlocks: document.querySelectorAll('.sidebar-transition-block').length,
          sidebarLiveWidth: sidebar?.getBoundingClientRect().width ?? 0,
          workspaceLeft: workspace?.getBoundingClientRect().left ?? 0,
        },
      }
    } finally {
      document.startViewTransition = start
    }
  }, config)
}

function expectClosed(open: number, expected: number, tolerance = 0.75): void {
  expect(Math.abs(open - expected), `${open} vs ${expected}`).toBeLessThanOrEqual(tolerance)
}

function expectSmoothValues(values: number[], before: number, after: number, label: string): void {
  const span = after - before
  expectClosed(values[0] ?? before, before, 1.25)
  expectClosed(values[values.length - 1] ?? after, after, 1.25)
  if (Math.abs(span) <= 1.25) {
    for (const value of values) expectClosed(value, before, 1.5)
    return
  }
  const low = Math.min(before, after) - 1.5
  const high = Math.max(before, after) + 1.5
  const direction = Math.sign(span)
  for (const value of values) {
    expect(value, label).toBeGreaterThanOrEqual(low)
    expect(value, label).toBeLessThanOrEqual(high)
  }
  for (let index = 1; index < values.length; index++) {
    const delta = (values[index] ?? 0) - (values[index - 1] ?? 0)
    expect(delta * direction, `${label} at frame ${index}`).toBeGreaterThanOrEqual(-1.25)
    expect(Math.abs(delta), `${label} jump at frame ${index}`).toBeLessThanOrEqual(Math.abs(span) * 0.65 + 1.5)
  }
}

function expectNoScale(transform: string, label: string): void {
  if (transform === 'none') return
  const match = /^matrix\(([^)]+)\)$/.exec(transform)
  if (!match) throw new Error(`${label}: unsupported transform ${transform}`)
  const values = match[1].split(',').map(Number)
  expect(Math.abs((values[0] ?? 0) - 1), `${label} x scale`).toBeLessThan(0.001)
  expect(Math.abs(values[1] ?? 0), `${label} xy skew`).toBeLessThan(0.001)
  expect(Math.abs(values[2] ?? 0), `${label} yx skew`).toBeLessThan(0.001)
  expect(Math.abs((values[3] ?? 0) - 1), `${label} y scale`).toBeLessThan(0.01)
}

function expectElementContinuity(key: string, before: ElementFrame, after: ElementFrame, frames: ElementFrame[]): void {
  if (before.missing || after.missing) throw new Error(`Missing element ${key}`)
  if (frames.some((frame) => frame.missing)) throw new Error(`Missing element ${key} during transition`)
  const states = frames as Array<Extract<ElementFrame, { missing: false }>>
  for (const frame of states) {
    expect(frame.width, `${key} width`).toBeGreaterThan(0)
    expect(frame.height, `${key} height`).toBeGreaterThan(0)
    expect(frame.display, `${key} display`).not.toBe('none')
    expect(frame.visibility, `${key} visibility`).not.toBe('hidden')
    expect(frame.opacity, `${key} opacity`).toBeGreaterThan(0)
    expectClosed(frame.opacity, before.opacity, 0.03)
    expect(frame.transform, `${key} transform`).toBe(before.transform)
  }
  expectNoScale(before.transform, key)
  for (const prop of ['left', 'top', 'width', 'height'] as const) {
    expectSmoothValues(
      states.map((frame) => frame[prop]),
      before[prop],
      after[prop],
      `${key}.${prop}`,
    )
  }
  const fontSizeFrames = states.map((frame) => frame.fontSize)
  expectSmoothValues(fontSizeFrames, before.fontSize, after.fontSize, `${key}.fontSize`)
}

function expectContainersStable(
  containersBefore: Record<string, ContainerFrame>,
  containersAfter: Record<string, ContainerFrame>,
  frameStates: Record<string, ContainerFrame>[],
): void {
  for (const [key, before] of Object.entries(containersBefore)) {
    if (before.missing) throw new Error(`Missing container ${key}`)
    const after = containersAfter[key]
    if (after.missing) throw new Error(`Missing container ${key}`)
    expect(after.rows, `${key} rows after`).toBe(before.rows)
    expect(after.cols, `${key} cols after`).toBe(before.cols)
    expect(after.childCount, `${key} children after`).toBe(before.childCount)
    expect(after.rowIndexes, `${key} row positions after`).toEqual(before.rowIndexes)
    for (const [index, state] of frameStates.entries()) {
      const frame = state[key]
      if (frame.missing) throw new Error(`Missing container ${key} at frame ${index}`)
      expect(frame.rows, `${key} rows at frame ${index}`).toBe(before.rows)
      expect(frame.cols, `${key} cols at frame ${index}`).toBe(before.cols)
      expect(frame.childCount, `${key} children at frame ${index}`).toBe(before.childCount)
      expect(frame.rowIndexes, `${key} row positions at frame ${index}`).toEqual(before.rowIndexes)
    }
  }
}

function expectLiveTransition(
  sample: TransitionSample,
  config: TransitionConfig,
  options: { collapse?: boolean; openWidth?: number } = {},
): void {
  expect(sample.before.rootClass).toBe(false)
  expect(sample.after.rootClass).toBe(false)
  expect(sample.cleanup.rootClean).toBe(true)
  expect(sample.cleanup.liveClean).toBe(true)
  expect(sample.cleanup.leftoverBlocks).toBe(0)
  expect(sample.frames.map(({ time }) => time)).toEqual([0, 40, 80, 120, 160])
  const oldWidth = sample.before.wsMargin
  const newWidth = sample.after.wsMargin
  expectClosed(sample.before.wsLeft, oldWidth)
  expectClosed(sample.after.wsLeft, newWidth)
  expectClosed(sample.cleanup.workspaceLeft, newWidth)
  expectClosed(sample.cleanup.sidebarLiveWidth, newWidth)
  if (options.collapse === true) expect(newWidth).toBeCloseTo(74, 1)
  if (options.collapse === false && options.openWidth !== undefined) {
    expect(newWidth).toBeCloseTo(options.openWidth, 1)
    expect(oldWidth).toBeCloseTo(74, 1)
  }
  for (const { time, state } of sample.frames) {
    expect(state.rootClass, `root class at ${time}ms`).toBe(true)
    expect(state.liveClass, `live class at ${time}ms`).toBe(true)
    expect(state.blocks, `captured blocks at ${time}ms`).toBe(0)
    expect(state.oldRootDisplay, `old root display at ${time}ms`).toBe('none')
    expect(state.newRootAnimation, `new root animation at ${time}ms`).toBe('none')
    const sidebar = state.sidebar
    expectClosed(sidebar.oldWidth, oldWidth, 1)
    expectClosed(sidebar.newWidth, newWidth, 1)
    expect(sidebar.oldDisplay, `old sidebar display at ${time}ms`).toBe('block')
    expect(sidebar.newDisplay, `new sidebar display at ${time}ms`).toBe('block')
    expect(sidebar.pairOverflow, `sidebar clip at ${time}ms`).toBe('hidden')
    expect(sidebar.oldOpacity + sidebar.newOpacity, `sidebar fade at ${time}ms`).toBeCloseTo(1, 2)
    expectClosed(sidebar.groupWidth, state.wsLeft, 1.5)
    if (time === 0) {
      expect(sidebar.oldOpacity).toBeCloseTo(1, 2)
      expect(sidebar.newOpacity).toBeCloseTo(0, 2)
      expect(sidebar.oldAnimation).toBe('sidebar-fade-out')
      expect(sidebar.newAnimation).toBe('sidebar-fade-in')
    } else if (time === 160) {
      expect(sidebar.oldOpacity).toBeCloseTo(0, 2)
      expect(sidebar.newOpacity).toBeCloseTo(1, 2)
    } else {
      expect(sidebar.oldOpacity).toBeGreaterThan(0)
      expect(sidebar.oldOpacity).toBeLessThan(1)
      expect(sidebar.newOpacity).toBeGreaterThan(0)
      expect(sidebar.newOpacity).toBeLessThan(1)
    }
  }
  const workspaceLefts = sample.frames.map(({ state }) => state.wsLeft)
  expectSmoothValues(workspaceLefts, sample.before.wsLeft, sample.after.wsLeft, 'workspace.left')
  const workspaceWidths = sample.frames.map(({ state }) => state.wsWidth)
  expectSmoothValues(workspaceWidths, sample.before.wsWidth, sample.after.wsWidth, 'workspace.width')
  for (const [key] of Object.entries(config.elements)) {
    expectElementContinuity(
      key,
      sample.before.elements[key] ?? { missing: true },
      sample.after.elements[key] ?? { missing: true },
      sample.frames.map(({ state }) => state.elements[key] ?? { missing: true }),
    )
  }
  expectContainersStable(
    sample.before.containers,
    sample.after.containers,
    sample.frames.map(({ state }) => state.containers),
  )
  for (const key of config.anchoredRight ?? []) {
    const before = sample.before.elements[key]
    const after = sample.after.elements[key]
    if (before.missing || after.missing || before.rightGap === null || after.rightGap === null) {
      throw new Error(`Missing right anchor ${key}`)
    }
    expectClosed(before.rightGap, after.rightGap, 1)
    expectClosed(before.rightGap, 0, 1)
    for (const { state } of sample.frames) {
      const frame = state.elements[key]
      if (frame.missing || frame.rightGap === null) throw new Error(`Missing anchor frame ${key}`)
      expectClosed(frame.rightGap, before.rightGap, 1.25)
    }
  }
}

async function seedStats(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const pad = (value: number) => String(value).padStart(2, '0')
    const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    const now = new Date()
    const tracks = [
      ['/tmp/sdcard/Northline - Afterglow/01 First Light.flac', 'First Light', 'Northline', 'Afterglow', 'Electronic'],
      ['/tmp/sdcard/Northline - Afterglow/02 Afterglow.flac', 'Afterglow', 'Northline', 'Afterglow', 'Electronic'],
      ['/tmp/sdcard/Mira Sol - Blue Hours/01 Blue Hours.flac', 'Blue Hours', 'Mira Sol', 'Blue Hours', 'Jazz'],
      ['/tmp/sdcard/Jazz - Golden/01 Golden.flac', 'Golden', 'Mira Sol', 'Blue Hours', 'Jazz'],
    ] as const
    const byPath: Record<string, unknown> = {}
    const byDay: Record<string, { plays: number; ms: number }> = {}
    tracks.forEach(([path, title, artist, album, genre], index) => {
      byPath[path] = {
        path,
        plays: 7 - index,
        totalMs: (7 - index) * 182_000,
        lastPlayedAt: Date.now() - index * 3_600_000,
        title,
        artist,
        album,
        genre,
      }
      for (let offset = 0; offset < 4; offset++) {
        const date = new Date(now)
        date.setDate(now.getDate() - offset)
        const key = dayKey(date)
        const entry = byDay[key] ?? { plays: 0, ms: 0 }
        entry.plays += index + 1
        entry.ms += (index + 1) * 240_000
        byDay[key] = entry
      }
    })
    localStorage.setItem('fiio-disc-host.stats.v1', JSON.stringify({ version: 1, byPath, byDay }))
  })
}

async function mockRouteData(page: Page, path: string): Promise<void> {
  if (path === 'uploads') {
    await page.addInitScript(() => {
      const upload = {
        id: 'demo',
        targetFolder: '/Music',
        currentName: 'Demo.flac',
        currentPath: '/Music/Demo.flac',
        files: [{ name: 'Demo.flac', relPath: 'Demo.flac', size: 120, done: false }],
        status: 'interrupted',
        doneFiles: 0,
        totalFiles: 1,
        loadedBytes: 60,
        totalBytes: 120,
        fileLoadedBytes: 60,
        fileTotalBytes: 120,
        speedBps: 0,
        uploaded: 0,
        failed: 0,
        startedAt: 1_700_000_000_000,
        finishedAt: null,
      }
      localStorage.setItem('fiio-disc-host.uploads.v1', JSON.stringify([upload]))
    })
  }
  if (path === 'stats') await seedStats(page)
  if (path === 'torrents') {
    await page.route('**/api/torrents', (route) =>
      route.fulfill({
        json: {
          powered: true,
          maxActive: 3,
          jobs: [
            {
              ID: 'demo-torrent',
              Name: 'Synthetic Album',
              Dir: 'Music',
              Status: 'paused',
              Added: 100,
              Received: 128_000,
              Sent: 4_096,
              Down: 0,
              Up: 0,
              Peers: 2,
              Seeds: 3,
              Files: [{ Name: 'Disc/01 Track.flac', Size: 64_000, Done: 32_000, Wanted: true }],
            },
          ],
        },
      }),
    )
  }
  if (path === 'podcast-downloads') {
    await page.route('**/api/podcasts/downloads', (route) =>
      route.fulfill({
        json: {
          jobs: [
            {
              id: 1,
              state: 'downloading',
              title: 'Synthetic episode',
              file: 'Synthetic episode.mp3',
              downloaded: 40_000,
              total: 120_000,
            },
          ],
        },
      }),
    )
  }
  if (path === 'card/trash') {
    await page.route('**/api/trash', (route) =>
      route.fulfill({
        json: {
          entries: [
            {
              id: 1,
              path: '/tmp/sdcard/Northline - Afterglow/01 First Light.flac',
              kind: 'file',
              bytes: 123_456,
              files: 1,
              trashed: 1_717_200_000,
              complete: true,
            },
          ],
          count: 1,
          bytes: 123_456,
          truncated: false,
        },
      }),
    )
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

const hostMediaRoutes = new Set(['', 'movies', 'series', 'podcasts', 'photos'])

const mediaTabs = { selector: '#main nav[aria-label="Media"]' }
const transfersTabs = { selector: '#main nav[aria-label="Transfers"]' }
const pageTabs = { selector: '#main nav.ui-tabs' }

const videoConfig: TransitionConfig = {
  elements: {
    heading: { selector: '#main h1' },
    mediaTabs,
    toolbar: { selector: '#main .ui-toolbar' },
    importButton: { selector: '#main .ui-toolbar button' },
    poster: { selector: '#main .aspect-video' },
    playButton: { selector: '#main .aspect-video button' },
    caption: { selector: '#main .aspect-video + div strong' },
  },
  containers: {
    mediaTabs,
    toolbar: { selector: '#main .ui-toolbar' },
    grid: { selector: '#main .grid-cols-3' },
  },
}

const seriesConfig: TransitionConfig = {
  ...videoConfig,
  elements: {
    ...videoConfig.elements,
    groupChips: { selector: '#main .mb-18 button' },
  },
}

const photosConfig: TransitionConfig = {
  elements: {
    heading: { selector: '#main h1' },
    mediaTabs,
    toolbar: { selector: '#main .photos-toolbar' },
    photoTabs: { selector: '#main .photos-toolbar nav.ui-tabs' },
    photosButton: { selector: '#main .photos-toolbar button', text: ['Photos'] },
    albumsButton: { selector: '#main .photos-toolbar button', text: ['Albums'] },
    monthHeading: { selector: '#main .photo-timeline section h2' },
    photoCell: { selector: '#main .photo-timeline section > div > button' },
    photoImage: { selector: '#main .photo-timeline section img' },
  },
  containers: {
    mediaTabs,
    toolbar: { selector: '#main .photos-toolbar' },
    photoTabs: { selector: '#main .photos-toolbar nav.ui-tabs' },
    timeline: { selector: '#main .photo-timeline' },
    firstGroup: { selector: '#main .photo-timeline section > div' },
  },
}

const routeConfigs: Array<{
  path: string
  name: string
  config: TransitionConfig
  check?: (sample: TransitionSample) => void
  openWidth?: (width: number) => number
}> = [
  {
    path: '',
    name: 'Home',
    config: {
      elements: {
        heading: { selector: '.wave-stage h1' },
        waveButton: { selector: '.wave-stage .wave-start' },
        waveOpen: { selector: '.wave-stage .wave-open' },
        backdrop: { selector: '.home-backdrop' },
        podcastsLink: { selector: '#main a[href="#/podcasts"]' },
        allAlbums: { selector: '#main button', text: ['All albums', 'Все альбомы'] },
        albumGrid: { selector: '[data-testid="recent-albums"]' },
        albumCard: { selector: '[data-testid="recent-albums"] article' },
        podcastCard: { selector: '#main .shows > *' },
      },
      containers: {
        albumGrid: { selector: '[data-testid="recent-albums"]' },
        podcastShows: { selector: '#main .shows' },
      },
      anchoredRight: ['podcastsLink', 'allAlbums'],
    },
  },
  { path: 'movies', name: 'Movies', config: videoConfig },
  { path: 'series', name: 'Series', config: seriesConfig },
  {
    path: 'podcasts',
    name: 'Podcasts',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        mediaTabs,
        toolbar: { selector: '#main form.ui-toolbar' },
        queryInput: { selector: '#main form.ui-toolbar input' },
        searchButton: { selector: '#main form.ui-toolbar button[type="submit"]' },
        addButton: { selector: '#main form.ui-toolbar button', text: ['Add', 'Добавить'] },
        downloadsLink: { selector: '#main a[href="#/podcast-downloads"]' },
        showsHeading: { selector: '#main h2', text: ['My podcasts', 'Мои подкасты'] },
        showCard: { selector: '#main .library-tiles button' },
        recentRow: { selector: '#main .ui-media-row' },
      },
      containers: {
        mediaTabs,
        toolbar: { selector: '#main form.ui-toolbar' },
        showsGrid: { selector: '#main .library-tiles' },
      },
    },
  },
  { path: 'photos', name: 'Photos', config: photosConfig },
  {
    path: 'torrents',
    name: 'Transfers',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: transfersTabs,
        job: { selector: '#main article' },
        jobTitle: { selector: '#main article h3' },
        progress: { selector: '#main .ui-progress' },
      },
      containers: { tabs: transfersTabs },
    },
  },
  {
    path: 'podcast-downloads',
    name: 'Podcast downloads',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: transfersTabs,
        job: { selector: '#main .ui-queue-row' },
        jobTitle: { selector: '#main .ui-queue-row p' },
        progress: { selector: '#main .ui-progress' },
      },
      containers: { tabs: transfersTabs },
    },
  },
  {
    path: 'uploads',
    name: 'Uploads',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: transfersTabs,
        job: { selector: '#main .ui-queue-row' },
        jobName: { selector: '#main .ui-queue-row p' },
      },
      containers: { tabs: transfersTabs },
    },
  },
  {
    path: 'stats',
    name: 'Stats',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: { selector: '#main nav[aria-label="Stats"]' },
        totals: { selector: '#main dl.totals' },
        activity: { selector: '#main [data-testid="stats-activity"]' },
        recentRow: { selector: '#main ul li.ui-line' },
        reset: { selector: '#main button', text: ['Reset', 'Сброс'] },
      },
      containers: {
        tabs: { selector: '#main nav[aria-label="Stats"]' },
        totals: { selector: '#main dl.totals' },
        activity: { selector: '#main [data-testid="stats-activity"]' },
      },
    },
  },
  {
    path: 'board',
    name: 'Board',
    config: {
      elements: {
        board: { selector: '#main .whiteboard' },
        canvas: { selector: '#main .whiteboard svg.canvas' },
        welcome: { selector: '#main .whiteboard .welcome' },
        toolbar: { selector: '#main .whiteboard nav.float' },
        toolbarButton: { selector: '#main .whiteboard nav.float button' },
        peers: { selector: '#main .whiteboard .peers' },
      },
      containers: { toolbar: { selector: '#main .whiteboard nav.float' } },
    },
  },
  {
    path: 'settings',
    name: 'Settings',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: pageTabs,
        appearance: { selector: '[data-testid="settings-appearance"]' },
        themeButton: { selector: '[data-testid="settings-appearance"] button' },
      },
      containers: { tabs: pageTabs },
    },
  },
  {
    path: 'card',
    name: 'Card',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: pageTabs,
        usage: { selector: '[data-testid="card-usage"]' },
        albumRow: { selector: '[data-testid="space-albums"] li' },
      },
      containers: { tabs: pageTabs },
    },
  },
  {
    path: 'card/files',
    name: 'Card files',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: pageTabs,
        path: { selector: '[data-testid="files-path"]' },
      },
      containers: { tabs: pageTabs },
    },
  },
  {
    path: 'card/trash',
    name: 'Card trash',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: pageTabs,
        trashRow: { selector: '[data-testid="trash-list"] li' },
      },
      containers: { tabs: pageTabs },
    },
  },
  {
    path: 'card/state',
    name: 'Card state',
    config: {
      elements: {
        heading: { selector: '#main h1' },
        tabs: pageTabs,
        firstRow: { selector: '[data-testid="state-identified"]' },
        button: { selector: '[data-testid="state-identified"] button' },
      },
      containers: { tabs: pageTabs },
    },
  },
]

for (const { path, name, config } of routeConfigs) {
  for (const width of [950, 1280] as const) {
    test(`${name} keeps its live layout continuous at ${width}px during the sidebar transition`, async ({
      page,
      baseURL,
    }, info) => {
      test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
      await page.setViewportSize({ width, height: 900 })
      await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
      await mockRouteData(page, path)
      if (hostMediaRoutes.has(path)) await mockHostMedia(page, baseURL)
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
        const sample = await sampleTransition(page.getByRole('button', { name: action }), config)
        expectLiveTransition(sample, config, { collapse: action === 'Collapse sidebar', openWidth })
        if (path === 'movies' || path === 'series') {
          const states = [sample.before, ...sample.frames.map(({ state }) => state), sample.after]
          for (const state of states) {
            const poster = state.elements.poster
            if (poster.missing) throw new Error('Missing video poster')
            expect(poster.width / poster.height).toBeCloseTo(16 / 9, 2)
          }
        }
      }
    })
  }
}

for (const { path, name, config } of routeConfigs.filter(({ path }) =>
  ['', 'series', 'photos', 'podcasts'].includes(path),
)) {
  test(`${name} keeps its live layout continuous on both sides of the 1100px breakpoint`, async ({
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
        const sample = await sampleTransition(page.getByRole('button', { name: action }), config)
        expectLiveTransition(sample, config, { collapse: action === 'Collapse sidebar', openWidth })
      }
    }
  })
}

test('Home keeps both podcast and album actions anchored and working', async ({ page, baseURL }, info) => {
  test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
  await page.setViewportSize({ width: 950, height: 900 })
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await mockHostMedia(page, baseURL)
  await page.goto('/#/')
  await expectPopulatedMedia(page, '')
  const main = page.locator('#main')
  const podcasts = main.getByRole('link', { name: /^(My podcasts|Мои подкасты)$/ })
  const albums = main.getByRole('button', { name: /^(All albums|Все альбомы)$/ })
  for (const action of ['Collapse sidebar', 'Expand sidebar']) {
    await page.getByRole('button', { name: action }).click()
    await expect(page.locator('html')).not.toHaveClass(/sidebar-transition/)
    for (const element of [podcasts, albums]) {
      await expect(element).toBeVisible()
      await expect(element.locator('svg')).toHaveCount(1)
      const gap = await element.evaluate((node) => {
        const mainEl = document.querySelector('#main')
        if (!mainEl) throw new Error('Missing main')
        const style = getComputedStyle(mainEl)
        return (
          mainEl.getBoundingClientRect().right - parseFloat(style.paddingRight) - node.getBoundingClientRect().right
        )
      })
      expect(Math.abs(gap)).toBeLessThan(1.5)
    }
  }
  await podcasts.click()
  await expect(page).toHaveURL(/#\/podcasts$/)
  await page.goto('/#/')
  await expectPopulatedMedia(page, '')
  await albums.click()
  await expect(page).toHaveURL(/#\/albums$/)
})

test('Photos keeps row membership, sticky month headings and scroll stable', async ({ page, baseURL }, info) => {
  test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
  await page.setViewportSize({ width: 950, height: 600 })
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await mockHostMedia(page, baseURL)
  await page.goto('/#/photos')
  await expectPopulatedMedia(page, 'photos')
  // Scrolling past a queued thumbnail removes it from the lazy loader's queue.
  const cells = page.locator('#main .photo-timeline section > div > button')
  await expect(cells).toHaveCount(18)
  for (const cell of await cells.all()) {
    await cell.scrollIntoViewIfNeeded()
    await expect(cell.locator('img')).toBeVisible()
  }
  await page.evaluate(() => window.scrollTo(0, 0))
  await expect(cells.locator('img')).toHaveCount(18)
  const rows = () =>
    page.locator('#main .photo-timeline section').evaluateAll((sections) =>
      sections.map((section) => {
        const group = section.querySelector(':scope > div')
        if (!group) return []
        const kids = [...group.children].filter((child) => {
          const rect = child.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0
        })
        const tops = [...new Set(kids.map((child) => Math.round(child.getBoundingClientRect().top)))].sort(
          (a, b) => a - b,
        )
        return kids.map((child) => tops.indexOf(Math.round(child.getBoundingClientRect().top)))
      }),
    )
  const initialRows = await rows()
  expect(initialRows.some((group) => new Set(group).size > 1)).toBe(true)
  for (const [theme, action] of [
    ['light', 'Collapse sidebar'],
    ['dark', 'Expand sidebar'],
    ['dark', 'Collapse sidebar'],
    ['light', 'Expand sidebar'],
  ] as const) {
    await page.emulateMedia({ colorScheme: theme })
    const sample = await sampleTransition(page.getByRole('button', { name: action }), photosConfig)
    expectLiveTransition(sample, photosConfig, {
      collapse: action === 'Collapse sidebar',
      openWidth: 190,
    })
    expect(await rows()).toEqual(initialRows)
  }
  const month = page.locator('#main .photo-timeline section').nth(2)
  await page.evaluate(() => {
    const section = [...document.querySelectorAll('#main .photo-timeline section')].at(2)
    if (!section) throw new Error('Missing month section')
    window.scrollTo(0, section.getBoundingClientRect().top + window.scrollY + 240)
  })
  const heading = month.locator('h2')
  await expect(heading).toBeVisible()
  const topBefore = await heading.evaluate((node) => node.getBoundingClientRect().top)
  expect(topBefore).toBeLessThan(95)
  const scrolledSample = await sampleTransition(
    page.getByRole('button', { name: /^(Collapse sidebar|Expand sidebar)$/ }),
    {
      elements: {
        heading: { selector: '#main .photo-timeline section:nth-of-type(3) h2' },
        photo: { selector: '#main .photo-timeline section:nth-of-type(3) button' },
      },
      containers: { group: { selector: '#main .photo-timeline section:nth-of-type(3) > div' } },
    },
  )
  expectLiveTransition(scrolledSample, {
    elements: {
      heading: { selector: '#main .photo-timeline section:nth-of-type(3) h2' },
      photo: { selector: '#main .photo-timeline section:nth-of-type(3) button' },
    },
    containers: { group: { selector: '#main .photo-timeline section:nth-of-type(3) > div' } },
  })
  expect(await rows()).toEqual(initialRows)

  await page.getByRole('button', { name: 'Albums', exact: true }).click()
  const albumsGrid = page.locator('#main .library-tiles')
  await expect(albumsGrid.locator('button').first()).toBeVisible()
  const albumConfig: TransitionConfig = {
    elements: {
      heading: { selector: '#main h1' },
      toolbar: { selector: '#main .photos-toolbar' },
      albumCard: { selector: '#main .library-tiles button' },
    },
    containers: {
      toolbar: { selector: '#main .photos-toolbar' },
      grid: { selector: '#main .library-tiles' },
    },
  }
  for (const action of ['Expand sidebar', 'Collapse sidebar']) {
    const sample = await sampleTransition(page.getByRole('button', { name: action }), albumConfig)
    expectLiveTransition(sample, albumConfig, { collapse: action === 'Collapse sidebar', openWidth: 190 })
  }
})

test('Photos toolbar stays on one row across sidebar states at 810px', async ({ page, baseURL }, info) => {
  test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
  await page.setViewportSize({ width: 810, height: 900 })
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await mockHostMedia(page, baseURL)
  await page.goto('/#/photos')
  await expectPopulatedMedia(page, 'photos')
  const config: TransitionConfig = {
    elements: {
      heading: { selector: '#main h1' },
      toolbar: { selector: '#main .photos-toolbar' },
      photosButton: { selector: '#main .photos-toolbar button', text: ['Photos'] },
    },
    containers: {
      toolbar: { selector: '#main .photos-toolbar' },
      tabs: { selector: '#main .photos-toolbar nav.ui-tabs' },
    },
  }
  for (const action of ['Collapse sidebar', 'Expand sidebar']) {
    const sample = await sampleTransition(page.getByRole('button', { name: action }), config)
    expectLiveTransition(sample, config, { collapse: action === 'Collapse sidebar', openWidth: 190 })
  }
})

test('Home stays continuous across responsive thresholds and at 1920px', async ({ page, baseURL }, info) => {
  test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await mockHostMedia(page, baseURL)
  const config = routeConfigs.find(({ path }) => path === '')?.config
  if (!config) throw new Error('Missing Home config')
  for (const width of [850, 851, 1119, 1120, 1920] as const) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/#/')
    await expectPopulatedMedia(page, '')
    const openWidth = width <= 1100 ? 190 : 224
    for (const [theme, action] of [
      ['light', 'Collapse sidebar'],
      ['dark', 'Expand sidebar'],
      ['dark', 'Collapse sidebar'],
      ['light', 'Expand sidebar'],
    ] as const) {
      await page.emulateMedia({ colorScheme: theme })
      const sample = await sampleTransition(page.getByRole('button', { name: action }), config)
      expectLiveTransition(sample, config, { collapse: action === 'Collapse sidebar', openWidth })
    }
  }
})

for (const path of ['clap', 'youtube', 'disliked']) {
  test(`${path} keeps the snapshot transition visible without old layers`, async ({ page }, info) => {
    test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
    await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
    for (const width of [950, 1280] as const) {
      await page.setViewportSize({ width, height: 900 })
      await page.goto('/#/' + path)
      await expect(page.locator('#main > *').first()).toBeVisible()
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
            const animations = document.getAnimations().filter((animation) => {
              const pseudo = (animation.effect as KeyframeEffect | null)?.pseudoElement ?? ''
              return pseudo.startsWith('::view-transition')
            })
            for (const animation of animations) animation.pause()
            const frames = [0, 40, 80, 120, 160].map((time) => {
              for (const animation of animations) animation.currentTime = time
              const blockNames = [
                ...new Set(
                  [...document.querySelectorAll<HTMLElement>('.sidebar-transition-block')]
                    .map((block) => getComputedStyle(block).viewTransitionName)
                    .filter((name) => name && name !== 'none'),
                ),
              ]
              const names = ['sidebar-workspace', ...blockNames]
              return {
                time,
                layers: names.map((name) => ({
                  name,
                  oldHidden: getComputedStyle(root, `::view-transition-old(${name})`).display === 'none',
                  liveDisplay: getComputedStyle(root, `::view-transition-new(${name})`).display,
                  liveOpacity: getComputedStyle(root, `::view-transition-new(${name})`).opacity,
                  liveAnimation: getComputedStyle(root, `::view-transition-new(${name})`).animationName,
                  liveMix: getComputedStyle(root, `::view-transition-new(${name})`).mixBlendMode,
                })),
                sidebar: {
                  oldWidth: parseFloat(getComputedStyle(root, '::view-transition-old(sidebar)').width),
                  liveWidth: parseFloat(getComputedStyle(root, '::view-transition-new(sidebar)').width),
                  oldOpacity: Number(getComputedStyle(root, '::view-transition-old(sidebar)').opacity),
                  liveOpacity: Number(getComputedStyle(root, '::view-transition-new(sidebar)').opacity),
                  pairOverflow: getComputedStyle(root, '::view-transition-image-pair(sidebar)').overflow,
                },
              }
            })
            for (const animation of animations) animation.finish()
            await transition.finished
            await new Promise((resolve) => setTimeout(resolve, 0))
            return {
              blockCount: document.querySelectorAll('.sidebar-transition-block').length,
              frames,
              rootClean: !root.classList.contains('sidebar-transition'),
              liveClass: root.classList.contains('sidebar-live-workspace'),
              sidebarWidth: document.querySelector('.app-navigation')?.getBoundingClientRect().width ?? 0,
            }
          } finally {
            document.startViewTransition = start
          }
        })
        expect(result.rootClean).toBe(true)
        expect(result.liveClass).toBe(false)
        expect(result.blockCount).toBe(0)
        const openWidth = width <= 1100 ? 190 : 224
        expect(result.sidebarWidth).toBeCloseTo(action === 'Collapse sidebar' ? 74 : openWidth, 1)
        for (const frame of result.frames) {
          for (const layer of frame.layers) {
            expect(layer.oldHidden, `${layer.name} old at ${frame.time}ms`).toBe(true)
            expect(layer.liveDisplay, `${layer.name} display at ${frame.time}ms`).toBe('block')
            expect(layer.liveOpacity, `${layer.name} opacity at ${frame.time}ms`).toBe('1')
            expect(layer.liveAnimation, `${layer.name} animation at ${frame.time}ms`).toBe('none')
            expect(layer.liveMix, `${layer.name} blend at ${frame.time}ms`).toBe('normal')
          }
          expect(frame.sidebar.pairOverflow).toBe('hidden')
          expect(frame.sidebar.oldWidth + frame.sidebar.liveWidth).toBeGreaterThan(0)
          expect(frame.sidebar.oldOpacity + frame.sidebar.liveOpacity).toBeCloseTo(1, 2)
        }
      }
    }
  })
}

test('detail routes keep the pinned heading aligned while the snapshot moves', async ({ page }, info) => {
  test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
  await page.setViewportSize({ width: 950, height: 600 })
  await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
  await page.goto('/#/album/Afterglow/Northline')
  await expect(page.getByRole('heading', { name: 'Afterglow', level: 1 })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'Stay a Little Longer' })).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, 700))
  const sticky = page.getByTestId('sticky-heading')
  await expect(sticky).toBeVisible()
  const measure = () =>
    sticky.evaluate((node) => {
      const rect = node.getBoundingClientRect()
      return { left: rect.left, top: rect.top, width: rect.width }
    })
  await expect.poll(async () => (await measure()).top).toBeCloseTo(0, 1)
  const before = await measure()
  expect(before.top).toBeCloseTo(0, 1)
  expect(before.left).toBeCloseTo(190, 1)
  for (const [theme, action] of [
    ['light', 'Collapse sidebar'],
    ['dark', 'Expand sidebar'],
    ['dark', 'Collapse sidebar'],
    ['light', 'Expand sidebar'],
  ] as const) {
    await page.emulateMedia({ colorScheme: theme })
    const layers = await page.getByRole('button', { name: action }).evaluate(async (button) => {
      if (!(button instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
      const root = document.documentElement
      const start = document.startViewTransition.bind(document)
      let transition: ViewTransition | undefined
      document.startViewTransition = (update) => (transition = start(update))
      try {
        button.click()
        if (!transition) throw new Error('Missing sidebar transition')
        await transition.ready
        const animations = document.getAnimations().filter((animation) => {
          const pseudo = (animation.effect as KeyframeEffect | null)?.pseudoElement ?? ''
          return pseudo.startsWith('::view-transition')
        })
        for (const animation of animations) animation.pause()
        const checks = [0, 40, 80, 120, 160].map((time) => {
          for (const animation of animations) animation.currentTime = time
          const oldWorkspace = getComputedStyle(root, '::view-transition-old(sidebar-workspace)')
          const newWorkspace = getComputedStyle(root, '::view-transition-new(sidebar-workspace)')
          return {
            time,
            liveClass: root.classList.contains('sidebar-live-workspace'),
            oldHidden: oldWorkspace.display === 'none',
            newDisplay: newWorkspace.display,
            newOpacity: newWorkspace.opacity,
            newAnimation: newWorkspace.animationName,
          }
        })
        for (const animation of animations) animation.finish()
        await transition.finished
        await new Promise((resolve) => setTimeout(resolve, 0))
        return {
          checks,
          blocks: document.querySelectorAll('.sidebar-transition-block').length,
          rootClean: !root.classList.contains('sidebar-transition'),
        }
      } finally {
        document.startViewTransition = start
      }
    })
    expect(layers.rootClean).toBe(true)
    expect(layers.blocks).toBe(0)
    for (const check of layers.checks) {
      expect(check.liveClass).toBe(false)
      expect(check.oldHidden, `old workspace at ${check.time}ms`).toBe(true)
      expect(check.newDisplay).toBe('block')
      expect(check.newOpacity).toBe('1')
      expect(check.newAnimation).toBe('none')
    }
    await expect(sticky).toBeVisible()
    await expect.poll(async () => (await measure()).top).toBeCloseTo(0, 1)
    const after = await measure()
    expect(after.top).toBeCloseTo(0, 1)
    expect(after.left).toBeCloseTo(action === 'Collapse sidebar' ? 74 : 190, 1)
  }
})

for (const item of [
  { path: '', name: 'Home', selector: '.wave-stage h1' },
  { path: 'photos', name: 'Photos', selector: '#main .photo-timeline section > div > button' },
] as const) {
  test(`${item.name} matches real-time playback without a cleanup nudge`, async ({ page, baseURL }, info) => {
    test.skip(info.project.use.isMobile === true || !!process.env.E2E_BASE_URL, 'Desktop mock gateway')
    await page.setViewportSize({ width: 950, height: 900 })
    await page.addInitScript(() => localStorage.setItem('disc-player.language', 'en'))
    await mockHostMedia(page, baseURL)
    await page.goto('/#/' + item.path)
    await expectPopulatedMedia(page, item.path)
    for (const action of ['Collapse sidebar', 'Expand sidebar']) {
      const result = await page.getByRole('button', { name: action }).evaluate(async (button, selector) => {
        if (!(button instanceof HTMLButtonElement)) throw new Error('Missing sidebar toggle')
        const root = document.documentElement
        const workspace = document.querySelector('#workspace')
        const target = document.querySelector(selector)
        if (!(workspace instanceof HTMLElement) || !(target instanceof HTMLElement)) {
          throw new Error('Missing live elements')
        }
        const measure = () => ({
          wsLeft: workspace.getBoundingClientRect().left,
          wsWidth: workspace.getBoundingClientRect().width,
          targetLeft: target.getBoundingClientRect().left,
          targetWidth: target.getBoundingClientRect().width,
          rootClass: root.classList.contains('sidebar-transition'),
        })
        const before = measure()
        const samples: Array<{ at: number; value: ReturnType<typeof measure> }> = []
        const start = performance.now()
        button.click()
        await new Promise<void>((resolve) => {
          const tick = (stamp: number) => {
            const value = measure()
            samples.push({ at: stamp - start, value })
            if (root.classList.contains('sidebar-transition') && stamp - start < 600) {
              requestAnimationFrame(tick)
            } else {
              resolve()
            }
          }
          requestAnimationFrame(tick)
        })
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return {
          before,
          samples,
          after: measure(),
          rootClean: !root.classList.contains('sidebar-transition'),
        }
      }, item.selector)
      expect(result.rootClean).toBe(true)
      expect(result.after.rootClass).toBe(false)
      expect(result.samples.length).toBeGreaterThanOrEqual(3)
      const withClass = result.samples.filter(({ value }) => value.rootClass)
      expect(withClass.length).toBeGreaterThanOrEqual(2)
      const last = result.samples.at(-1)?.value
      const previous = result.samples.at(-2)?.value
      if (!last || !previous) throw new Error('Missing real-time frames')
      expect(Math.abs(last.wsLeft - result.after.wsLeft)).toBeLessThan(2)
      expect(Math.abs(last.wsWidth - result.after.wsWidth)).toBeLessThan(2)
      expect(Math.abs(last.targetLeft - result.after.targetLeft)).toBeLessThan(2)
      expect(Math.abs(last.targetWidth - result.after.targetWidth)).toBeLessThan(2)
      const first = withClass.at(0)?.value
      const final = withClass.at(-1)?.value
      if (!first || !final) throw new Error('Missing class frames')
      expect(first.wsLeft).toBeCloseTo(result.before.wsLeft, 0)
      expect(final.wsLeft).toBeCloseTo(result.after.wsLeft, 0)
      for (const key of ['wsLeft', 'wsWidth', 'targetLeft', 'targetWidth'] as const) {
        const start = result.before[key]
        const end = result.after[key]
        const direction = Math.sign(end - start)
        if (direction === 0) continue
        for (let index = 1; index < withClass.length; index++) {
          const previousValue = withClass[index - 1]?.value[key] ?? start
          const value = withClass[index]?.value[key] ?? end
          expect((value - previousValue) * direction, `${key} realtime step ${index}`).toBeGreaterThanOrEqual(-2)
        }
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
      await expect(heading).toBeVisible()
      // CollectionGate swaps its loading heading for the loaded one; wait for the
      // swap after the heading exists so the measured element is the loaded one.
      await expect(page.locator('main [aria-busy="true"]')).toHaveCount(0)
      const box = await heading.evaluate((el) => {
        const { x, y, height } = el.getBoundingClientRect()
        return [x, y, height]
      })
      expect(box[2], `${path} heading height`).toBeGreaterThan(0)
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
