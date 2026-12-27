/**
 * Settings' parts (owner, 2026-10-02: more settings will come): the appearance
 * of this browser, and the outside sources the page may ask, which the player
 * keeps. A pure media server (this fork's Host app) stores nothing on the card
 * and keeps no choice, so it offers Appearance only.
 */
import type { MessageKey } from '../i18n'

export interface SettingsPart {
  id: 'appearance' | 'media' | 'sources' | 'modes'
  title: MessageKey
  note: MessageKey
}

export const SETTINGS_PARTS: readonly SettingsPart[] = [
  { id: 'appearance', title: 'appearance', note: 'saved_in_this_browser' },
  { id: 'media', title: 'media_settings', note: 'media_settings_note' },
  { id: 'sources', title: 'external_sources', note: 'sources_note' },
]

/** The parts a page offers, in tab order. */
export function settingsParts(mediaServer: boolean): SettingsPart[] {
  return mediaServer
    ? [
        ...SETTINGS_PARTS.filter((part) => part.id !== 'sources'),
        { id: 'modes', title: 'server_modes', note: 'server_modes_note' },
      ]
    : [...SETTINGS_PARTS]
}

/** The part `?part=` names, or the first when it names nothing this page offers. */
export function activeSettingsPart(parts: readonly SettingsPart[], requested: unknown): SettingsPart {
  return parts.find((part) => part.id === requested) ?? (parts[0] as SettingsPart)
}
