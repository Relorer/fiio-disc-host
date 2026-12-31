// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import CardTabs from '../../../src/components/card/CardTabs.vue'
import PairingForm from '../../../src/components/connection/PairingForm.vue'
import ConnectionDialog from '../../../src/layout/ConnectionDialog.vue'
import ImportDialog from '../../../src/layout/ImportDialog.vue'
import { chooseLocale } from '../../../src/i18n'
import { connection, probeGateway } from '../../../src/stores/connection'
import { closeDialog, openDialog, ui } from '../../../src/stores/ui'

describe('PairingForm', () => {
  it('asks for the serial number and checks its shape before emitting it', async () => {
    chooseLocale('en')
    const wrapper = mount(PairingForm, { props: { stored: false } })
    expect(wrapper.text()).toContain('Serial number')
    expect(wrapper.text()).toContain('SN under About device')
    await wrapper.get('input').setValue('12')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('save')).toBeUndefined()
    expect(wrapper.text()).toContain('6 to 32 letters and digits')
    // A card token of an earlier image is not a serial number.
    await wrapper.get('input').setValue('k'.repeat(43))
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('save')).toBeUndefined()
    await wrapper.get('input').setValue(' 0000 0000 0000 00 ')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('save')).toEqual([['00000000000000']])
  })

  it('offers to forget a stored serial number', async () => {
    const wrapper = mount(PairingForm, { props: { stored: true } })
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('forget')).toHaveLength(1)
  })
})

describe('media-server mode (health mediaServer)', () => {
  const realFetch = globalThis.fetch
  /** Answer /api/health with these fields, anything else with 404. */
  function stubHealth(body: Record<string, unknown>): void {
    globalThis.fetch = (input: RequestInfo | URL) =>
      Promise.resolve(
        (input instanceof Request ? input.url : String(input)).includes('/api/health')
          ? new Response(JSON.stringify(body), { status: 200 })
          : new Response('not found', { status: 404 }),
      )
  }
  afterEach(() => {
    globalThis.fetch = realFetch
    closeDialog()
  })

  it('keeps pairing and the one-owner note for a real player', async () => {
    chooseLocale('en')
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true, snPairing: true })
    expect(await probeGateway()).toBe(true)
    expect(connection.mediaServer).toBe(false)
    openDialog('connection')
    const dialog = mount(ConnectionDialog)
    expect(dialog.text()).toContain('Serial number')
    expect(dialog.text()).toContain('DISC accepts one control connection')
  })

  it('omits the connection dialog when health says media server', async () => {
    chooseLocale('en')
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true, mediaServer: true })
    expect(await probeGateway()).toBe(true)
    expect(connection.mediaServer).toBe(true)
    openDialog('connection')
    expect(ui.dialog).toBeNull()
    expect(mount(ConnectionDialog).find('dialog').exists()).toBe(false)
  })

  it('omits the connection dialog when health does not offer pairing', async () => {
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true })
    expect(await probeGateway()).toBe(true)
    openDialog('connection')
    expect(ui.dialog).toBeNull()
    expect(mount(ConnectionDialog).find('dialog').exists()).toBe(false)
  })

  it('shows the import connect/pairing line for a real player', async () => {
    chooseLocale('en')
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true })
    await probeGateway()
    openDialog('import')
    const dialog = mount(ImportDialog, { global: { plugins: [{ install: (app) => app.provide('router', {}) }] } })
    expect(dialog.get('[data-testid=import-flow]').text()).toContain('Pairing')
  })

  it('hides the import connect/pairing line on a media server', async () => {
    chooseLocale('en')
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true, mediaServer: true })
    await probeGateway()
    openDialog('import')
    const dialog = mount(ImportDialog, { global: { plugins: [{ install: (app) => app.provide('router', {}) }] } })
    expect(dialog.find('[data-testid=import-flow]').exists()).toBe(false)
  })

  it('hides the card management tabs on a media server', async () => {
    chooseLocale('en')
    stubHealth({ api: 1, controlActive: false, readOnly: false, media: true })
    await probeGateway()
    const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } }
    const player = mount(CardTabs, { props: { current: 'space', trash: true }, ...options })
    expect(player.text()).toContain('Files')

    const host = mount(CardTabs, { props: { current: 'space', trash: true, management: false }, ...options })
    expect(host.text()).toContain('Space')
    expect(host.text()).toContain('Files')
    expect(host.text()).not.toContain('Trash')
    expect(host.text()).not.toContain('State')
  })
})
