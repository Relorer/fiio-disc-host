<script setup lang="ts">
import { ref, watch } from 'vue'
import type { Book } from '../../domain/book'
import UiIcon from '../../ui/UiIcon.vue'

const props = defineProps<{ book: Book }>()
const failed = ref(false)

watch(
  () => [props.book.id, props.book.coverUrl, props.book.hasCover],
  () => {
    failed.value = false
  },
)
</script>

<template>
  <div class="flex size-full items-center justify-center overflow-hidden bg-soft text-secondary">
    <img
      v-if="book.hasCover && book.coverUrl && !failed"
      :src="book.coverUrl"
      :alt="book.title"
      loading="lazy"
      decoding="async"
      class="size-full object-cover"
      @error="failed = true"
    />
    <span v-else class="flex flex-col items-center justify-center gap-6 p-10 text-center">
      <UiIcon name="book" class="size-30" />
      <span class="line-clamp-2 max-w-full text-caption2 font-semibold text-muted">{{ book.title }}</span>
    </span>
  </div>
</template>
