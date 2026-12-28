<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import TorrentRow from './TorrentRow.vue'
import UiFilter from '../ui/UiFilter.vue'
import UiDialog from '../ui/UiDialog.vue'
import UiIcon from '../ui/UiIcon.vue'
import UiTextField from '../ui/UiTextField.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import { locale, t, type MessageKey } from '../i18n'
import { formatBytes } from '../domain/device'
import { torrentRequest, totals, type TorrentFile, type TorrentJob } from '../stores/torrents'

const props = defineProps<{ overview: boolean }>()
const bytes = (v: number) => formatBytes(v, locale.value)
const jobs = ref<TorrentJob[]>([])
const rows = computed(() =>
  jobs.value
    .map((j) => ({ ...j, ...totals(j.Files) }))
    .sort((a, b) => (b.Priority ?? 0) - (a.Priority ?? 0) || a.Added - b.Added || a.ID.localeCompare(b.ID)),
)
const filter = ref('queue')
const search = ref('')
const dragging = ref(false)
function resetFilters() {
  filter.value = 'queue'
  search.value = ''
}
function statusGroup(job: TorrentJob) {
  if (job.Status === 'queued') return 'queued'
  if (job.Status === 'error') return 'errors'
  if (job.Status === 'auto' || job.Status === 'seeding') return 'completed'
  return ['paused', 'low'].includes(job.Status) ? 'stopped' : 'active'
}
const filters = computed(() =>
  (['queue', 'active', 'queued', 'stopped', 'completed', 'errors'] as const)
    .filter((v) => v !== 'queued' || filter.value === v || jobs.value.some((j) => j.Status === 'queued'))
    .map((value) => ({
      value,
      text:
        t(`bt_${value}`) +
        ' · ' +
        String(value === 'queue' ? rows.value.length : rows.value.filter((j) => statusGroup(j) === value).length),
    })),
)
const visible = computed(() => {
  if (props.overview) return rows.value
  const term = search.value.trim().toLowerCase()
  return rows.value.filter(
    (j) => (filter.value === 'queue' || statusGroup(j) === filter.value) && j.Name.toLowerCase().includes(term),
  )
})
function rate(key: 'Down' | 'Up') {
  return bytes(jobs.value.reduce((sum, j) => sum + j[key], 0)) + t('bt_second')
}
const powered = ref<boolean>()
const low = ref(false)
const slots = ref<number>()
function setSlots(event: Event) {
  const input = event.target as HTMLSelectElement
  const MaxActive = Number(input.value)
  input.value = String(slots.value)
  void run(async () => {
    await torrentRequest('slots', { MaxActive })
    slots.value = MaxActive
  })
}
const showLimit = ref(false)
const down = ref(512)
const up = ref(128)
const remaining = ref(0)
const activeDown = ref(0)
const activeUp = ref(0)
const validSpeed = computed(() => [down.value, up.value].every((v) => Number.isInteger(v) && v >= 1 && v <= 1048576))
function limit(minutes: number) {
  void run(async () => {
    await torrentRequest('limit', {
      Minutes: minutes,
      DownKiB: minutes ? down.value : 0,
      UpKiB: minutes ? up.value : 0,
    })
    showLimit.value = false
  })
}
const editing = ref(false)
function editJob(job: TorrentJob) {
  editing.value = true
  query.value = ''
  error.value = undefined
  draft.value = {
    ...job,
    Priority: job.Priority ?? 0,
    Sequential: job.Sequential ?? false,
    Files: job.Files.map((f) => ({ ...f })),
  }
}
const draft = ref<TorrentJob>()
const selected = computed(() => totals(draft.value?.Files ?? []).size)
const query = ref('')
const matches = computed(() => {
  const term = query.value.trim().toLowerCase()
  return draft.value?.Files.filter((f) => f.Name.toLowerCase().includes(term)) ?? []
})
const groups = computed(() => {
  const folders = new Map<string, TorrentFile[]>()
  for (const file of matches.value) {
    const folder = file.Name.slice(0, file.Name.lastIndexOf('/') + 1)
    const items = folders.get(folder)
    if (items) items.push(file)
    else folders.set(folder, [file])
  }
  return Array.from(folders, ([folder, files]) => ({ folder, files, checked: files.filter((f) => f.Wanted).length }))
})
const checked = computed(() => matches.value.filter((f) => f.Wanted).length)
const count = computed(() => draft.value?.Files.filter((f) => f.Wanted).length)
function toggleFiles(event: Event, files: TorrentFile[]) {
  const wanted = (event.target as HTMLInputElement).checked
  files.forEach((f) => (f.Wanted = wanted))
}
const dir = ref('/')
const folders = ref<string[]>([])
const busy = ref(false)
const error = ref<MessageKey>()
const offline = ref(false)
const picker = ref<HTMLInputElement>()
let data = ''
let timer: number
let reading = false
let revision = 0
async function refresh() {
  if (reading || busy.value) return
  const version = revision
  reading = true
  try {
    const result = await torrentRequest<{
      maxActive?: number
      jobs: TorrentJob[]
      powered: boolean
      low: boolean
      remaining: number
      downKiB: number
      upKiB: number
    }>('list')
    if (version !== revision) return
    slots.value = result.maxActive
    jobs.value = result.jobs
    powered.value = result.powered
    low.value = result.low
    remaining.value = result.remaining
    activeDown.value = result.downKiB
    activeUp.value = result.upKiB
    if (!showLimit.value && result.downKiB) {
      down.value = result.downKiB
      up.value = result.upKiB
    }
    offline.value = false
  } catch {
    if (version === revision) offline.value = true
  } finally {
    reading = false
    if (version !== revision) void refresh()
  }
}
onMounted(() => {
  void refresh()
  timer = window.setInterval(() => {
    if (!document.hidden) void refresh()
  }, 3000)
})
onUnmounted(() => clearInterval(timer))

async function run(action: () => Promise<void>) {
  if (busy.value) return
  revision++
  busy.value = true
  error.value = undefined
  try {
    await action()
  } catch (e) {
    const code = e instanceof Error ? e.message : ''
    error.value = ['invalid', 'exists', 'limit', 'duplicate', 'disk'].includes(code)
      ? (('bt_' + code) as MessageKey)
      : 'bt_offline'
  } finally {
    busy.value = false
    void refresh()
  }
}
async function browse(path: string) {
  const names = await torrentRequest<string[]>('dirs', { Dir: path })
  folders.value = names
  dir.value = path
}
function leaveDropZone(event: DragEvent) {
  const zone = event.currentTarget as HTMLElement
  if (!(event.relatedTarget instanceof Node && zone.contains(event.relatedTarget))) dragging.value = false
}
function dropFile(event: DragEvent) {
  dragging.value = false
  choose(event.dataTransfer?.files[0])
}
function choose(file?: File) {
  if (!file || !picker.value || draft.value) return
  editing.value = false
  picker.value.value = ''
  void run(async () => {
    draft.value = undefined
    if (file.size > 2 * 1024 * 1024) throw new Error('invalid')
    const raw = new Uint8Array(await file.arrayBuffer())
    let binary = ''
    for (let i = 0; i < raw.length; i += 16384) binary += String.fromCharCode(...raw.subarray(i, i + 16384))
    data = btoa(binary)
    const preview = await torrentRequest<TorrentJob>('preview', { Data: data })
    preview.Files.forEach((f) => (f.Wanted = true))
    await browse('/')
    query.value = ''
    draft.value = { ...preview, Priority: 0, Sequential: false }
  })
}
function cancel() {
  if (busy.value) return
  error.value = undefined
  draft.value = undefined
  data = ''
}
function add() {
  void run(async () => {
    await torrentRequest(editing.value ? 'update' : 'add', {
      ...(editing.value ? { ID: draft.value?.ID } : { Data: data, Dir: dir.value }),
      Priority: draft.value?.Priority,
      Sequential: draft.value?.Sequential,
      Selected: draft.value?.Files.flatMap((f, i) => (f.Wanted ? [i] : [])),
    })
    if (!editing.value) resetFilters()
    draft.value = undefined
    data = ''
  })
}
function change(job: TorrentJob, op: string) {
  if (op === 'remove' && !window.confirm(job.Name + '\n' + t('bt_confirm'))) return
  void run(async () => {
    await torrentRequest(op, { ID: job.ID })
  })
}
function navigate(event: Event) {
  const select = event.target as HTMLSelectElement
  const path = select.value
  select.selectedIndex = 0
  if (path) void run(() => browse(path))
}
</script>
<template>
  <section
    class="relative grid min-w-0 gap-14"
    @dragover.prevent="dragging = true"
    @dragleave="leaveDropZone"
    @drop.prevent="dropFile"
  >
    <div
      v-if="dragging"
      class="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-18 border-2 border-dashed border-secondary bg-paper/95 p-16 text-center font-medium"
    >
      {{ t('bt_drop_here') }}
    </div>
    <div class="ui-section-head">
      <h2 class="flex items-center gap-8 text-title2 font-semibold" :class="{ 'phone:sr-only': !overview }">
        <RouterLink v-if="overview" to="/torrents" class="inline-flex items-center gap-6 hover:underline"
          >{{ t('torrents') }}<UiIcon name="arrow" class="size-16"
        /></RouterLink>
        <template v-else>{{ t('torrents') }}</template>
        <span v-if="powered !== undefined && !offline" class="text-footnote font-normal text-muted tabular-nums">{{
          rows.length
        }}</span>
      </h2>
      <div class="flex items-center gap-8 phone:w-full phone:justify-between">
        <input
          ref="picker"
          hidden
          type="file"
          accept=".torrent,application/x-bittorrent"
          @change="choose(picker?.files?.[0])"
        />
        <button
          class="inline-flex min-h-(--ui-control) min-w-(--ui-control) items-center justify-center gap-7 rounded-full px-14 text-footnote font-medium hover:bg-hover phone:px-10"
          :class="remaining || showLimit ? 'bg-selected text-ink' : 'bg-soft text-secondary'"
          :aria-expanded="showLimit"
          :title="t('bt_speed')"
          @click="showLimit = !showLimit"
        >
          <UiIcon name="sliders" class="size-15" /><span class="phone:sr-only">{{ t('bt_speed') }}</span>
          <span v-if="remaining">{{ Math.ceil(remaining / 60) }} {{ t('bt_min') }}</span>
        </button>
        <UiPillButton
          icon="download"
          :disabled="busy"
          class="phone:flex-1 phone:px-14 phone:text-footnote"
          @click="picker?.click()"
          >{{ t('bt_add') }}</UiPillButton
        >
      </div>
    </div>
    <div
      v-if="!offline && powered !== undefined"
      class="flex flex-wrap items-center gap-x-20 gap-y-10 rounded-18 bg-soft px-18 py-14 phone:px-12"
    >
      <div
        v-if="rows.length"
        class="flex flex-wrap items-center gap-x-24 gap-y-8 tabular-nums"
        role="group"
        :aria-label="t('bt_rates')"
      >
        <div v-for="direction in ['Down', 'Up'] as const" :key="direction" class="flex items-center gap-9">
          <span class="grid size-32 shrink-0 place-items-center rounded-full bg-surface text-secondary"
            ><UiIcon name="arrow" :class="direction === 'Down' ? 'rotate-90' : '-rotate-90'" class="size-16"
          /></span>
          <div>
            <p class="text-caption text-muted">{{ t(direction === 'Down' ? 'bt_down' : 'bt_up') }}</p>
            <p class="text-footnote font-semibold">{{ rate(direction) }}</p>
          </div>
        </div>
      </div>
      <label
        v-if="!overview"
        class="flex items-center gap-8 text-footnote text-secondary"
        :title="t(slots ? 'bt_slots_hint' : 'bt_upgrade')"
      >
        {{ t('bt_slots') }}
        <select :value="slots ?? 8" :disabled="busy || !slots" class="ui-field disabled:opacity-50" @change="setSlots">
          <option v-for="n in 8" :key="n" :value="n">{{ n }}</option>
        </select>
      </label>
      <p
        class="flex max-w-420 items-center gap-8 text-caption leading-relaxed text-secondary"
        :class="{ 'ml-auto phone:ml-0': rows.length }"
        :role="low ? 'status' : undefined"
      >
        <UiIcon name="device" class="size-16" :class="{ 'text-accent': low }" />{{
          t(low ? 'bt_guard' : powered ? 'bt_power' : 'bt_battery')
        }}
      </p>
    </div>
    <div v-if="remaining && !offline" class="flex flex-wrap items-center gap-12 text-footnote">
      <span>↓ {{ activeDown }} {{ t('bt_unit') }} · ↑ {{ activeUp }} {{ t('bt_unit') }}</span>
      <UiPillButton variant="secondary" :disabled="busy" @click="limit(0)">{{ t('bt_clear_cap') }}</UiPillButton>
    </div>
    <section v-if="showLimit" class="grid gap-12 rounded-18 border border-line bg-surface p-16">
      <div class="grid max-w-440 grid-cols-2 gap-12">
        <label class="grid min-w-0 flex-1 gap-6 text-footnote"
          >{{ t('bt_down_cap')
          }}<input v-model.number="down" type="number" min="1" max="1048576" class="ui-field w-full min-w-0"
        /></label>
        <label class="grid min-w-0 flex-1 gap-6 text-footnote"
          >{{ t('bt_up_cap')
          }}<input v-model.number="up" type="number" min="1" max="1048576" class="ui-field w-full min-w-0"
        /></label>
      </div>
      <p class="text-footnote text-secondary">{{ t('bt_cap_note') }}</p>
      <div class="flex flex-wrap gap-10">
        <UiPillButton
          v-for="m in [15, 30, 60]"
          :key="m"
          class="phone:px-12"
          :disabled="busy || !validSpeed"
          @click="limit(m)"
          >{{ m }} {{ t('bt_min') }}</UiPillButton
        >
      </div>
    </section>

    <p v-if="(offline || error) && !draft" role="alert" class="rounded-12 bg-soft p-14 text-footnote text-accent">
      {{ t(error ?? 'bt_offline') }}
    </p>
    <template v-if="rows.length">
      <div v-if="!overview" class="flex flex-wrap items-center justify-between gap-10 phone:flex-nowrap">
        <UiFilter v-model="filter" class="phone:max-w-[43%]" :options="filters" :label="t('torrents')" />
        <UiTextField
          v-model="search"
          variant="search"
          :label="t('bt_find')"
          class="max-w-300 min-w-0 flex-1 basis-180 phone:max-w-full phone:basis-0"
        />
      </div>
      <div v-if="!visible.length" class="grid justify-items-center gap-12 py-32 text-muted">
        <p>{{ t('bt_none') }}</p>
        <UiPillButton variant="secondary" @click="resetFilters">{{ t('bt_reset') }}</UiPillButton>
      </div>
      <div v-else class="min-w-0">
        <TorrentRow
          v-for="job in visible"
          :key="job.ID"
          :job="job"
          :busy="busy"
          :low="low"
          @edit="editJob(job)"
          @change="change(job, $event)"
        />
      </div>
    </template>
    <button
      v-else-if="!offline && powered !== undefined"
      class="flex flex-col items-center justify-center gap-8 rounded-18 border border-dashed border-line px-16 hover:bg-soft"
      :class="overview ? 'py-20' : 'py-48'"
      :disabled="busy"
      @click="picker?.click()"
    >
      <span v-if="!overview" class="mb-6 grid size-54 place-items-center rounded-18 bg-soft text-secondary"
        ><UiIcon name="folder" class="size-26"
      /></span>
      <strong>{{ t('bt_empty') }}</strong
      ><span class="text-footnote text-muted">{{ t('bt_drop_here') }}</span>
    </button>
    <UiDialog
      :open="!!draft"
      size="xl"
      :eyebrow="t(editing ? 'bt_edit' : 'bt_add')"
      :close-label="t('close')"
      @cancel.prevent="cancel"
      @close="cancel"
    >
      <section v-if="draft" class="grid min-w-0 gap-14">
        <h2 class="mb-4 line-clamp-2 text-title2 font-semibold wrap-anywhere" :title="draft.Name">{{ draft.Name }}</h2>
        <label v-if="!editing" class="grid min-w-0 gap-6 text-footnote text-secondary"
          >{{ t('bt_dir') }}
          <select class="ui-field w-full min-w-0" :disabled="busy" @change="navigate">
            <option value="">{{ dir }}</option>
            <option v-if="dir !== '/'" :value="dir.slice(0, dir.lastIndexOf('/')) || '/'">..</option>
            <option v-for="name in folders" :key="name" :value="(dir === '/' ? '' : dir) + '/' + name">
              {{ name }}
            </option>
          </select></label
        >

        <div
          v-if="slots || editing"
          class="flex flex-wrap items-center justify-between gap-10 rounded-12 bg-soft px-12 py-10 text-footnote"
        >
          <label class="flex items-center gap-10"
            >{{ t('bt_priority') }}
            <select v-model="draft.Priority" :disabled="busy || !slots" class="ui-field">
              <option :value="1">{{ t('bt_high_priority') }}</option>
              <option :value="0">{{ t('bt_normal_priority') }}</option>
              <option :value="-1">{{ t('bt_low_priority') }}</option>
            </select>
          </label>
          <label class="flex items-center gap-8"
            ><input
              v-model="draft.Sequential"
              type="checkbox"
              class="size-18 shrink-0 accent-strong"
              :disabled="busy || !slots"
            />{{ t('bt_sequential') }}</label
          >
          <p class="w-full text-caption text-secondary">{{ t(slots ? 'bt_slots_hint' : 'bt_upgrade') }}</p>
        </div>
        <p v-if="editing && slots" class="text-caption text-secondary">{{ t('bt_keep_files') }}</p>
        <UiTextField v-model="query" variant="search" :label="t('bt_search')" class="min-w-0" />
        <div class="min-w-0 overflow-hidden rounded-12 border border-line bg-surface text-footnote">
          <label class="file-row rounded-t-12 bg-soft font-semibold">
            <input
              type="checkbox"
              :disabled="busy || (editing && !slots) || !matches.length"
              :checked="!!matches.length && checked === matches.length"
              :indeterminate="checked > 0 && checked < matches.length"
              @change="toggleFiles($event, matches)"
            />
            <span>{{ t(query.trim() ? 'bt_matches' : 'bt_all') }} ({{ matches.length }})</span>
            <span>{{ bytes(totals(matches).total) }}</span>
          </label>
          <div class="file-list">
            <template v-for="group in groups" :key="group.folder">
              <label
                v-if="group.folder && group.files.length > 1"
                class="file-row cursor-pointer border-t border-line bg-soft/60 font-medium"
              >
                <input
                  type="checkbox"
                  :checked="group.checked === group.files.length"
                  :indeterminate="group.checked > 0 && group.checked < group.files.length"
                  :disabled="busy || (editing && !slots)"
                  @change="toggleFiles($event, group.files)"
                />
                <span class="flex min-w-0 items-center gap-6"
                  ><UiIcon name="folder" class="size-15 text-muted" /><span class="truncate" :title="group.folder">{{
                    group.folder
                  }}</span></span
                >
                <span class="text-caption text-muted">{{ group.checked }} / {{ group.files.length }}</span>
              </label>
              <label
                v-for="f in group.files"
                :key="f.Name"
                class="file-row cursor-pointer border-t border-line hover:bg-hover"
                :class="{ nested: group.folder && group.files.length > 1 }"
              >
                <input v-model="f.Wanted" :disabled="busy || (editing && !slots)" type="checkbox" />
                <span class="line-clamp-2 wrap-anywhere" :title="f.Name" :class="{ 'text-muted': !f.Wanted }">{{
                  group.files.length > 1 ? f.Name.slice(group.folder.length) : f.Name
                }}</span>
                <span class="text-caption text-secondary">{{ bytes(f.Size) }}</span>
              </label>
            </template>
            <p v-if="!matches.length" class="p-16 text-center text-muted">{{ t('bt_none') }}</p>
          </div>
        </div>
        <p v-if="error" role="alert">{{ t(error) }}</p>
        <div class="flex flex-wrap items-center justify-between gap-10">
          <span class="text-footnote text-secondary" aria-live="polite"
            >{{ t('bt_selected') }} · {{ count }} / {{ draft.Files.length }} · {{ bytes(selected) }}</span
          >
          <div class="flex flex-wrap gap-8 phone:[&>button]:px-12">
            <UiPillButton variant="secondary" :disabled="busy" @click="cancel">{{ t('bt_cancel') }}</UiPillButton>
            <UiPillButton
              :icon="editing ? 'check' : 'download'"
              :disabled="busy || !selected || (editing && !slots)"
              @click="add"
              >{{ t(editing ? 'save' : 'bt_start') }}</UiPillButton
            >
          </div>
        </div>
      </section></UiDialog
    >
  </section>
</template>
<style scoped>
.file-list {
  max-height: clamp(120px, calc(100dvh - 508px), 420px);
  overflow: auto;
  overscroll-behavior: contain;
}
.file-row {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) fit-content(36%);
  gap: 10px;
  align-items: center;
  padding: 10px 12px;
  min-height: 44px;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.file-row input {
  width: 18px;
  height: 18px;
  margin: 0;
  accent-color: var(--color-strong);
  outline-offset: 2px;
}

.file-row.nested {
  padding-left: 32px;
}
.file-row input {
  cursor: pointer;
}
</style>
