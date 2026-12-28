<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { t } from '../i18n'
import { mediaSections, musicSections, navigationSection, sectionOf } from '../router'
import { youtubeConfigured, activeYouTubeCount } from '../stores/youtube'
import PageTabs from '../components/common/PageTabs.vue'

const route = useRoute()
const group = computed(() => navigationSection(route.name))
const tabs = computed(() => {
  if (group.value === 'transfers') {
    return [
      { to: '/transfers', text: t('bt_queue'), current: route.name === 'transfers' },
      { to: '/torrents', text: t('torrents'), current: route.name === 'torrents' },
      { to: '/podcast-downloads', text: t('podcasts'), current: route.name === 'podcastDownloads' },
      { to: '/uploads', text: t('to_player'), current: route.name === 'uploads' },
    ]
  }
  return (group.value === 'media' ? mediaSections : musicSections)
    .filter(({ name }) => name !== 'youtube' || youtubeConfigured.value)
    .map(({ name, path, title }) => ({
      to: path,
      text:
        name === 'youtube' && activeYouTubeCount.value ? t(title) + ' · ' + String(activeYouTubeCount.value) : t(title),
      current: sectionOf(route.name) === name,
    }))
})
const label = computed(() =>
  t(group.value === 'transfers' ? 'transfers' : group.value === 'media' ? 'media_section' : 'space_music'),
)
</script>

<template>
  <PageTabs :label="label" :tabs="tabs" />
</template>
