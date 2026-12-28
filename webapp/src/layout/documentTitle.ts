/**
 * The browser tab shows the current track and artist on either playback side,
 * or the localized app title when no track is known.
 */
import { watchEffect } from 'vue'
import { documentTitleLine } from '../domain/mediaSession'
import { t } from '../i18n'
import { nowPlaying } from '../stores/output'

export function documentTitle(): string {
  return documentTitleLine(nowPlaying.value.track) ?? t('document_title')
}

if (typeof document !== 'undefined') {
  watchEffect(() => {
    document.title = documentTitle()
  })
}
