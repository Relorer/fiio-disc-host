<script setup lang="ts">
/**
 * Reusable file/folder import button for Music, Podcasts, Movies and Series.
 * Uploads straight to the configured folder on the TF card via MKCOL + PUT
 * and triggers a manifest refresh afterwards.
 */
import { ref } from 'vue'
import { uploadFilesToCard, type UploadProgress } from '../stores/hostState'
import { loadCollection } from '../stores/library'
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

const fileInput = ref<HTMLInputElement | null>(null)
const dirInput = ref<HTMLInputElement | null>(null)
const busy = ref(false)
const statusText = ref('')
const percent = ref(0)

async function runUpload(files: FileList | null): Promise<void> {
  if (!files?.length || busy.value) return
  const items = Array.from(files).map((file) => ({
    relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    file,
  }))
  busy.value = true
  percent.value = 0
  statusText.value = `0 / ${items.length}`
  try {
    const result = await uploadFilesToCard(props.targetFolder, items, (p: UploadProgress) => {
      percent.value = p.totalBytes > 0 ? Math.round((p.loadedBytes / p.totalBytes) * 100) : 0
      statusText.value = p.currentName ? `${p.doneFiles + 1}/${p.totalFiles} · ${p.currentName}` : ''
    })
    statusText.value = result.failed > 0 ? `${result.uploaded} ok, ${result.failed} failed` : `Uploaded ${result.uploaded}`
    await loadCollection(true)
    emit('done', result.uploaded)
  } finally {
    busy.value = false
    if (fileInput.value) fileInput.value.value = ''
    if (dirInput.value) dirInput.value.value = ''
  }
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
      :disabled="busy"
      class="inline-flex items-center gap-6 rounded-full border border-line bg-raised px-14 py-7 text-footnote font-medium text-ink hover:bg-hover disabled:opacity-50"
      @click="fileInput?.click()"
    >
      <UiIcon name="upload" class="size-14" />
      <span>{{ label }}</span>
    </button>
    <button
      v-if="allowFolder"
      type="button"
      :disabled="busy"
      class="inline-flex items-center gap-6 rounded-full border border-line bg-raised px-12 py-7 text-footnote text-secondary hover:bg-hover hover:text-ink disabled:opacity-50"
      @click="dirInput?.click()"
    >
      <UiIcon name="folder" class="size-14" />
      <span>Folder</span>
    </button>
    <span v-if="statusText" class="text-caption text-muted tabular-nums">
      {{ statusText }}<template v-if="busy && percent > 0"> ({{ percent }}%)</template>
    </span>
  </div>
</template>
