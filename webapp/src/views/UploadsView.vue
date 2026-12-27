<script setup lang="ts">
/**
 * Dedicated Uploads tab under "Your player" showing all active and recent
 * background file uploads across page transitions.
 */
import { computed, ref } from 'vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { t } from '../i18n'
import {
  cancelUpload,
  clearFinishedUploads,
  formatUploadBytes,
  formatUploadEta,
  resumeUpload,
  resumeUploadFromHandles,
  uploadJobs,
  uploadLocation,
  type UploadJob,
} from '../stores/uploads'
import UiIcon from '../ui/UiIcon.vue'

const jobs = computed(() => uploadJobs.jobs)
const hasFinished = computed(() => jobs.value.some((j) => j.status !== 'uploading' && j.status !== 'interrupted'))
const activeCount = computed(() => jobs.value.filter((j) => j.status === 'uploading').length)

const resumeInput = ref<HTMLInputElement | null>(null)
const resumeJobId = ref<string | null>(null)

async function triggerResume(jobId: string): Promise<void> {
  if (await resumeUploadFromHandles(jobId)) return
  resumeJobId.value = jobId
  resumeInput.value?.click()
}

function onResumePicked(event: Event): void {
  const input = event.target as HTMLInputElement
  const id = resumeJobId.value
  if (id && input.files?.length) {
    void resumeUpload(id, input.files)
  }
  input.value = ''
  resumeJobId.value = null
}

function overallPercent(job: Pick<UploadJob, 'status' | 'totalBytes' | 'loadedBytes'>): number {
  if (job.status === 'done') return 100
  if (job.totalBytes <= 0) return 0
  return Math.min(100, Math.round((job.loadedBytes / job.totalBytes) * 100))
}

function filePercent(job: Pick<UploadJob, 'fileTotalBytes' | 'fileLoadedBytes'>): number {
  if (job.fileTotalBytes <= 0) return 0
  return Math.min(100, Math.round((job.fileLoadedBytes / job.fileTotalBytes) * 100))
}
</script>

<template>
  <input ref="resumeInput" type="file" multiple class="hidden" @change="onResumePicked" />
  <ViewHeading
    :eyebrow="t('your_player')"
    :title="t('uploads')"
    :meta="activeCount ? `${activeCount} active` : `${jobs.length} total`"
  >
    <div v-if="hasFinished" class="flex items-center gap-8 self-end">
      <button
        type="button"
        class="rounded-full border border-line bg-raised px-14 py-7 text-footnote text-secondary hover:bg-hover hover:text-ink"
        @click="clearFinishedUploads"
      >
        Clear finished
      </button>
    </div>
  </ViewHeading>

  <div v-if="!jobs.length" class="max-w-640 rounded-14 border border-line bg-raised p-24 text-body text-muted">
    No uploads yet. Use <strong>Import</strong> in Music, Podcasts, Movies or Series — uploads keep running in the
    background even when you switch pages.
  </div>

  <div v-else class="grid max-w-820 gap-12">
    <section v-for="job in jobs" :key="job.id" class="rounded-14 border border-line bg-raised p-18">
      <div class="flex flex-wrap items-start justify-between gap-12">
        <div class="min-w-0 flex-1 basis-240">
          <p class="m-0 flex items-center gap-8 text-body font-semibold text-ink">
            <UiIcon
              :name="job.status === 'uploading' ? 'upload' : job.status === 'done' ? 'check' : 'close'"
              class="size-16 shrink-0"
              :class="job.status === 'error' ? 'text-accent' : job.status === 'done' ? 'text-secondary' : 'text-accent'"
            />
            <span class="min-w-0 [overflow-wrap:anywhere]" dir="auto">{{
              uploadLocation(job).name || job.targetFolder
            }}</span>
            <span
              v-if="job.transport"
              :title="job.fallbackReason"
              class="shrink-0 rounded-full border px-8 py-1 text-caption2 font-semibold uppercase"
              :class="
                job.transport === 'usb' ? 'border-accent/40 bg-accent/10 text-accent' : 'border-line bg-soft text-muted'
              "
              >{{ job.transport === 'usb' ? 'USB' : 'Wi-Fi' }}</span
            >
            <span v-if="job.status === 'uploading'" class="text-accent tabular-nums">{{ overallPercent(job) }}%</span>
          </p>
          <p class="m-0 mt-4 text-footnote [overflow-wrap:anywhere] text-secondary" dir="auto">
            {{ uploadLocation(job).folder }}
          </p>
          <p class="m-0 mt-4 text-caption text-muted">
            <template v-if="job.status === 'uploading'">
              {{ Math.min(job.doneFiles + 1, job.totalFiles) }} / {{ job.totalFiles }}
              <template v-if="job.fileTotalBytes"> · {{ filePercent(job) }}%</template>
            </template>
            <template v-else-if="job.status === 'done'">
              Uploaded {{ job.uploaded }} {{ job.uploaded === 1 ? 'file' : 'files' }}
              <template v-if="job.failed > 0"> · {{ job.failed }} failed</template>
            </template>
            <template v-else-if="job.status === 'cancelled'"> Cancelled ({{ job.uploaded }} uploaded) </template>
            <template v-else-if="job.status === 'interrupted'">
              Interrupted by reload — re-select remaining files to resume
            </template>
            <template v-else> Failed ({{ job.uploaded }} uploaded, {{ job.failed }} failed) </template>
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-8">
          <span class="text-caption text-muted tabular-nums">
            {{ formatUploadBytes(job.loadedBytes) }} / {{ formatUploadBytes(job.totalBytes) }}
          </span>
          <button
            v-if="job.status === 'uploading' || job.status === 'interrupted'"
            type="button"
            class="rounded-full border border-line bg-surface px-10 py-4 text-caption font-medium text-secondary hover:bg-hover hover:text-ink"
            @click="cancelUpload(job.id)"
          >
            Cancel
          </button>
          <button
            v-if="job.status === 'interrupted'"
            type="button"
            class="rounded-full border border-accent/40 bg-accent/10 px-10 py-4 text-caption font-medium text-accent hover:bg-accent/20"
            @click="triggerResume(job.id)"
          >
            Resume
          </button>
        </div>
      </div>

      <div class="mt-12 h-6 overflow-hidden rounded-full bg-soft">
        <div
          class="h-full rounded-full transition-[width] duration-150"
          :class="job.status === 'error' || job.status === 'interrupted' ? 'bg-notice' : 'bg-accent'"
          :style="{ width: `${overallPercent(job)}%` }"
        />
      </div>

      <div class="mt-8 flex items-center justify-between text-caption text-muted tabular-nums">
        <span v-if="job.status === 'uploading' && job.speedBps > 0">
          {{ formatUploadBytes(job.speedBps) }}/s
          <template v-if="formatUploadEta(job.totalBytes - job.loadedBytes, job.speedBps)">
            · {{ formatUploadEta(job.totalBytes - job.loadedBytes, job.speedBps) }}
          </template>
        </span>
        <span v-else-if="job.status === 'uploading'">Preparing…</span>
        <span v-else-if="job.status === 'cancelled'">Cancelled</span>
        <span v-else-if="job.status === 'interrupted'">Interrupted</span>
        <span v-else>{{ job.status === 'done' ? 'Done' : 'Error' }}</span>
        <span>{{ job.totalFiles }} {{ job.totalFiles === 1 ? 'file' : 'files' }}</span>
      </div>
    </section>
  </div>
</template>
