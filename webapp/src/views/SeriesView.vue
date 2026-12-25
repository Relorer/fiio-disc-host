<script setup lang="ts">
import { hostState } from '../stores/hostState'
import VideoLibraryView from './VideoLibraryView.vue'
</script>

<template>
  <VideoLibraryView
    eyebrow="VIDEO"
    title="Series"
    :folders="hostState.settings.seriesFolders"
    :import-folder="hostState.settings.seriesImportFolder"
    group-by-folder
  />
</template>
