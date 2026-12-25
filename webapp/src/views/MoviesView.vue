<script setup lang="ts">
import { hostState } from '../stores/hostState'
import VideoLibraryView from './VideoLibraryView.vue'
</script>

<template>
  <VideoLibraryView
    eyebrow="VIDEO"
    title="Movies"
    :folders="hostState.settings.movieFolders"
    :import-folder="hostState.settings.movieImportFolder"
  />
</template>
