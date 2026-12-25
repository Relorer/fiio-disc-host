<script setup lang="ts">
/**
 * Reusable file/folder import button for Music, Podcasts, Movies and Series.
 * Uploads straight to the configured folder on the TF card via MKCOL + PUT
 * (XMLHttpRequest for live byte-level progress and speed) and shows a clear
 * floating progress card while uploading.
 */
import { computed, ref } from 'vue'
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
const showCard = ref(false)
const doneSummary = ref('')
const progress = ref<UploadProgress>({
  doneFiles: 0,
  totalFiles: 0,
  loadedBytes: 0,
  totalBytes: 0,
  fileLoadedBytes: 0,
  fileTotalBytes: 0,
  speedBps: 0,
  currentName: '',
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const overallPercent = computed(() =>
  progress.value.totalBytes > 0
    ? Math.min(100, Math.round((progress.value.loadedBytes / progress.value.totalBytes) * 100))
    : 0,
)

const filePercent = computed(() =>
  progress.value.fileTotalBytes > 0
    ? Math.min(100, Math.round((progress.value.fileLoadedBytes / progress.value.fileTotalBytes) * 100))
    : 0,
)

const speedLabel = computed(() =>
  progress.value.speedBps > 0 ? `${formatBytes(progress.value.speedBps)}/s` : '',
)

async function runUpload(files: FileList | null): Promise<void> {
  if (!files?.length || busy.value) return
  const items = Array.from(files).map((file) => ({
    relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    file,
  }))
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)
  busy.value = true
  showCard.value = true
  doneSummary.value = ''
  progress.value = {
    doneFiles: 0,
    totalFiles: items.length,
    loadedBytes: 0,
    totalBytes,
    fileLoadedBytes: 0,
    fileTotalBytes: 0,
    speedBps: 0,
    currentName: items[0]?.file.name ?? '',
  }
  try {
    const result = await uploadFilesToCard(props.targetFolder, items, (p: UploadProgress) => {
      progress.value = p
    })
    doneSummary.value =
      result.failed > 0
        ? `Uploaded ${result.uploaded}, failed ${result.failed}`
        : `Uploaded ${result.uploaded} ${result.uploaded === 1 ? 'file' : 'files'}`
    await loadCollection(true)
    emit('done', result.uploaded)
    if (result.failed === 0) {
      setTimeout(() => {
        if (!busy.value) showCard.value = false
      }, 3500)
    }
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
      <span>{{ busy ? `Uploading ${overallPercent}%` : label }}</span>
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

    <Teleport to="body">
      <div
        v-if="showCard"
        role="status"
        aria-live="polite"
        class="fixed right-20 bottom-106 z-60 w-[min(360px,calc(100vw-32px))] rounded-14 border border-line bg-raised p-16 shadow-[0_14px_40px_rgba(0,0,0,0.35)] phone:right-16 phone:bottom-146"
      >
        <div class="flex items-start justify-between gap-10">
          <div class="min-w-0 flex-1">
            <p class="m-0 text-body font-semibold text-ink">
              <template v-if="busy">
                Uploading {{ Math.min(progress.doneFiles + 1, progress.totalFiles) }} of {{ progress.totalFiles }}
                <span class="ml-6 text-accent tabular-nums">{{ overallPercent }}%</span>
              </template>
              <template v-else>{{ doneSummary }}</template>
            </p>
            <p v-if="busy && progress.currentName" class="m-0 mt-3 truncate text-caption text-muted">
              {{ progress.currentName }} ({{ filePercent }}%)
            </p>
          </div>
          <button
            v-if="!busy"
            type="button"
            class="grid size-24 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink"
            aria-label="Close"
            @click="showCard = false"
          >
            <UiIcon name="close" class="size-14" />
          </button>
        </div>

        <div class="mt-10 h-6 overflow-hidden rounded-full bg-soft">
          <div
            class="h-full rounded-full bg-accent transition-[width] duration-150"
            :style="{ width: `${busy ? overallPercent : 100}%` }"
          />
        </div>

        <div class="mt-8 flex items-center justify-between text-caption text-muted tabular-nums">
          <span>{{ formatBytes(progress.loadedBytes) }} / {{ formatBytes(progress.totalBytes) }}</span>
          <span v-if="busy && speedLabel">{{ speedLabel }}</span>
          <span v-else-if="!busy">Done</span>
        </div>
      </div>
    </Teleport>
  </div>
</template>
