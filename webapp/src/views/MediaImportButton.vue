<script setup lang="ts">
/**
 * Reusable file/folder import button for Music, Podcasts, Movies and Series.
 * Delegates uploads to the persistent background store (stores/uploads.ts)
 * so switching pages never interrupts an active upload, and skips triggering
 * a full card rescan when a batch finishes.
 */
import { ref } from 'vue'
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
  <div class="inline-flex flex-wrap items-center gap-8">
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
      class="inline-flex items-center gap-6 rounded-full border border-line bg-raised px-14 py-7 text-footnote font-medium text-ink hover:bg-hover"
      @click="fileInput?.click()"
    >
      <UiIcon name="upload" class="size-14" />
      <span>{{ label }}</span>
    </button>
    <button
      v-if="allowFolder"
      type="button"
      class="inline-flex items-center gap-6 rounded-full border border-line bg-raised px-12 py-7 text-footnote text-secondary hover:bg-hover hover:text-ink"
      @click="dirInput?.click()"
    >
      <UiIcon name="folder" class="size-14" />
      <span>Folder</span>
    </button>
    <button
      v-if="hasActiveUploads"
      type="button"
      class="inline-flex items-center gap-6 rounded-full border border-accent/40 bg-accent/10 px-12 py-7 text-footnote font-medium text-accent hover:bg-accent/18"
      @click="router.push('/uploads')"
    >
      <span>View uploads</span>
    </button>
  </div>
</template>
