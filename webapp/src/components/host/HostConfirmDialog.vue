<script setup lang="ts">
/** Accessible confirmation for destructive permanent operations. */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { t } from '../../i18n'
import UiIcon from '../../ui/UiIcon.vue'

const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    message: string
    detail?: string
    confirmLabel: string
    busy?: boolean
  }>(),
  { detail: '', busy: false },
)
const emit = defineEmits<{ confirm: []; close: [] }>()
const cancelButton = ref<HTMLButtonElement | null>(null)

function close(): void {
  if (!props.busy) emit('close')
}

watch(
  () => props.open,
  (open) => {
    if (open) void nextTick(() => cancelButton.value?.focus())
  },
  { immediate: true },
)

function onKey(event: KeyboardEvent): void {
  if (props.open && event.key === 'Escape') close()
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      role="alertdialog"
      aria-modal="true"
      data-testid="host-confirm-dialog"
      :aria-label="title"
      class="fixed inset-0 z-100 grid place-items-center bg-black/50 p-16 backdrop-blur-xs"
      @click.self="close"
    >
      <div class="w-full max-w-440 rounded-14 border border-line bg-paper p-18 text-ink shadow-xl">
        <header class="mb-10 flex items-center justify-between gap-10">
          <strong class="text-callout font-semibold">{{ title }}</strong>
          <button
            type="button"
            class="grid size-28 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
            :aria-label="t('close')"
            @click="close"
          >
            <UiIcon name="close" class="size-16" />
          </button>
        </header>
        <p class="m-0 text-body">{{ message }}</p>
        <p v-if="detail" class="m-0 mt-8 text-footnote text-notice">{{ detail }}</p>
        <footer class="mt-16 flex justify-end gap-8">
          <button ref="cancelButton" type="button" class="ui-action" :disabled="busy" @click="close">
            {{ t('files_cancel') }}
          </button>
          <button
            type="button"
            class="ui-pill bg-accent text-white hover:enabled:opacity-90"
            :disabled="busy"
            @click="emit('confirm')"
          >
            {{ confirmLabel }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
