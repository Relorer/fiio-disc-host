/** Host settings include device-wide network and power controls. */
import type { MessageKey } from '../i18n'

export interface SettingsPart {
  id: 'appearance' | 'media' | 'sources' | 'modes' | 'power' | 'player'
  title: MessageKey
  note?: MessageKey
}

export const SETTINGS_PARTS: readonly SettingsPart[] = [
  { id: 'appearance', title: 'appearance', note: 'saved_in_this_browser' },
  { id: 'media', title: 'media_settings', note: 'media_settings_note' },
  { id: 'sources', title: 'external_sources', note: 'sources_note' },
]

/** The parts a page offers, in tab order. */
export function settingsParts(mediaServer: boolean, playerPairing = false): SettingsPart[] {
  return mediaServer
    ? [
        ...SETTINGS_PARTS.filter((part) => part.id !== 'sources'),
        { id: 'power', title: 'idle_power', note: 'idle_note' },
        { id: 'modes', title: 'server_modes', note: 'server_modes_note' },
      ]
    : [...SETTINGS_PARTS, ...(playerPairing ? [{ id: 'player', title: 'disc_connection' } as const] : [])]
}

/** The part `?part=` names, or the first when it names nothing this page offers. */
export function activeSettingsPart(parts: readonly SettingsPart[], requested: unknown): SettingsPart {
  return parts.find((part) => part.id === requested) ?? (parts[0] as SettingsPart)
}
