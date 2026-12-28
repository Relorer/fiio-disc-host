<script setup lang="ts">
/**
 * Reusable file/folder import button for Music, Podcasts, Movies and Series.
 * Delegates uploads to the persistent background store (stores/uploads.ts)
 * so switching pages never interrupts the upload or its library refresh.
 */
import { ref } from 'vue'
import { t } from '../i18n'
import { useRouter } from 'vue-router'
import { hasActiveUploads, startUpload } from '../stores/uploads'
import UiIcon from '../ui/UiIcon.vue'

const props = withDefaults(
  defineProps<{
    targetFolder: string
    accept?: string
    label?: string
    allowFolder?: boolean
  }>(),
  {
    accept: undefined,
    label: 'Import',
    allowFolder: true,
  },
)
const emit = defineEmits<{ done: [uploaded: number] }>()

const router = useRouter()
const fileInput = ref<HTMLInputElement | null>(null)
const dirInput = ref<HTMLInputElement | null>(null)

function runUpload(files: FileList | null): void {
  if (!files?.length) return
  const items = Array.from(files).map((file) => ({
    relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    file,
  }))
  if (fileInput.value) fileInput.value.value = ''
  if (dirInput.value) dirInput.value.value = ''
  // Run detached from this component instance so navigation never aborts it.
  void startUpload(props.targetFolder, items).then((result) => {
    emit('done', result.uploaded)
  })
}
</script>

<template>
  <div class="ui-toolbar">
    <input
      ref="fileInput"
      type="file"
      multiple
      :accept="accept"
      class="hidden"
      @change="runUpload(($event.target as HTMLInputElement).files)"
    />
    <input
      v-if="allowFolder"
      ref="dirInput"
      type="file"
      webkitdirectory
      multiple
      class="hidden"
      @change="runUpload(($event.target as HTMLInputElement).files)"
    />
    <button
      type="button"
      class="ui-action"
      @click="fileInput?.click()"
    >
      <UiIcon name="upload" class="size-14" />
      <span>{{ label }}</span>
    </button>
    <button
      v-if="allowFolder"
      type="button"
      class="ui-action"
      @click="dirInput?.click()"
    >
      <UiIcon name="folder" class="size-14" />
      <span>{{ t('fact_folder') }}</span>
    </button>
    <button
      v-if="hasActiveUploads"
      type="button"
      class="ui-action border-accent/40 bg-accent/10 text-accent hover:bg-accent/18"
      @click="router.push('/uploads')"
    >
      <span>{{ t('uploads') }}</span>
    </button>
  </div>
</template>
