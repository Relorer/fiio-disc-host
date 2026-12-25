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
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true })
    await probeGateway()
    expect(commands.value.some((command) => command.id === 'import')).toBe(true)
  })

  it('does not offer Add music on a pure media server', async () => {
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true, mediaServer: true })
    await probeGateway()
    expect(commands.value.some((command) => command.id === 'import')).toBe(false)
    // Everything else stays: the browser is still a player.
    expect(commands.value.some((command) => command.id === 'side')).toBe(true)
    expect(commands.value.some((command) => command.id === 'connection')).toBe(true)
  })
})
