<script setup lang="ts">
import PodcastDownloads from './PodcastDownloads.vue'
import { t } from '../i18n'
import CollectionHeading from './CollectionHeading.vue'
import TorrentsView from './TorrentsView.vue'
import UploadsView from './UploadsView.vue'

defineProps<{ tab: 'uploads' | 'torrents' | 'podcasts' }>()
</script>

<template>
  <CollectionHeading :title="t('transfers')" />
  <div class="sidebar-stable-width grid min-w-0 gap-32">
    <UploadsView v-if="tab === 'uploads'" />
    <PodcastDownloads v-else-if="tab === 'podcasts'" />
    <TorrentsView v-else />
  </div>
</template>
