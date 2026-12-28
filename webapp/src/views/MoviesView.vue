<script setup lang="ts">
import { t } from '../i18n'
import { hostState } from '../stores/hostState'
import VideoLibraryView from './VideoLibraryView.vue'
</script>

<template>
  <VideoLibraryView
    :title="t('movies')"
    :folders="hostState.settings.movieFolders"
    :import-folder="hostState.settings.movieImportFolder"
  />
</template>
