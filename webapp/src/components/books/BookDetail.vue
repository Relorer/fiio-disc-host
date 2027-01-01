<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Book, BookEdit } from '../../domain/book'
import { authorNames, formatBytes, formatLabels, seriesLabel } from '../../domain/book'
import { t } from '../../i18n'
import UiPillButton from '../../ui/UiPillButton.vue'
import BookCover from './BookCover.vue'

const props = defineProps<{
  book: Book
  allBooks: readonly Book[]
  saving: boolean
  saved: boolean
  error: string
}>()

const emit = defineEmits<{
  save: [edit: BookEdit]
  attach: [fileId: string]
  detach: [fileId: string]
}>()

const title = ref('')
const authorsText = ref('')
const series = ref('')
const seriesIndex = ref('')
const language = ref('')
const description = ref('')
const localError = ref('')
const attachFileId = ref('')

function resetForm(): void {
  title.value = props.book.title
  authorsText.value = props.book.authors.join(', ')
  series.value = props.book.series ?? ''
  seriesIndex.value = props.book.seriesIndex === null ? '' : String(props.book.seriesIndex)
  language.value = props.book.language ?? ''
  description.value = props.book.description ?? ''
  localError.value = ''
}

watch(
  () => props.book,
  () => {
    resetForm()
    attachFileId.value = ''
  },
  { immediate: true },
)

const otherFiles = computed(() =>
  props.allBooks
    .filter((book) => book.id !== props.book.id)
    .flatMap((book) =>
      book.files.map((file) => ({
        id: file.id,
        label: `${book.title} — ${file.name} (${file.format.toUpperCase()})`,
      })),
    ),
)

function submit(): void {
  const cleanTitle = title.value.trim()
  if (!cleanTitle) {
    localError.value = t('book_title_required')
    return
  }
  const rawIndex = seriesIndex.value.trim()
  let parsedIndex: number | null = null
  if (rawIndex !== '') {
    const value = Number(rawIndex)
    if (!Number.isFinite(value) || value < 0) {
      localError.value = t('book_index_invalid')
      return
    }
    parsedIndex = value
  }
  localError.value = ''
  emit('save', {
    title: cleanTitle,
    authors: authorsText.value
      .split(',')
      .map((author) => author.trim())
      .filter(Boolean),
    series: series.value.trim() || null,
    seriesIndex: parsedIndex,
    language: language.value.trim() || null,
    description: description.value.trim() || null,
  })
}

function attachSelected(): void {
  if (attachFileId.value) emit('attach', attachFileId.value)
}
</script>

<template>
  <div class="grid gap-24" data-testid="book-detail">
    <header class="flex items-start gap-24 phone:flex-col phone:items-center phone:text-center">
      <div class="aspect-[2/3] w-160 shrink-0 overflow-hidden rounded-12 bg-soft shadow-md phone:w-132">
        <BookCover :book="book" />
      </div>
      <div class="min-w-0 flex-1">
        <h2 class="m-0 text-title1 font-bold tracking-title [overflow-wrap:anywhere]">{{ book.title }}</h2>
        <p class="mt-6 mb-0 text-body text-secondary">
          {{ authorNames(book) || t('books_unknown_author') }}
        </p>
        <p v-if="book.series" class="mt-4 mb-0 text-footnote text-muted">{{ seriesLabel(book) }}</p>
        <p v-if="book.language" class="mt-4 mb-0 text-caption text-muted">{{ book.language }}</p>
        <div class="mt-10 flex flex-wrap gap-6 phone:justify-center">
          <span
            v-for="format in formatLabels(book)"
            :key="format"
            class="rounded-4 bg-soft px-8 py-2 text-caption2 font-semibold tracking-wide text-secondary"
            >{{ format }}</span
          >
        </div>
        <p v-if="book.description" class="mt-12 mb-0 text-footnote leading-[1.5] whitespace-pre-wrap text-secondary">
          {{ book.description }}
        </p>
      </div>
    </header>

    <div class="grid gap-20 wide:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <form class="ui-panel grid content-start gap-12" @submit.prevent="submit">
        <h3 class="m-0 text-callout font-semibold">{{ t('books_edit_title') }}</h3>
        <p v-if="error" role="alert" class="text-danger m-0 rounded-8 bg-soft px-10 py-8 text-footnote">
          {{ t('books_write_error', { error }) }}
        </p>
        <label class="grid gap-5 text-footnote text-muted">
          {{ t('book_title') }}
          <input v-model="title" type="text" class="ui-field" autocomplete="off" required />
        </label>
        <label class="grid gap-5 text-footnote text-muted">
          {{ t('book_authors') }}
          <input v-model="authorsText" type="text" class="ui-field" autocomplete="off" />
          <small class="text-caption2 text-muted">{{ t('book_authors_hint') }}</small>
        </label>
        <div class="grid grid-cols-2 gap-10 phone:grid-cols-1">
          <label class="grid gap-5 text-footnote text-muted">
            {{ t('book_series') }}
            <input v-model="series" type="text" class="ui-field" autocomplete="off" />
          </label>
          <label class="grid gap-5 text-footnote text-muted">
            {{ t('book_series_index') }}
            <input v-model="seriesIndex" type="text" inputmode="decimal" class="ui-field" autocomplete="off" />
          </label>
        </div>
        <label class="grid gap-5 text-footnote text-muted">
          {{ t('book_language') }}
          <input v-model="language" type="text" class="ui-field" autocomplete="off" />
        </label>
        <label class="grid gap-5 text-footnote text-muted">
          {{ t('book_description') }}
          <textarea v-model="description" rows="4" class="ui-field resize-y"></textarea>
        </label>
        <p v-if="localError" role="alert" class="text-danger m-0 text-footnote">{{ localError }}</p>
        <div class="flex flex-wrap items-center gap-10">
          <UiPillButton type="submit" :disabled="saving">
            {{ saving ? t('books_saving') : t('books_save') }}
          </UiPillButton>
          <span v-if="saved" role="status" class="text-footnote text-muted">{{ t('books_saved') }}</span>
        </div>
      </form>

      <div class="grid content-start gap-18">
        <section class="ui-panel grid gap-10" :aria-label="t('books_files')">
          <h3 class="m-0 text-callout font-semibold">{{ t('books_files') }}</h3>
          <article
            v-for="file in book.files"
            :key="file.id"
            class="grid gap-6 rounded-10 border border-line bg-surface p-12"
            data-testid="book-file"
          >
            <div class="flex min-w-0 items-start justify-between gap-8">
              <div class="min-w-0">
                <strong class="block truncate text-body text-ink">{{ file.name }}</strong>
                <span class="mt-2 block text-caption text-muted">{{ file.mediaType }}</span>
                <span class="mt-2 block text-caption text-secondary tabular-nums">
                  {{ t('books_exact_size', { bytes: file.size }) }} · {{ formatBytes(file.size) }}
                </span>
              </div>
              <a
                :href="file.downloadUrl"
                :download="file.name"
                class="ui-action shrink-0"
                :aria-label="t('books_download_file', { name: file.name })"
                >{{ t('books_download') }}</a
              >
            </div>
            <div class="flex flex-wrap items-center gap-8">
              <span class="rounded-4 bg-soft px-6 py-1 text-caption2 font-semibold text-secondary">{{
                file.format.toUpperCase()
              }}</span>
              <button
                v-if="book.files.length > 1"
                type="button"
                class="ui-action text-danger"
                :disabled="saving"
                :aria-label="t('books_detach_file', { name: file.name })"
                @click="emit('detach', file.id)"
              >
                {{ t('books_detach') }}
              </button>
            </div>
          </article>
        </section>

        <section class="ui-panel grid gap-10" :aria-label="t('books_variants')">
          <h3 class="m-0 text-callout font-semibold">{{ t('books_variants') }}</h3>
          <p class="m-0 text-caption text-muted">{{ t('books_variants_hint') }}</p>
          <label class="grid gap-5 text-footnote text-muted">
            {{ t('books_attach_choose') }}
            <select v-model="attachFileId" class="ui-field" :disabled="!otherFiles.length || saving">
              <option value="">{{ otherFiles.length ? t('books_attach_choose') : t('books_attach_none') }}</option>
              <option v-for="item in otherFiles" :key="item.id" :value="item.id">{{ item.label }}</option>
            </select>
          </label>
          <div>
            <UiPillButton variant="secondary" type="button" :disabled="!attachFileId || saving" @click="attachSelected">
              {{ t('books_attach') }}
            </UiPillButton>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
