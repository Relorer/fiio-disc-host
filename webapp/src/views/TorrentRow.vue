<script setup lang="ts">
import { computed, ref } from 'vue'
import { locale, t } from '../i18n'
import { formatBytes } from '../domain/device'
import type { TorrentJob, totals } from '../stores/torrents'
import UiIcon from '../ui/UiIcon.vue'
import UiTextField from '../ui/UiTextField.vue'

const statusIcons = {
  queued: 'clock',
  checking: 'clock',
  downloading: 'download',
  seeding: 'upload',
  paused: 'pause',
  low: 'pause',
  auto: 'check',
  error: 'refresh',
} as const

const props = defineProps<{ job: TorrentJob & ReturnType<typeof totals>; busy: boolean; low: boolean }>()
defineEmits<{ edit: []; change: [op: 'pause' | 'resume' | 'remove'] }>()
const bytes = (value: number) => formatBytes(value, locale.value)
const expanded = ref(false)
const query = ref('')
const files = computed(() => {
  const term = query.value.trim().toLowerCase()
  return term ? props.job.Files.filter((file) => file.Name.toLowerCase().includes(term)) : props.job.Files
})
const resume = computed(() => ['paused', 'error'].includes(props.job.Status))
const eta = computed(() => {
  const { Down, size, done } = props.job
  if (!Down || done >= size) return ''
  const minutes = Math.ceil((size - done) / Down / 60)
  const hours = Math.floor(minutes / 60)
  return [hours ? String(hours) + ' ' + t('bt_hour') : '', minutes % 60 ? String(minutes % 60) + ' ' + t('bt_min') : '']
    .filter(Boolean)
    .join(' ')
})
const stats = computed(() => {
  const j = props.job
  return [
    [t('bt_total'), bytes(j.total)],
    [t('bt_received'), bytes(j.Received)],
    [t('bt_sent'), bytes(j.Sent)],
    [t('bt_ratio'), j.Received ? (j.Sent / j.Received).toFixed(2) : '—'],
    [t('bt_seeds'), j.Seeds],
    [t('bt_peers'), j.Peers],
  ]
})
</script>
<template>
  <article class="task relative min-w-0 border-b border-line last:border-b-0" :data-state="job.Status">
    <details class="group" @toggle="expanded = ($event.currentTarget as HTMLDetailsElement).open">
      <summary
        class="row cursor-pointer list-none rounded-12 transition-colors group-open:bg-soft hover:bg-soft [&::-webkit-details-marker]:hidden"
      >
        <div class="flex min-w-0 items-center gap-12">
          <span class="symbol grid size-38 shrink-0 place-items-center rounded-12">
            <UiIcon :name="statusIcons[job.Status]" class="size-18" />
          </span>
          <div class="min-w-0">
            <h3 class="line-clamp-2 font-semibold wrap-anywhere" :title="job.Name" dir="auto">{{ job.Name }}</h3>
            <p class="mt-4 truncate text-caption text-muted" :title="t(`bt_${job.Status}`)">
              {{ t(`bt_${job.Status}`)
              }}<template v-if="job.Priority">
                &middot; {{ t(job.Priority > 0 ? 'bt_high_priority' : 'bt_low_priority') }} </template
              ><template v-if="eta"> · {{ t('bt_left') }} {{ eta }}</template>
            </p>
          </div>
        </div>
        <div class="meter min-w-0 tabular-nums">
          <div class="mb-7 flex justify-between gap-6 text-caption text-muted">
            <span>{{ bytes(job.done) }} / {{ bytes(job.size) }}</span
            ><strong class="text-ink">{{ job.percent }}%</strong>
          </div>
          <progress class="ui-progress" :aria-label="t('bt_progress')" :value="job.done" :max="job.size || 1" />
        </div>
        <div class="rates text-caption tabular-nums">
          <span class="inline-flex items-center gap-5" :title="t('bt_down')"
            ><UiIcon name="arrow" class="size-14 rotate-90" />{{ bytes(job.Down) }}{{ t('bt_second') }}</span
          >
          <span class="inline-flex items-center gap-5 text-muted" :title="t('bt_up')"
            ><UiIcon name="arrow" class="size-14 -rotate-90" />{{ bytes(job.Up) }}{{ t('bt_second') }}</span
          >
        </div>
        <span class="expand inline-flex items-center gap-6 text-caption text-secondary" :title="t('bt_details')"
          ><UiIcon name="folder" class="size-15" />{{ job.Files.length
          }}<UiIcon name="chevron" class="size-14 group-open:rotate-180"
        /></span>
      </summary>
      <div v-if="expanded" class="grid min-w-0 gap-16 p-18 text-footnote phone:px-10">
        <p class="font-semibold wrap-anywhere" dir="auto">{{ job.Name }}</p>
        <p v-if="job.Status === 'error'" class="text-accent">{{ t('bt_error') }}</p>
        <dl class="grid grid-cols-6 gap-12 text-caption compact:grid-cols-3">
          <div v-for="[label, value] in stats" :key="label">
            <dt class="text-muted">{{ label }}</dt>
            <dd class="mt-3 font-semibold tabular-nums">{{ value }}</dd>
          </div>
        </dl>
        <div class="flex flex-wrap items-center justify-between gap-8">
          <h4 class="font-semibold">{{ t('bt_files') }} · {{ job.Files.length }}</h4>
          <button
            class="rounded-full bg-soft px-12 py-8 font-medium hover:bg-hover"
            :disabled="busy"
            @click="$emit('edit')"
          >
            {{ t('bt_edit') }}
          </button>
          <UiTextField
            v-if="job.Files.length > 5"
            v-model="query"
            variant="search"
            :label="t('bt_search')"
            class="min-w-0 phone:w-full"
          />
        </div>
        <div class="max-h-260 overflow-auto overscroll-contain">
          <div
            v-for="file in files"
            :key="file.Name"
            class="flex items-center justify-between gap-12 border-t border-line py-9"
            :class="{ 'text-muted': !file.Wanted }"
          >
            <span class="min-w-0 wrap-anywhere" dir="auto">{{ file.Name }}</span>
            <div class="w-144 shrink-0 text-right text-caption text-secondary tabular-nums phone:w-100">
              {{ file.Wanted ? bytes(file.Done) : t('bt_skip') }} / {{ bytes(file.Size) }}
              <progress
                v-if="file.Wanted"
                class="ui-progress mt-5"
                :aria-label="file.Name"
                :max="file.Size || 1"
                :value="file.Done"
              />
            </div>
          </div>
          <p v-if="!files.length" class="text-muted">{{ t('bt_none') }}</p>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-12 text-caption text-muted">
          <div class="min-w-0 space-y-4">
            <p class="wrap-anywhere">{{ t('bt_dir') }} · /{{ job.Dir === '.' ? '' : job.Dir.replace(/^\//, '') }}</p>
            <p>{{ t('bt_added') }} · {{ new Date(job.Added * 1000).toLocaleString(locale) }}</p>
          </div>
          <button
            class="inline-flex items-center gap-6 rounded-full px-10 py-8 hover:bg-soft hover:text-accent"
            :disabled="busy"
            @click="$emit('change', 'remove')"
          >
            <UiIcon name="trash" class="size-15" />{{ t('bt_remove') }}
          </button>
        </div>
      </div>
    </details>
    <button
      class="control absolute inline-flex items-center justify-center gap-6 rounded-full text-footnote font-medium disabled:opacity-50"
      :class="
        resume
          ? 'bg-strong text-strong-ink hover:bg-strong-hover'
          : 'border border-line bg-surface text-secondary hover:bg-hover'
      "
      :disabled="busy || (resume && low)"
      :title="t(resume ? 'bt_resume' : 'bt_pause')"
      @click="$emit('change', resume ? 'resume' : 'pause')"
    >
      <UiIcon :name="resume ? 'play' : 'pause'" filled class="size-12" />
      <span>{{ t(resume ? 'bt_resume' : 'bt_pause') }}</span>
    </button>
  </article>
</template>
<style scoped>
.task {
  container-type: inline-size;
  --tone: var(--color-progress-fill);
}
.task[data-state='paused'],
.task[data-state='auto'],
.task[data-state='low'] {
  --tone: var(--color-muted);
}
.task[data-state='error'] {
  --tone: var(--color-accent);
}
.task[data-state='seeding'] {
  --tone: var(--color-strong);
}
.symbol {
  color: var(--tone);
  background: color-mix(in srgb, var(--tone) 12%, transparent);
}
.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 14px var(--ui-row-x);
}
.row > div:first-child {
  grid-column: 1/-1;
  padding-right: 44px;
}
.meter {
  grid-column: 1/-1;
}
.rates {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
}
.control {
  top: 15px;
  right: var(--ui-row-x);
  width: 36px;
  height: 36px;
}
.control span {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
@container (min-width:730px) {
  .row {
    grid-template-columns: minmax(0, 1fr) minmax(150px, 22%) 100px 66px;
    gap: 14px;
    padding: 14px 154px 14px var(--ui-row-x);
    min-height: 76px;
  }
  .row h3 {
    -webkit-line-clamp: 1;
  }
  .row > div:first-child,
  .meter {
    grid-column: auto;
    padding-right: 0;
  }
  .rates {
    display: grid;
    gap: 4px;
  }
  .expand {
    justify-self: end;
  }
  .control {
    top: 20px;
    right: 12px;
    width: 130px;
  }
  .control span {
    position: static;
    width: auto;
    height: auto;
    clip-path: none;
  }
}
</style>
