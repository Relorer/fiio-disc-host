<script setup lang="ts">
/**
 * Host file preview: images, audio, video and bounded UTF-8 text. Text is
 * editable only with a fresh ETag from the server and never on legacy hosts;
 * saving uses If-Match, keeps the draft on conflict and guards unsaved changes.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { encodeCardPath, type ManifestEntry } from '../cardmode/scan'
import {
  formatHostDate,
  formatHostSize,
  hostEntryKind,
  TEXT_PREVIEW_LIMIT,
  type HostEntryKind,
} from '../domain/hostFiles'
import { locale, t } from '../i18n'
import { downloadFromPlayer } from '../stores/download'
import { readHostText, saveHostText } from '../stores/hostFileActions'
import UiIcon from '../ui/UiIcon.vue'

const props = withDefaults(defineProps<{ entry: ManifestEntry; legacy?: boolean }>(), { legacy: false })
const emit = defineEmits<{ close: [] }>()

const kind = computed<HostEntryKind>(() => hostEntryKind(props.entry.name, false))
const fileUrl = computed(() => `/files${encodeCardPath(props.entry.path)}`)

const text = ref('')
const original = ref('')
const etag = ref<string | null>(null)
const loadingText = ref(false)
const textError = ref('')
const saving = ref(false)
const saveMessage = ref('')
const saveError = ref('')

const dirty = computed(() => kind.value === 'text' && text.value !== original.value)
const loadedText = computed(() => kind.value === 'text' && !loadingText.value && !textError.value)
const editable = computed(
  () => loadedText.value && !props.legacy && etag.value !== null && !saving.value && textError.value === '',
)

async function loadText(): Promise<void> {
  if (kind.value !== 'text') return
  loadingText.value = true
  textError.value = ''
  saveError.value = ''
  saveMessage.value = ''
  try {
    if (props.entry.size > TEXT_PREVIEW_LIMIT) {
      textError.value = t('host_preview_too_large')
      etag.value = null
      return
    }
    const result = await readHostText(props.entry.path)
    if (!result.ok) {
      if (result.reason === 'too-large') textError.value = t('host_preview_too_large')
      else if (result.reason === 'not-text') textError.value = t('host_preview_not_text')
      else textError.value = t('host_preview_failed')
      etag.value = null
      return
    }
    text.value = result.text
    original.value = result.text
    etag.value = result.etag
  } finally {
    loadingText.value = false
  }
}

function requestClose(): void {
  if (saving.value) return
  if (dirty.value && !window.confirm(t('host_preview_unsaved'))) return
  emit('close')
}

async function save(): Promise<void> {
  if (!editable.value || !dirty.value || !etag.value) return
  if (new TextEncoder().encode(text.value).byteLength > TEXT_PREVIEW_LIMIT) {
    saveError.value = t('host_preview_limit')
    return
  }
  saving.value = true
  saveError.value = ''
  saveMessage.value = ''
  const draft = text.value
  try {
    const result = await saveHostText(props.entry.path, draft, etag.value)
    if (result.ok) {
      original.value = draft
      if (result.etag) {
        etag.value = result.etag
        saveMessage.value = t('host_preview_saved')
      } else {
        etag.value = null
        saveMessage.value = t('host_preview_saved_reload')
      }
    } else if (result.failure === 'conflict') {
      saveError.value = t('host_preview_conflict')
    } else if (result.failure === 'validator') {
      saveError.value = t('host_preview_no_validator')
    } else {
      saveError.value = t('host_preview_save_failed')
    }
  } finally {
    saving.value = false
  }
}

function reload(): void {
  if (saving.value) return
  if (dirty.value && !window.confirm(t('host_preview_unsaved'))) return
  void loadText()
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    requestClose()
  }
}

watch(dirty, (hasChanges, _, onCleanup) => {
  if (!hasChanges) return
  function guard(event: BeforeUnloadEvent) {
    event.preventDefault()
  }
  window.addEventListener('beforeunload', guard)
  onCleanup(() => window.removeEventListener('beforeunload', guard))
})

onMounted(() => {
  window.addEventListener('keydown', onKey)
  if (kind.value === 'text') void loadText()
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div
      role="dialog"
      aria-modal="true"
      data-testid="host-preview-dialog"
      :aria-label="entry.name"
      class="fixed inset-0 z-100 grid place-items-center bg-black/60 p-12 backdrop-blur-xs"
      @click.self="requestClose"
      @keydown.ctrl.s.prevent="save"
      @keydown.meta.s.prevent="save"
    >
      <div
        class="flex max-h-[92dvh] w-full max-w-820 flex-col overflow-hidden rounded-14 border border-line bg-paper text-ink"
      >
        <header class="flex flex-wrap items-center gap-8 border-b border-line px-14 py-10">
          <div class="min-w-0 flex-1">
            <strong class="block truncate text-body font-semibold" dir="auto">{{ entry.name }}</strong>
            <span class="block truncate text-caption text-muted tabular-nums">
              {{ formatHostSize(entry.size, locale) }}
              <template v-if="entry.mtime"> · {{ formatHostDate(entry.mtime, locale) }}</template>
            </span>
          </div>
          <button type="button" class="ui-action shrink-0" :disabled="saving" @click="downloadFromPlayer(entry.path)">
            <UiIcon name="download" class="size-14" />
            <span>{{ t('host_download') }}</span>
          </button>
          <button
            type="button"
            class="grid size-(--ui-compact) shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink disabled:opacity-40"
            :aria-label="t('close')"
            :disabled="saving"
            @click="requestClose"
          >
            <UiIcon name="close" class="size-16" />
          </button>
        </header>

        <div class="min-h-0 flex-1 overflow-auto p-14">
          <img
            v-if="kind === 'image'"
            :src="fileUrl"
            alt=""
            class="mx-auto max-h-[68vh] max-w-full rounded-8 object-contain"
          />
          <video
            v-else-if="kind === 'video'"
            :src="fileUrl"
            controls
            playsinline
            preload="metadata"
            class="max-h-[68vh] w-full rounded-8 bg-black"
          />
          <audio v-else-if="kind === 'audio'" :src="fileUrl" controls preload="metadata" class="w-full" />
          <template v-else-if="kind === 'text'">
            <p v-if="loadingText" role="status" class="m-0 py-16 text-center text-footnote text-muted">
              {{ t('host_preview_loading') }}
            </p>
            <div v-else-if="textError" role="alert" class="py-16 text-center">
              <p class="m-0 text-footnote text-notice">{{ textError }}</p>
              <button type="button" class="ui-action mt-10" @click="reload">{{ t('host_preview_reload') }}</button>
            </div>
            <div v-else class="flex flex-col gap-8">
              <div class="flex flex-wrap items-center justify-between gap-8">
                <p v-if="!editable" class="m-0 text-caption text-notice">
                  {{
                    legacy
                      ? t('host_legacy_edit')
                      : etag === null
                        ? t('host_preview_no_validator')
                        : t('host_preview_edit_hint')
                  }}
                </p>
                <span v-else-if="dirty" class="text-caption text-muted">{{ t('host_preview_unsaved_short') }}</span>
                <span v-else class="text-caption text-muted">{{ t('host_preview_editable') }}</span>
                <div class="ml-auto flex items-center gap-8">
                  <button type="button" class="ui-action" :disabled="saving" @click="reload">
                    {{ t('host_preview_reload') }}
                  </button>
                  <button
                    type="button"
                    class="ui-pill bg-strong text-strong-ink hover:enabled:bg-strong-hover"
                    :disabled="!editable || !dirty || saving"
                    @click="save"
                  >
                    {{ saving ? t('host_preview_saving') : t('save') }}
                  </button>
                </div>
              </div>
              <textarea
                v-model="text"
                :readonly="!editable"
                :aria-label="t('host_preview_text_label', { name: entry.name })"
                class="ui-field h-[min(54vh,460px)] w-full resize-y font-mono text-footnote leading-[1.5]"
                spellcheck="false"
              />
              <p v-if="saveError" role="alert" class="m-0 text-footnote text-notice">{{ saveError }}</p>
              <p v-if="saveMessage" role="status" class="m-0 text-footnote text-muted">{{ saveMessage }}</p>
            </div>
          </template>
          <p v-else class="m-0 py-16 text-center text-footnote text-muted">
            {{ t('host_preview_no_preview') }}
          </p>
        </div>
      </div>
    </div>
  </Teleport>
</template>
