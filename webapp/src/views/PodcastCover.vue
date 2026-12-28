<script setup lang="ts">
import { ref } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import PlaylistCover from '../layout/PlaylistCover.vue'
defineProps<{ title: string; url?: string; cover?: Blob | null }>()
const broken = ref('')
</script>
<template>
  <div class="relative aspect-square shrink-0 overflow-hidden rounded-(--ui-tile) bg-soft">
    <img
      v-if="url && url !== broken && /^https?:/i.test(url)"
      :src="url"
      loading="lazy"
      referrerpolicy="no-referrer"
      alt=""
      class="size-full object-cover"
      @error="broken = url"
    />
    <Artwork v-else-if="cover" :title="title" :cover="cover" />
    <PlaylistCover v-else :name="title" />
  </div>
</template>
