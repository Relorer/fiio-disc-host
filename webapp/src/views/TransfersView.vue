<script setup lang="ts">
import PodcastDownloads from './PodcastDownloads.vue'
import { t } from '../i18n'
import { uploadJobs } from '../stores/uploads'
import CollectionHeading from './CollectionHeading.vue'
import TorrentsView from './TorrentsView.vue'
import UploadsView from './UploadsView.vue'

defineProps<{ tab: 'transfers' | 'uploads' | 'torrents' | 'podcasts' }>()
</script>

<template>
  <CollectionHeading :title="t('transfers')" />
  <div class="grid min-w-0 gap-32">
    <UploadsView
      v-if="tab === 'uploads' || (tab === 'transfers' && uploadJobs.jobs.length)"
      :overview="tab === 'transfers'"
    />
    <PodcastDownloads v-if="tab === 'podcasts' || tab === 'transfers'" :overview="tab === 'transfers'" />
    <TorrentsView v-if="tab === 'transfers' || tab === 'torrents'" :overview="tab === 'transfers'" />
  </div>
</template>
