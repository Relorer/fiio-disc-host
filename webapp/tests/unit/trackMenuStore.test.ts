// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import type { Track } from '../../src/domain/track'
import type { SelectionTarget } from '../../src/gateway/selection'
import { closeTrackMenu, openTrackMenu, ui } from '../../src/stores/ui'

const originalWidth = window.innerWidth
const originalHeight = window.innerHeight

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
}

function track(): Track {
  return {
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    queuePosition: null,
    path: '/Music/Album/Song.wav',
    durationMs: 120_000,
  }
}

function anchorAt(at: { top: number; bottom: number; left: number; right: number }): HTMLElement {
  const element = document.createElement('button')
  element.getBoundingClientRect = () => ({
    ...at,
    width: at.right - at.left,
    height: at.bottom - at.top,
    x: at.left,
    y: at.top,
    toJSON: () => ({}),
  })
  return element
}

afterEach(() => {
  closeTrackMenu()
  setViewport(originalWidth, originalHeight)
})

describe('openTrackMenu store contract', () => {
  it('stores the track, play target, playlist and anchor rectangle with the initial estimate', () => {
    setViewport(1024, 768)
    const menuTrack = track()
    const play: SelectionTarget = { kind: 'library', track: { title: 'Song', artist: 'Artist' } }
    const anchor = anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 })
    openTrackMenu(menuTrack, play, anchor, 'Road trip')
    expect(ui.trackMenu).toEqual({
      track: menuTrack,
      play,
      playlist: 'Road trip',
      x: 680,
      y: 526,
      anchor: { top: 500, bottom: 520, left: 960, right: 1000 },
    })
    expect(ui.trackMenu?.anchor).not.toBe(anchor)
  })

  it('keeps y at rect.bottom + 6 regardless of viewport height and defaults playlist to null', () => {
    setViewport(1024, 200)
    const menuTrack = track()
    openTrackMenu(menuTrack, null, anchorAt({ top: 500, bottom: 520, left: 960, right: 1000 }))
    expect(ui.trackMenu?.y).toBe(526)
    expect(ui.trackMenu?.y).toBeGreaterThan(window.innerHeight)
    expect(ui.trackMenu?.play).toBeNull()
    expect(ui.trackMenu?.playlist).toBeNull()
    expect(ui.trackMenu?.x).toBe(680)
  })

  it('keeps the x estimate clamped inside a narrow viewport', () => {
    setViewport(320, 800)
    openTrackMenu(track(), null, anchorAt({ top: 100, bottom: 120, left: 300, right: 340 }))
    expect(ui.trackMenu?.x).toBe(12)
    expect(ui.trackMenu?.y).toBe(126)
    expect(ui.trackMenu?.anchor).toEqual({ top: 100, bottom: 120, left: 300, right: 340 })
  })
})
