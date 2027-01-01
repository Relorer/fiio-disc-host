<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { t } from '../i18n'
import { mediaSections, musicSections, navigationSection, sectionOf } from '../router'
import { activeSoundCloudCount } from '../stores/soundcloud'
import { youtubeConfigured, activeYouTubeCount } from '../stores/youtube'
import PageTabs from '../components/common/PageTabs.vue'

const route = useRoute()
const group = computed(() => navigationSection(route.name))
const tabs = computed(() => {
  if (group.value === 'transfers') {
    return [
      { to: '/torrents', text: t('torrents'), current: route.name === 'torrents' },
      { to: '/podcast-downloads', text: t('podcasts'), current: route.name === 'podcastDownloads' },
      { to: '/uploads', text: t('to_player'), current: route.name === 'uploads' },
    ]
  }
  return (group.value === 'media' ? mediaSections : musicSections)
    .filter(({ name }) => name !== 'youtube' || youtubeConfigured.value)
    .map(({ name, path, title }) => {
      const active =
        name === 'youtube' ? activeYouTubeCount.value : name === 'soundcloud' ? activeSoundCloudCount.value : 0
      return {
        to: path,
        text: active ? t(title) + ' · ' + String(active) : t(title),
        current: sectionOf(route.name) === name,
      }
    })
})
const label = computed(() =>
  t(group.value === 'transfers' ? 'transfers' : group.value === 'media' ? 'media_section' : 'space_music'),
)
</script>

<template>
  <PageTabs :label="label" :tabs="tabs" />
</template>
