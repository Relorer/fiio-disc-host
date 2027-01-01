<script setup lang="ts">
import type { Book } from '../../domain/book'
import { authorNames, formatBytes, formatLabels, seriesLabel, totalSize } from '../../domain/book'
import { t } from '../../i18n'
import BookCover from './BookCover.vue'

defineProps<{ book: Book }>()
</script>

<template>
  <RouterLink :to="`/books/${book.id}`" class="group flex min-w-0 flex-col text-left" data-testid="book-card">
    <div class="aspect-[2/3] w-full overflow-hidden rounded-12 bg-soft shadow-sm">
      <BookCover :book="book" />
    </div>
    <strong class="mt-8 line-clamp-2 text-body font-semibold text-ink group-hover:underline">{{ book.title }}</strong>
    <span class="mt-2 truncate text-footnote text-muted">{{ authorNames(book) || t('books_unknown_author') }}</span>
    <span v-if="book.series" class="mt-1 truncate text-caption text-muted">{{ seriesLabel(book) }}</span>
    <span class="mt-5 flex flex-wrap items-center gap-6 text-caption2 text-muted">
      <span
        v-for="format in formatLabels(book)"
        :key="format"
        class="rounded-4 bg-soft px-6 py-1 font-semibold tracking-wide text-secondary"
        >{{ format }}</span
      >
      <span class="tabular-nums">{{ formatBytes(totalSize(book)) }}</span>
    </span>
  </RouterLink>
</template>
