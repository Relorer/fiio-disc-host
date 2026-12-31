// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { UNKNOWN_PLAYBACK } from '../../../src/domain/playback'
import NowPlayingDetails from '../../../src/components/player/NowPlayingDetails.vue'
import PlayerTools from '../../../src/components/player/PlayerTools.vue'
import { MEDIA_SERVER_ROUTES, visibleSections } from '../../../src/router'
import { activeSettingsPart, settingsParts } from '../../../src/views/settingsParts'

/** A pure media server (the Host app) shares music only: it keeps no favorites
 * or playlists, so those sections and their routes stay away from it. */
describe('sections of a media server', () => {
  it('keeps the collection pages plus wave, podcasts, video, likes and playlists', () => {
    const hostNames = visibleSections(true).map((section) => section.name)
    expect(hostNames).toEqual(
      expect.arrayContaining([
        'home',
        'wave',
        'albums',
        'artists',
        'tracks',
        'podcasts',
        'movies',
        'series',
        'favorites',
        'playlists',
        'settings',
        'card',
      ]),
    )
  })

  it('keeps no Host redirects for supported likes and playlists routes', () => {
    expect(MEDIA_SERVER_ROUTES).toEqual([])
  })
})

describe('settings of a media server', () => {
  it('offers Appearance and Media & folders in Host mode', () => {
    expect(settingsParts(false).map((part) => part.id)).toEqual(['appearance', 'media', 'sources'])
    expect(settingsParts(true).map((part) => part.id)).toEqual(['appearance', 'media', 'power', 'modes'])
    expect(activeSettingsPart(settingsParts(true), 'sources').id).toBe('appearance')
    expect(activeSettingsPart(settingsParts(true), 'media').id).toBe('media')
    expect(activeSettingsPart(settingsParts(false), 'nope').id).toBe('appearance')
    expect(activeSettingsPart(settingsParts(false, true), 'player').id).toBe('player')
    expect(activeSettingsPart(settingsParts(true, true), 'player').id).toBe('appearance')
  })
})

const toolsLabels = {
  sideLabel: 'Playing in this browser. Switch to DISC',
  visualizerLabel: 'Visualizer',
  miniPlayerLabel: 'Mini player',
  volumeLabel: 'DISC volume',
  volumeTitle: 'Volume',
  soundLabel: 'Sound settings',
  muteLabel: 'Mute',
  unmuteLabel: 'Unmute',
  queueLabel: 'Queue',
  lyricsLabel: 'Lyrics',
}

const toolsProps = {
  side: 'browser' as const,
  switching: false,
  miniPlayerAvailable: false,
  miniPlayerOpen: false,
  miniPlayerDisabled: true,
  volume: 60,
  volumeDisabled: false,
  queueExpanded: false,
  lyricsExpanded: false,
  queueDisabled: false,
  ...toolsLabels,
}

describe('the player bar of a media server', () => {
  it('keeps the switch and the sound settings of a connected player', () => {
    const bar = mount(PlayerTools, { props: toolsProps })
    expect(bar.find('[data-testid=side-switch]').exists()).toBe(true)
    expect(bar.find('[data-testid=sound-open]').exists()).toBe(true)
  })

  it('hides both when the page is served by a media server', () => {
    const bar = mount(PlayerTools, { props: { ...toolsProps, sideSwitch: false, soundSettings: false } })
    expect(bar.find('[data-testid=side-switch]').exists()).toBe(false)
    expect(bar.find('[data-testid=sound-open]').exists()).toBe(false)
    // What this browser does keep: the visualizer, the volume and the lyrics.
    expect(bar.find('[data-testid=visualizer-open]').exists()).toBe(true)
  })
})

const detailLabels = {
  title: 'Your music awaits',
  shuffle: 'Shuffle',
  previous: 'Previous',
  play: 'Play',
  pause: 'Pause',
  next: 'Next',
  repeat: 'Repeat',
  favorite: 'Favorite',
  seek: 'Seek',
  volume: 'Volume',
  volumeTitle: 'Volume',
  mute: 'Mute',
  unmute: 'Unmute',
  output: 'Plays in this browser',
  switchSide: 'Playing in this browser. Switch to DISC',
  visualizer: 'Visualizer',
  sound: 'Sound settings',
  format: 'Format',
  resampled: 'Resampled to {rate}',
  playingFrom: 'Playing from',
  coverFullSize: 'Cover',
  queue: 'Queue',
}

const detailProps = {
  playback: UNKNOWN_PLAYBACK,
  cover: null,
  status: 'Paused',
  positionMs: null,
  identity: null,
  seekFeedback: null,
  controlsDisabled: true,
  modesDisabled: false,
  seekDisabled: true,
  favoriteDisabled: true,
  shuffle: false,
  repeat: false,
  volume: 60,
  volumeDisabled: false,
  labels: detailLabels,
}

describe('the Now panel of a media server', () => {
  it('offers the switch to the player when one is connected', () => {
    const panel = mount(NowPlayingDetails, { props: detailProps })
    expect(panel.find('[data-testid=side-switch-panel]').exists()).toBe(true)
    expect(panel.find('[data-testid=sound-open-panel]').exists()).toBe(true)
  })

  it('only says where the music plays when there is no player to switch to', () => {
    const panel = mount(NowPlayingDetails, { props: { ...detailProps, sideSwitch: false, soundSettings: false } })
    expect(panel.find('[data-testid=side-switch-panel]').exists()).toBe(false)
    expect(panel.find('[data-testid=sound-open-panel]').exists()).toBe(false)
    expect(panel.text()).toContain('Plays in this browser')
  })
})
