<script setup lang="ts">
import UiProgress from '../ui/UiProgress.vue'
import UiSectionHeader from '../ui/UiSectionHeader.vue'
import { onMounted } from 'vue'
import { t, locale } from '../i18n'
import { formatBytes } from '../domain/device'
import { jobsUnavailable, podcastJobs, refreshJobs } from '../stores/podcastDownloads'
onMounted(refreshJobs)
const labels = { queued: 'pc_waiting', downloading: 'pc_downloading', done: 'pc_on_card', error: 'pc_failed' } as const
</script>
<template>
  <section class="min-w-0">
    <UiSectionHeader class="mb-14" :title="t('podcasts')" :count="podcastJobs.length">
      <RouterLink class="ui-action" to="/podcasts">{{ t('pc_shows') }}</RouterLink>
    </UiSectionHeader>
    <p v-if="!podcastJobs.length" class="ui-empty">
      {{ t(jobsUnavailable ? 'pc_offline' : 'pc_empty_jobs') }}
    </p>
    <div v-for="job in podcastJobs" :key="job.id" class="ui-line ui-queue-row">
      <p class="truncate font-semibold">{{ job.title || job.file }}</p>
      <p class="mt-4 text-caption wrap-anywhere text-muted">
        {{ t(labels[job.state]) }} · {{ formatBytes(job.downloaded, locale) }}
        <template v-if="job.total">/ {{ formatBytes(job.total, locale) }}</template> {{ job.error }}
      </p>
      <UiProgress
        v-if="job.state === 'downloading'"
        class="mt-8"
        :label="job.title || job.file"
        :max="job.total"
        :value="job.total ? job.downloaded : undefined"
      />
    </div>
  </section>
</template>
