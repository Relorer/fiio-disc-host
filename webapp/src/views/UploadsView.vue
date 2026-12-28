<script setup lang="ts">
/** Background transfers to the player continue independently of this view. */
import { computed, ref } from 'vue'
import { t } from '../i18n'
import {
  activeUploadCount,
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

defineProps<{ overview?: boolean }>()
const jobs = computed(() => uploadJobs.jobs)
const hasFinished = computed(() => jobs.value.some((j) => j.status !== 'uploading' && j.status !== 'interrupted'))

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
  <section class="grid min-w-0 gap-14">
    <div class="ui-section-head">
      <h2 class="flex items-center gap-8 text-title2 font-semibold">
        <RouterLink v-if="overview" to="/uploads" class="inline-flex items-center gap-6 hover:underline"
          >{{ t('to_player') }}<UiIcon name="arrow" class="size-16"
        /></RouterLink>
        <template v-else>{{ t('to_player') }}</template>
        <span class="text-footnote font-normal text-muted tabular-nums">{{ jobs.length }}</span>
      </h2>
      <span v-if="activeUploadCount" class="mr-auto text-footnote text-muted"
        >{{ t('bt_active') }} · {{ activeUploadCount }}</span
      >
      <div v-if="hasFinished" class="flex items-center gap-8 self-end">
        <button
          type="button"
          class="ui-action"
          @click="clearFinishedUploads"
        >
          {{ t('transfer_clear') }}
        </button>
      </div>
    </div>

    <div v-if="!jobs.length" class="ui-empty">
      {{ t('transfer_empty') }}
    </div>

    <div v-else class="min-w-0">
      <section v-for="job in jobs" :key="job.id" class="ui-line ui-queue-row">
        <div class="flex flex-wrap items-start justify-between gap-12">
          <div class="min-w-0 flex-1 basis-240">
            <p class="m-0 flex items-center gap-8 text-body font-semibold text-ink">
              <UiIcon
                :name="job.status === 'uploading' ? 'upload' : job.status === 'done' ? 'check' : 'close'"
                class="size-16 shrink-0"
                :class="
                  job.status === 'error' ? 'text-accent' : job.status === 'done' ? 'text-secondary' : 'text-accent'
                "
              />
              <span class="min-w-0 [overflow-wrap:anywhere]" dir="auto">{{
                uploadLocation(job).name || job.targetFolder
              }}</span>
              <span
                v-if="job.transport"
                :title="job.fallbackReason"
                class="shrink-0 rounded-full border px-8 py-1 text-caption2 font-semibold uppercase"
                :class="
                  job.transport === 'usb'
                    ? 'border-accent/40 bg-accent/10 text-accent'
                    : 'border-line bg-soft text-muted'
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
                {{ t('transfer_sent') }} · {{ job.uploaded }}
                <template v-if="job.failed > 0"> · {{ t('transfer_failed') }} · {{ job.failed }}</template>
              </template>
              <template v-else-if="job.status === 'cancelled'">
                {{ t('transfer_cancelled') }} · {{ t('transfer_sent') }} {{ job.uploaded }}
              </template>
              <template v-else-if="job.status === 'interrupted'">
                {{ t('transfer_reselect') }}
              </template>
              <template v-else>
                {{ t('transfer_sent') }} · {{ job.uploaded }} · {{ t('transfer_failed') }} · {{ job.failed }}
              </template>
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
              {{ t('cancel') }}
            </button>
            <button
              v-if="job.status === 'interrupted'"
              type="button"
              class="rounded-full border border-accent/40 bg-accent/10 px-10 py-4 text-caption font-medium text-accent hover:bg-accent/20"
              @click="triggerResume(job.id)"
            >
              {{ t('bt_resume') }}
            </button>
          </div>
        </div>

        <div class="ui-progress mt-8">
          <div
            class="h-full rounded-full transition-[width] duration-150"
            :class="job.status === 'error' || job.status === 'interrupted' ? 'bg-notice' : 'bg-progress-fill'"
            :style="{ width: `${overallPercent(job)}%` }"
          />
        </div>

        <div class="mt-8 flex items-center justify-between text-caption text-muted tabular-nums">
          <span v-if="job.status === 'uploading' && job.speedBps > 0">
            {{ formatUploadBytes(job.speedBps) }}{{ t('bt_second') }}
            <template v-if="formatUploadEta(job.totalBytes - job.loadedBytes, job.speedBps)">
              · {{ formatUploadEta(job.totalBytes - job.loadedBytes, job.speedBps) }}
            </template>
          </span>
          <span v-else-if="job.status === 'uploading'">{{ t('transfer_preparing') }}</span>
          <span v-else-if="job.status === 'cancelled'">{{ t('transfer_cancelled') }}</span>
          <span v-else-if="job.status === 'interrupted'">{{ t('transfer_interrupted') }}</span>
          <span v-else>{{ t(job.status === 'done' ? 'transfer_done' : 'transfer_failed') }}</span>
          <span>{{ t('bt_files') }} · {{ job.totalFiles }}</span>
        </div>
      </section>
    </div>
  </section>
</template>
