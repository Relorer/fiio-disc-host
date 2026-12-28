<script setup lang="ts">
import UiIcon from '../ui/UiIcon.vue'
import { onMounted } from 'vue'
import { t, locale } from '../i18n'
import { formatBytes } from '../domain/device'
import { jobsUnavailable, podcastJobs, refreshJobs } from '../stores/podcastDownloads'
defineProps<{ overview: boolean }>()
onMounted(refreshJobs)
const labels = { queued: 'pc_waiting', downloading: 'pc_downloading', done: 'pc_on_card', error: 'pc_failed' } as const
</script>
<template>
  <section v-if="!overview || podcastJobs.length" class="min-w-0">
    <div class="ui-section-head mb-14">
      <h2 class="flex items-center gap-8 text-title2 font-semibold">
        <RouterLink v-if="overview" to="/podcast-downloads" class="inline-flex items-center gap-6 hover:underline"
          >{{ t('podcasts') }}<UiIcon name="arrow" class="size-16"
        /></RouterLink>
        <template v-else>{{ t('podcasts') }}</template>
        <span class="text-footnote font-normal text-muted tabular-nums">{{ podcastJobs.length }}</span>
      </h2>
      <RouterLink class="ui-action" to="/podcasts">{{
        t('pc_shows')
      }}</RouterLink>
    </div>
    <p v-if="!podcastJobs.length" class="ui-empty">
      {{ t(jobsUnavailable ? 'pc_offline' : 'pc_empty_jobs') }}
    </p>
    <div v-for="job in podcastJobs" :key="job.id" class="ui-line ui-queue-row">
      <p class="truncate font-semibold">{{ job.title || job.file }}</p>
      <p class="mt-4 text-caption wrap-anywhere text-muted">
        {{ t(labels[job.state]) }} · {{ formatBytes(job.downloaded, locale) }}
        <template v-if="job.total">/ {{ formatBytes(job.total, locale) }}</template> {{ job.error }}
      </p>
      <progress
        v-if="job.state === 'downloading'"
        class="ui-progress mt-8"
        :max="job.total || 1"
        :value="job.total ? job.downloaded : undefined"
      />
    </div>
  </section>
</template>
