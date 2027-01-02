<script setup lang="ts">
/**
 * A quiet status line for the current track when the automatic cover lookup
 * failed, localised with the reason's hint. The action itself stays in the
 * track menu (Find cover & lyrics); hints about mirrors also link to settings.
 * Only shown while the Host media server plays this track in the browser.
 */
import { computed } from 'vue'
import { t } from '../i18n'
import { connection } from '../stores/connection'
import { inBrowser } from '../stores/output'
import {
  trackCoverFailure,
  trackCoverFailureHintKey,
  trackCoverFailureOffersSettings,
} from '../stores/trackCoverStatus'

const props = defineProps<{ path: string | null }>()

const failure = computed(() => {
  const current = trackCoverFailure.value
  if (!current || !props.path || current.path !== props.path) return null
  if (!connection.mediaServer || !inBrowser.value) return null
  return current
})
const hint = computed(() => (failure.value ? t(trackCoverFailureHintKey(failure.value.reason)) : ''))
const offersSettings = computed(() => (failure.value ? trackCoverFailureOffersSettings(failure.value.reason) : false))
</script>

<template>
  <p
    v-if="failure"
    role="status"
    aria-live="polite"
    data-testid="cover-status"
    class="m-0 mt-3 pl-68 text-caption leading-[1.4] text-muted phone:pl-54"
  >
    <span>{{ hint }}</span>
    <RouterLink
      v-if="offersSettings"
      :to="{ path: '/settings', query: { part: 'media' } }"
      class="ml-6 whitespace-nowrap text-secondary underline underline-offset-2 hover:text-ink"
      >{{ t('cover_status_open_settings') }}</RouterLink
    >
  </p>
</template>
