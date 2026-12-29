<script setup lang="ts">
/**
 * Settings (owner, 2026-10-01): a page of its own under Your player, reached
 * from the sidebar, the top bar's gear and the palette. Its parts are tabs,
 * as the Card section's views (owner, 2026-10-02: more settings will come):
 * the appearance of this browser, and the outside sources the page may ask,
 * kept on the player. `?part=` names the tab, so links lead to it. Pairing
 * stays in the connection dialog, the first step of using the page.
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import PageTabs from '../components/common/PageTabs.vue'
import UiPageHeading from '../ui/UiPageHeading.vue'
import { t } from '../i18n'
import { connection } from '../stores/connection'
import AppearanceSettings from './AppearanceSettings.vue'
import ExternalSourcesSettings from './ExternalSourcesSettings.vue'
import PowerSettings from './PowerSettings.vue'
import ModeSettings from './ModeSettings.vue'
import HostMediaSettings from './HostMediaSettings.vue'
import { activeSettingsPart, settingsParts } from './settingsParts'

const route = useRoute()
const parts = computed(() => settingsParts(connection.mediaServer))
const part = computed(() => activeSettingsPart(parts.value, route.query.part))
const tabs = computed(() =>
  parts.value.map((item, index) => ({
    to: { path: '/settings', query: index === 0 ? {} : { part: item.id } },
    text: t(item.title),
    current: item.id === part.value.id,
  })),
)
</script>

<template>
  <UiPageHeading :title="t('settings')">
    <template #tabs><PageTabs :label="t('settings_parts')" :tabs="tabs" /></template>
  </UiPageHeading>
  <section :aria-label="t(part.title)">
    <a v-if="connection.mediaServer" href="?board" class="mb-16 inline-block font-semibold text-accent"
      >{{ t('board') }} ↗</a
    >
    <p class="mt-0 mb-20 max-w-720 text-footnote leading-[1.55] text-muted">{{ t(part.note) }}</p>
    <AppearanceSettings v-if="part.id === 'appearance'" />
    <HostMediaSettings v-else-if="part.id === 'media'" />
    <PowerSettings v-else-if="part.id === 'power'" />
    <ModeSettings v-else-if="part.id === 'modes'" />
    <ExternalSourcesSettings v-else />
  </section>
</template>
