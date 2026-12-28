<script setup lang="ts">
import { t } from '../i18n'
import { hostState } from '../stores/hostState'
import VideoLibraryView from './VideoLibraryView.vue'
</script>

<template>
  <VideoLibraryView
    :title="t('series')"
    :folders="hostState.settings.seriesFolders"
    :import-folder="hostState.settings.seriesImportFolder"
    group-by-folder
  />
</template>
