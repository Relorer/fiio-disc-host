// @vitest-environment happy-dom
/** The search palette's command list, as the connection state shapes it. */
import { describe, expect, it } from 'vitest'

import { commands } from '../../src/layout/paletteCommands'
import { probeGateway } from '../../src/stores/connection'

function stubHealth(body: Record<string, unknown>): void {
  globalThis.fetch = (input: RequestInfo | URL) =>
    Promise.resolve(
      (input instanceof Request ? input.url : String(input)).includes('/api/health')
        ? new Response(JSON.stringify(body), { status: 200 })
        : new Response('not found', { status: 404 }),
    )
}

describe('palette commands', () => {
  it('offers Add music for a real player', async () => {
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true, snPairing: true })
    await probeGateway()
    const ids = commands.value.map((command) => command.id)
    expect(ids).toContain('import')
    expect(ids).toContain('side')
    expect(ids).toContain('sound')
    expect(ids).not.toContain('connection')
    expect(ids).toContain('go:favorites')
    expect(ids).toContain('go:playlists')
  })

  it('does not offer Add music on a pure media server', async () => {
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true, mediaServer: true })
    await probeGateway()
    const ids = commands.value.map((command) => command.id)
    expect(ids).not.toContain('import')
    // The player's sound chain and the side that plays need a player to answer.
    expect(ids).not.toContain('sound')
    expect(ids).not.toContain('side')
    // Host syncs favorites and playlists (song.db / state.json), so both stay offered.
    expect(ids).toContain('go:favorites')
    expect(ids).toContain('go:playlists')
    // No pairing/connection dialog is needed on the Host media server.
    expect(ids).not.toContain('connection')
    expect(ids).toContain('go:albums')
  })
})
