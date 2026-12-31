<script setup lang="ts">
/** Create/rename dialog with the card's name rules and duplicate check. */
import { computed, nextTick, ref, watch } from 'vue'
import { hostNameProblem, type HostNameProblem } from '../../domain/hostFiles'
import { t, type MessageKey } from '../../i18n'
import UiIcon from '../../ui/UiIcon.vue'

const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    label: string
    initial?: string
    confirmLabel: string
    parent: string
    takenNames?: readonly string[]
    busy?: boolean
    serverError?: string
  }>(),
  { initial: '', takenNames: () => [], busy: false, serverError: '' },
)
const emit = defineEmits<{ confirm: [name: string]; cancel: []; change: [] }>()

const name = ref('')
const input = ref<HTMLInputElement | null>(null)

const PROBLEM: Record<Exclude<HostNameProblem, null>, MessageKey> = {
  empty: 'files_name_empty',
  reserved: 'files_name_reserved',
  invalid: 'files_name_invalid',
}

const problem = computed<HostNameProblem>(() => hostNameProblem(name.value, props.parent))
const unchanged = computed(() => props.initial !== '' && name.value === props.initial)
const taken = computed(() => problem.value === null && !unchanged.value && props.takenNames.includes(name.value))
const error = computed(() => {
  if (problem.value) return t(PROBLEM[problem.value])
  if (taken.value) return t('host_name_taken')
  return ''
})
const shownError = computed(() => error.value || props.serverError)
const canSubmit = computed(() => !props.busy && problem.value === null && !taken.value && !unchanged.value)

watch(name, () => emit('change'))

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return
    name.value = props.initial
    void nextTick(() => {
      input.value?.focus()
      input.value?.select()
    })
  },
  { immediate: true },
)

function submit(): void {
  if (!canSubmit.value) return
  emit('confirm', name.value)
}

function cancel(): void {
  if (props.busy) return
  emit('cancel')
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      role="dialog"
      aria-modal="true"
      data-testid="host-name-dialog"
      :aria-label="title"
      class="fixed inset-0 z-100 grid place-items-center bg-black/50 p-16 backdrop-blur-xs"
      @click.self="cancel"
    >
      <form
        class="w-full max-w-420 rounded-14 border border-line bg-paper p-18 text-ink shadow-xl"
        @submit.prevent="submit"
        @keydown.esc.stop.prevent="cancel"
      >
        <header class="mb-12 flex items-center justify-between gap-10">
          <strong class="truncate text-callout font-semibold">{{ title }}</strong>
          <button
            type="button"
            class="grid size-28 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
            :aria-label="t('close')"
            @click="cancel"
          >
            <UiIcon name="close" class="size-16" />
          </button>
        </header>
        <label class="grid gap-6 text-footnote text-muted">
          <span>{{ label }}</span>
          <input
            ref="input"
            v-model="name"
            type="text"
            class="ui-field w-full"
            autocomplete="off"
            spellcheck="false"
            :aria-invalid="Boolean(shownError)"
            :aria-describedby="shownError ? 'host-name-error' : undefined"
            :disabled="busy"
          />
        </label>
        <p v-if="shownError" id="host-name-error" role="alert" class="m-0 mt-8 text-footnote text-notice">
          {{ shownError }}
        </p>
        <footer class="mt-16 flex justify-end gap-8">
          <button type="button" class="ui-action" :disabled="busy" @click="cancel">
            {{ t('files_cancel') }}
          </button>
          <button
            type="submit"
            class="ui-pill bg-strong text-strong-ink hover:enabled:bg-strong-hover"
            :disabled="!canSubmit"
          >
            {{ confirmLabel }}
          </button>
        </footer>
      </form>
    </div>
  </Teleport>
</template>
