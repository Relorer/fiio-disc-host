import { test, expect, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdir, writeFile, readFile } from 'node:fs/promises'

async function connectionLink(page: Page) {
  await page.locator('.members').click()
  const section = page.locator('details')
  if (!(await section.evaluate((el) => el.hasAttribute('open')))) await section.locator('summary').click()
  else if (!(await section.locator('input').count())) {
    await section.locator('summary').click()
    await section.locator('summary').click()
  }
  const link = await section.locator('input').inputValue()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  return link
}

test('board peers share drawings after Host goes offline', async ({ page, context }) => {
  const unexpected: string[] = []
  await context.route('**/api/**', async (route) => {
    const req = route.request()
    if (!req.url().includes('/api/board?') || req.headers()['x-disc-board'] !== '1') {
      unexpected.push(req.url())
      return route.abort()
    }
    return route.continue()
  })
  await page.goto('/?board')
  await page.getByRole('button', { name: 'Pen', exact: true }).click()
  await page.locator('.canvas').click({ position: { x: 50, y: 150 } })
  await expect(page.getByRole('button', { name: /Invite|Settings/ })).toHaveCount(0)
  await expect(page.locator('.members .avatar')).toHaveAttribute('aria-label', /^[A-Z][a-z]+ [A-Z][a-z]+$/)
  const guest = await context.newPage()
  await guest.emulateMedia({ colorScheme: 'dark' })
  await guest.goto(await connectionLink(page))
  await expect(guest.locator('polyline')).toHaveCount(1, { timeout: 15000 })
  const contents = Buffer.alloc(1200007)
  for (let n = 0; n < contents.length; n++) contents[n] = n % 251
  await guest
    .locator('input[type=file]:not([webkitdirectory])')
    .setInputFiles({ name: 'sample.bin', mimeType: 'application/octet-stream', buffer: contents })
  await expect(page.getByText('sample.bin')).toBeVisible()
  const card = guest.locator('.file')
  const before = await card.evaluate((el) => el.getBoundingClientRect().x)
  await card.hover({ position: { x: 40, y: 40 } })
  await guest.mouse.down()
  await guest.mouse.move(before + 70, 230)
  await guest.mouse.up()
  const after = await card.evaluate((el) => el.getBoundingClientRect().x)
  expect(after).toBeGreaterThan(before + 25)
  await expect.poll(() => page.locator('.file').evaluate((el) => el.getBoundingClientRect().x)).toBeCloseTo(after, 0)
  const reader = await context.newPage()
  await reader.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }))
  await reader.goto(await connectionLink(page))
  await expect(reader.getByText('sample.bin')).toBeVisible({ timeout: 15000 })
  await expect(reader.getByText('3 online')).toBeVisible()
  await context.route('**/*', (route) => {
    unexpected.push(route.request().url())
    return route.abort()
  })
  await guest.getByRole('button', { name: 'Note', exact: true }).click()
  await guest.locator('textarea').fill('Local only')
  await guest.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Local only')).toBeVisible()
  await page.getByRole('button', { name: 'Erase', exact: true }).click()
  await page.getByText('Local only').click()
  await expect(guest.locator('.note')).toHaveCount(0)
  const saved = reader.waitForEvent('download')
  await reader.getByText('↓ Download').click()
  const download = await saved
  expect(download.suggestedFilename()).toBe('sample.bin')
  expect((await readFile(await download.path())).equals(contents)).toBe(true)
  await page.close()
  await expect(reader.getByText('2 online')).toBeVisible()
  await reader.getByRole('button', { name: 'Pen', exact: true }).click()
  await reader.locator('.canvas').click({ position: { x: 85, y: 185 } })
  await expect(guest.locator('polyline')).toHaveCount(2)
  await guest.locator('.members').click()
  await guest.getByText('Disconnect').click()
  await expect(reader.getByText('Offline', { exact: true })).toBeVisible({ timeout: 10000 })
  await reader.waitForTimeout(2300)
  expect(unexpected).toEqual([])
  await context.unroute('**/*')
  await reader.locator('.canvas').click({ position: { x: 95, y: 195 } })
  await guest.getByRole('button', { name: 'Pen', exact: true }).click()
  await guest.locator('.canvas').click({ position: { x: 90, y: 190 } })
  const url = await connectionLink(guest)
  await reader.locator('.members').click()
  await expect(reader.getByRole('button',{name:'Merge'})).toHaveCount(0)
  await reader.evaluate(link=>{
    const data=new DataTransfer()
    data.setData('text/plain',link)
    window.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data}))
  },url)
  await expect(reader.locator('polyline')).toHaveCount(4, { timeout: 10000 })
  await expect(guest.locator('polyline')).toHaveCount(4)
  const picture = await guest.locator('.members').screenshot()
  await guest
    .locator('input[type=file]:not([webkitdirectory])')
    .setInputFiles({ name: 'picture.png', mimeType: 'image/png', buffer: picture })
  await expect(reader.locator('.file canvas')).toBeVisible()
  await expect.poll(() => reader.locator('.file canvas').evaluate((el: HTMLCanvasElement) => el.width)).not.toBe(300)
  await guest.locator('.file').filter({ hasText: 'sample.bin' }).getByText('Stop sharing').click()
  await expect(reader.getByText('sample.bin')).toHaveCount(0)
})

test('folder archive, resize, reload and confirmed clear', async ({ page, context }, info) => {
  const folder = info.outputPath('Music')
  for (const part of ['one', 'two']) {
    await mkdir(join(folder, part), { recursive: true })
    await writeFile(join(folder, part, 'same.txt'), part)
  }
  await writeFile(join(folder, 'empty.bin'), '')
  await writeFile(join(folder, 'bytes.bin'), Buffer.alloc(131111, 65))
  await page.goto('/?board')
  await page.locator('[webkitdirectory]').setInputFiles(folder)
  await expect(page.getByText('Music.tar')).toBeVisible()
  const grip = page.locator('.file .resize')
  const gripBox = await grip.boundingBox()
  if (!gripBox) throw Error('missing resize handle')
  await grip.hover()
  await page.mouse.down()
  await page.mouse.move(gripBox.x + 58, gripBox.y + 51)
  await page.mouse.up()
  const width = await page.locator('.file').evaluate((el) => el.clientWidth)
  expect(width).toBeGreaterThan(265)
  await page.locator('.zoom button').last().click()
  await page.reload()
  await expect(page.getByText('125%')).toBeVisible()
  await expect(page.getByText('Music.tar')).toBeVisible()
  expect(await page.locator('.file').evaluate((el) => el.clientWidth)).toBe(width)
  const guest = await context.newPage()
  await guest.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }))
  await guest.goto(await connectionLink(page))
  await expect(guest.getByText('Music.tar')).toBeVisible({ timeout: 12000 })
  expect(await guest.locator('.file').evaluate((el) => el.clientWidth)).toBe(width)
  const saved = guest.waitForEvent('download')
  await guest.getByText('↓ Download').click()
  const download = await saved
  expect(download.suggestedFilename()).toBe('Music.tar')
  const path = await download.path()
  for (const part of ['one', 'two']) {
    expect(execFileSync('tar', ['-xOf', path, 'Music/' + part + '/same.txt']).toString()).toBe(part)
  }
  expect(execFileSync('tar', ['-xOf', path, 'Music/bytes.bin']).equals(Buffer.alloc(131111, 65))).toBe(true)
  expect(execFileSync('tar', ['-tf', path]).toString()).toContain('Music/empty.bin')
  await page.locator('.trash').click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('.file')).toBeVisible()
  await page.locator('.trash').click()
  await page.locator('.danger').click()
  await expect(guest.locator('.file')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.welcome')).toBeVisible()
  await expect(page.locator('.file')).toHaveCount(0)
})

test('video cards send a frame and keep it after reload', async ({ page, context }) => {
  await page.goto('/?board')
  const peer = await context.newPage()
  await peer.goto(await connectionLink(page))
  await expect(page.getByText('2 online')).toBeVisible({ timeout: 15000 })
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error()
    const stream = canvas.captureStream(20)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' })
    const result = new Promise<Blob>((resolve) => {
      recorder.ondataavailable = (event) => resolve(event.data)
    })
    recorder.start()
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = '#ff3311'
      ctx.fillRect(0, 0, 640, 360)
      ctx.fillStyle = 'white'
      ctx.fillRect(i * 10, 10, 5, 5)
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
    recorder.stop()
    const video = await result
    for (const track of stream.getTracks()) track.stop()
    const data = new DataTransfer()
    data.items.add(new File([video], 'sample.webm', { type: 'video/webm' }))
    const input = document.querySelector<HTMLInputElement>('input[type=file]:not([webkitdirectory])')
    if (!input) throw Error()
    input.files = data.files
    input.dispatchEvent(new Event('change'))
  })
  for (const tab of [page, peer]) {
    const canvas = tab.locator('.file canvas')
    await expect(canvas).toHaveAttribute('width', '420', { timeout: 6000 })
    expect(
      await canvas.evaluate((el: HTMLCanvasElement) => el.getContext('2d')?.getImageData(100, 100, 1, 1).data[0]),
    ).toBeGreaterThan(220)
  }
  await peer.reload()
  await expect(peer.locator('.file canvas')).toHaveAttribute('width', '420')
})

test('SVG and disk video cards generate previews and regenerate saved cards without previews', async ({
  page,
}, info) => {
  const svgPath = info.outputPath('shape.svg')
  await writeFile(
    svgPath,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 280"><rect width="420" height="280" fill="#22aa44"/></svg>',
  )
  const webmPath = info.outputPath('clip.webm')
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=#ee3311:s=640x360:d=1.5',
      '-c:v',
      'libvpx',
      '-b:v',
      '200k',
      '-an',
      webmPath,
    ],
    { stdio: 'ignore' },
  )
  const mp4Path = info.outputPath('clip.mp4')
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=#2244ee:s=640x360:d=1.5',
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '200k',
      '-movflags',
      '+faststart',
      '-an',
      mp4Path,
    ],
    { stdio: 'ignore' },
  )

  await page.goto('/?board')
  const svgBytes = await readFile(svgPath)
  const input = page.locator('input[type=file]:not([webkitdirectory])')
  await input.setInputFiles({ name: 'shape.svg', mimeType: '', buffer: svgBytes })
  await input.setInputFiles([webmPath, mp4Path])

  for (const name of ['shape.svg', 'clip.webm', 'clip.mp4']) {
    const card = page.locator('.file').filter({ hasText: name })
    await expect(card.locator('canvas')).toBeVisible({ timeout: 10000 })
    await expect
      .poll(() => card.locator('canvas').evaluate((el: HTMLCanvasElement) => el.width), { timeout: 10000 })
      .toBeGreaterThan(100)
  }

  // Confirm full file blobs are NOT persisted in IndexedDB, while card previews remain after reload.
  const fileRecordCount = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('disc-board', 1)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? Error('idb'))
    })
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const req = db.transaction('data').objectStore('data').getAllKeys()
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? Error('keys'))
    })
    db.close()
    return keys.filter((key) => Array.isArray(key) && key[1] === 'file').length
  })
  expect(fileRecordCount).toBe(0)

  await page.reload()
  for (const name of ['shape.svg', 'clip.webm', 'clip.mp4']) {
    const card = page.locator('.file').filter({ hasText: name })
    await expect(card.locator('canvas')).toBeVisible({ timeout: 10000 })
    await expect
      .poll(() => card.locator('canvas').evaluate((el: HTMLCanvasElement) => el.width), { timeout: 10000 })
      .toBeGreaterThan(100)
  }
})
