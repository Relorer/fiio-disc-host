<script setup lang="ts">
/** Media → Books: shared Host catalog over the configured book folders,
 * with search, book details/editing, format downloads, variant grouping and a
 * copyable OPDS catalog address for e-readers. */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import BookCard from '../components/books/BookCard.vue'
import BookDetail from '../components/books/BookDetail.vue'
import EmptyState from '../components/common/EmptyState.vue'
import CollectionHeading from './CollectionHeading.vue'
import { filterBooks, opdsCatalogUrl, type BookEdit } from '../domain/book'
import { t } from '../i18n'
import {
  attachVariant,
  booksState,
  clearWriteError,
  detachVariant,
  loadBooks,
  refreshBooks,
  saveBook,
} from '../stores/books'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import UiTextField from '../ui/UiTextField.vue'

const route = useRoute()
const query = ref('')
const copied = ref(false)
const copyFailed = ref(false)
const saved = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | undefined
let savedTimer: ReturnType<typeof setTimeout> | undefined

const selectedId = computed(() => (typeof route.params.id === 'string' ? route.params.id : null))
const selected = computed(() =>
  selectedId.value ? (booksState.books.find((book) => book.id === selectedId.value) ?? null) : null,
)
const filtered = computed(() => filterBooks(booksState.books, query.value))
const opdsUrl = computed(() =>
  opdsCatalogUrl(typeof window === 'undefined' ? 'http://localhost' : window.location.origin),
)
const meta = computed(() => {
  if (selected.value) return t('books_count', { count: 1 })
  if (!booksState.loaded) return null
  return t('books_count', { count: filtered.value.length })
})

async function copyOpds(): Promise<void> {
  copyFailed.value = false
  try {
    await navigator.clipboard.writeText(opdsUrl.value)
    copied.value = true
  } catch {
    // Plain HTTP on a LAN is not a secure context: select the address as a fallback.
    try {
      const field = document.createElement('textarea')
      field.value = opdsUrl.value
      field.setAttribute('readonly', '')
      field.className = 'fixed -top-1000 left-0'
      document.body.appendChild(field)
      field.select()
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const ok = document.execCommand('copy')
      field.remove()
      if (!ok) throw new Error('copy failed')
      copied.value = true
    } catch {
      copied.value = false
      copyFailed.value = true
    }
  }
  clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copied.value = false
    copyFailed.value = false
  }, 2500)
}

async function onSave(edit: BookEdit): Promise<void> {
  if (!selected.value) return
  const ok = await saveBook(selected.value.id, edit)
  if (!ok) return
  saved.value = true
  clearTimeout(savedTimer)
  savedTimer = setTimeout(() => (saved.value = false), 2500)
}

async function onAttach(fileId: string): Promise<void> {
  if (!selected.value) return
  await attachVariant(selected.value.id, fileId)
}

async function onDetach(fileId: string): Promise<void> {
  if (!selected.value) return
  await detachVariant(selected.value.id, fileId)
}

onMounted(() => {
  if (!booksState.loaded && !booksState.loading) void loadBooks()
})
watch(
  () => route.params.id,
  () => {
    clearWriteError()
    saved.value = false
  },
)
onBeforeUnmount(() => {
  clearTimeout(copiedTimer)
  clearTimeout(savedTimer)
})
</script>

<template>
  <CollectionHeading :title="t('books')" :meta="meta">
    <div class="ui-toolbar">
      <div class="w-full max-w-380 phone:max-w-none">
        <UiTextField v-model="query" :label="t('books_search')" variant="search" />
      </div>
      <UiPillButton variant="secondary" icon="refresh" :disabled="booksState.loading" @click="refreshBooks()">
        {{ t('books_refresh') }}
      </UiPillButton>
    </div>
  </CollectionHeading>

  <section
    class="mb-18 grid gap-7 rounded-14 border border-line bg-surface p-14 phone:p-12"
    :aria-label="t('books_opds_title')"
    data-testid="opds-card"
  >
    <div class="flex flex-wrap items-center justify-between gap-8">
      <span class="text-footnote font-semibold text-secondary">{{ t('books_opds_title') }}</span>
      <button type="button" class="ui-action" data-testid="opds-copy" @click="copyOpds">
        <UiIcon name="copy" class="size-14" />
        <span>{{ copied ? t('books_copied') : t('books_copy_url') }}</span>
      </button>
    </div>
    <code
      class="block overflow-x-auto rounded-8 bg-soft px-10 py-7 text-caption text-ink select-all"
      data-testid="opds-url"
      >{{ opdsUrl }}</code
    >
    <p class="m-0 text-caption2 text-muted">
      {{ copyFailed ? t('books_copy_failed') : t('books_opds_hint') }}
    </p>
  </section>

  <p v-if="booksState.loading && !booksState.loaded" role="status" class="text-body text-muted">
    {{ t('books_loading') }}
  </p>
  <EmptyState
    v-else-if="booksState.error && !booksState.loaded"
    icon="book"
    :title="t('books_load_error')"
    :text="booksState.error"
  >
    <UiPillButton @click="loadBooks()">{{ t('books_retry') }}</UiPillButton>
  </EmptyState>

  <template v-else>
    <p
      v-if="booksState.error"
      role="alert"
      class="text-danger mb-14 rounded-8 bg-soft px-12 py-9 text-footnote"
      data-testid="books-error"
    >
      {{ t('books_load_error') }} {{ booksState.error }}
    </p>
    <p
      v-if="booksState.truncated"
      role="status"
      class="mb-14 rounded-8 bg-soft px-12 py-9 text-footnote text-secondary"
      data-testid="books-truncated"
    >
      {{ t('books_truncated') }}
    </p>

    <template v-if="selectedId">
      <RouterLink
        to="/books"
        class="mb-14 inline-flex items-center gap-6 rounded-full border border-line bg-raised px-12 py-5 text-footnote text-secondary hover:bg-hover hover:text-ink"
      >
        <UiIcon name="back" class="size-14" />
        <span>{{ t('books_back') }}</span>
      </RouterLink>
      <BookDetail
        v-if="selected"
        :book="selected"
        :all-books="booksState.books"
        :saving="booksState.saving"
        :saved="saved"
        :error="booksState.writeError"
        @save="onSave"
        @attach="onAttach"
        @detach="onDetach"
      />
      <EmptyState
        v-else-if="!booksState.loading"
        icon="book"
        :title="t('books_not_found')"
        :text="t('books_not_found_hint')"
      />
    </template>

    <EmptyState
      v-else-if="booksState.loaded && !booksState.books.length"
      icon="book"
      :title="t('books_empty')"
      :text="t('books_empty_hint', { folders: booksState.folders.join(', ') || '/Books' })"
    >
      <UiPillButton icon="refresh" @click="refreshBooks()">{{ t('books_refresh') }}</UiPillButton>
    </EmptyState>
    <EmptyState
      v-else-if="booksState.loaded && !filtered.length"
      icon="search"
      :title="t('books_no_matches')"
      :text="t('books_no_matches_hint')"
    />
    <div v-else class="library-tiles" data-testid="books-grid">
      <BookCard v-for="book in filtered" :key="book.id" :book="book" />
    </div>
  </template>
</template>
