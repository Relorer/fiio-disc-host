<script setup lang="ts">
/** Folder-only browser for the Host picker, sharing useHostFolder's cache. */
import { computed, ref, watch } from 'vue'
import {
  filterHostEntries,
  hostBreadcrumbs,
  normalizeHostPath,
  parentHostPath,
  sortHostEntries,
} from '../domain/hostFiles'
import { locale, t } from '../i18n'
import { useHostFolder } from '../stores/hostFolders'
import UiIcon from '../ui/UiIcon.vue'
import UiTextButton from '../ui/UiTextButton.vue'
import UiTextField from '../ui/UiTextField.vue'

const props = defineProps<{ path: string }>()
const emit = defineEmits<{ navigate: [path: string] }>()

const path = computed(() => normalizeHostPath(props.path))
const { entries, loading, failed, legacy, refresh } = useHostFolder(path)
const query = ref('')
const PAGE_SIZE = 100
const visibleCount = ref(PAGE_SIZE)
watch(path, () => {
  query.value = ''
})
watch([path, query], () => {
  visibleCount.value = PAGE_SIZE
})
const crumbs = computed(() => hostBreadcrumbs(path.value))
const folders = computed(() =>
  sortHostEntries(
    filterHostEntries(
      entries.value.filter((entry) => Boolean(entry.is_dir)),
      query.value,
    ),
    'name',
    'asc',
    locale.value,
  ),
)
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <div class="flex min-w-0 items-center gap-4 border-b border-line bg-surface px-12 py-6">
      <button
        type="button"
        class="grid size-28 shrink-0 place-items-center rounded-full text-secondary hover:bg-hover hover:text-ink disabled:opacity-40"
        :disabled="path === '/'"
        :aria-label="t('host_up')"
        :title="t('host_up')"
        @click="emit('navigate', parentHostPath(path))"
      >
        <UiIcon name="arrow" class="size-13 -rotate-90" />
      </button>
      <nav :aria-label="t('files_breadcrumbs')" class="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-caption">
        <template v-for="(crumb, index) in crumbs" :key="crumb.path">
          <span v-if="index" aria-hidden="true" class="text-muted">/</span>
          <button
            v-if="crumb.path !== path"
            type="button"
            class="max-w-120 truncate rounded-6 px-5 py-2 text-secondary hover:bg-hover hover:text-ink"
            @click="emit('navigate', crumb.path)"
          >
            {{ crumb.name ?? t('host_root') }}
          </button>
          <strong v-else class="max-w-160 truncate px-5 py-2 font-semibold text-ink" aria-current="page">
            {{ crumb.name ?? t('host_root') }}
          </strong>
        </template>
      </nav>
      <button
        type="button"
        class="grid size-28 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
        :aria-label="t('refresh')"
        :title="t('refresh')"
        @click="refresh()"
      >
        <UiIcon name="refresh" class="size-13" />
      </button>
    </div>
    <div class="border-b border-line bg-surface px-12 py-6">
      <UiTextField v-model="query" :label="t('host_filter_placeholder')" variant="search" class="w-full" />
    </div>
    <div class="min-h-180 flex-1 overflow-y-auto p-10">
      <p v-if="failed && !entries.length" role="alert" class="m-0 p-8 text-center text-footnote text-notice">
        {{ t('host_failed') }}
        <UiTextButton @click="refresh()">{{ t('host_retry') }}</UiTextButton>
      </p>
      <p v-else-if="loading && !entries.length" role="status" class="m-0 p-8 text-center text-footnote text-muted">
        {{ t('host_loading') }}
      </p>
      <p v-else-if="!folders.length" class="m-0 p-8 text-center text-footnote text-muted">
        {{ query.trim() ? t('host_no_matches') : t('host_no_subfolders') }}
      </p>
      <div v-else class="grid gap-4">
        <button
          v-for="dir in folders.slice(0, visibleCount)"
          :key="dir.path"
          type="button"
          class="flex min-h-(--ui-control) items-center gap-10 rounded-10 px-10 py-7 text-left text-body text-ink hover:bg-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          @click="emit('navigate', dir.path)"
        >
          <UiIcon name="folder" class="size-17 shrink-0 text-accent" />
          <span class="min-w-0 flex-1 truncate" dir="auto">{{ dir.name }}</span>
          <UiIcon name="arrow" class="size-13 shrink-0 text-muted" />
        </button>
        <UiTextButton v-if="visibleCount < folders.length" @click="visibleCount += PAGE_SIZE">{{
          t('pc_show_more')
        }}</UiTextButton>
      </div>
      <p v-if="loading && entries.length" role="status" class="m-0 mt-6 text-center text-caption text-muted">
        {{ t('host_loading') }}
      </p>
      <p v-if="failed && entries.length" role="alert" class="m-0 mt-6 text-center text-caption text-notice">
        {{ t('host_failed') }}
      </p>
      <p v-if="legacy" role="status" class="m-0 mt-8 text-center text-caption text-notice">{{ t('host_legacy') }}</p>
    </div>
  </div>
</template>
