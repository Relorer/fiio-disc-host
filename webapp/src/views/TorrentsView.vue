<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import { locale, t, type MessageKey } from '../i18n'
import { formatBytes } from '../domain/device'
import { torrentRequest, totals, type TorrentJob } from '../stores/torrents'

const bytes = (v: number) => formatBytes(v, locale.value)
const jobs = ref<TorrentJob[]>([])
const rows = computed(() => jobs.value.map((j) => ({ ...j, ...totals(j.Files) })).sort((a, b) => b.Added - a.Added))
const powered = ref<boolean>()
const low = ref(false)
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
const draft = ref<TorrentJob>()
const selected = computed(() => totals(draft.value?.Files ?? []).size)
const dir = ref('/')
const folders = ref<string[]>([])
const busy = ref(false)
const error = ref<MessageKey>()
const offline = ref(false)
const picker = ref<HTMLInputElement>()
let data = ''
let timer: number
let reading = false
async function refresh() {
  if (reading || busy.value) return
  reading = true
  try {
    const result = await torrentRequest<{
      jobs: TorrentJob[]
      powered: boolean
      low: boolean
      remaining: number
      downKiB: number
      upKiB: number
    }>('list')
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
    offline.value = true
  } finally {
    reading = false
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
function eta(seconds: number) {
  const minutes = Math.ceil(seconds / 60)
  return [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, '0')).join(':')
}
function choose(file?: File) {
  if (!file || !picker.value) return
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
    draft.value = preview
  })
}
function cancel() {
  draft.value = undefined
  data = ''
}
function add() {
  void run(async () => {
    await torrentRequest('add', {
      Data: data,
      Dir: dir.value,
      Selected: draft.value?.Files.flatMap((f, i) => (f.Wanted ? [i] : [])),
    })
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
  <ViewHeading eyebrow="BitTorrent" :title="t('torrents')" />
  <div class="grid min-w-0 gap-16" @dragover.prevent @drop.prevent="choose($event.dataTransfer?.files[0])">
    <div class="flex flex-wrap items-center gap-12">
      <input
        ref="picker"
        hidden
        type="file"
        accept=".torrent,application/x-bittorrent"
        @change="choose(picker?.files?.[0])"
      />
      <UiPillButton icon="download" :disabled="busy" @click="picker?.click()">{{ t('bt_choose') }}</UiPillButton>
      <UiPillButton
        :variant="remaining ? 'primary' : 'secondary'"
        :aria-expanded="showLimit"
        @click="showLimit = !showLimit"
        >{{ t('bt_speed')
        }}<span v-if="remaining"> · {{ Math.ceil(remaining / 60) }} {{ t('bt_min') }}</span></UiPillButton
      >
      <span v-if="powered !== undefined && !offline && !low" class="text-footnote text-secondary">{{
        t(powered ? 'bt_power' : 'bt_battery')
      }}</span>
    </div>
    <p v-if="low && !offline" role="status">{{ t('bt_guard') }}</p>
    <div v-if="remaining && !offline" class="flex flex-wrap items-center gap-12 text-footnote">
      <span>↓ {{ activeDown }} {{ t('bt_unit') }} · ↑ {{ activeUp }} {{ t('bt_unit') }}</span>
      <UiPillButton variant="secondary" :disabled="busy" @click="limit(0)">{{ t('bt_clear_cap') }}</UiPillButton>
    </div>
    <section v-if="showLimit" class="grid gap-12 rounded-12 border border-line bg-raised p-16">
      <div class="flex flex-wrap gap-12">
        <label class="grid gap-6"
          >{{ t('bt_down_cap')
          }}<input
            v-model.number="down"
            type="number"
            min="1"
            max="1048576"
            class="w-140 rounded-10 border border-line bg-raised p-10"
        /></label>
        <label class="grid gap-6"
          >{{ t('bt_up_cap')
          }}<input
            v-model.number="up"
            type="number"
            min="1"
            max="1048576"
            class="w-140 rounded-10 border border-line bg-raised p-10"
        /></label>
      </div>
      <p class="text-footnote text-secondary">{{ t('bt_cap_note') }}</p>
      <div class="flex flex-wrap gap-10">
        <UiPillButton v-for="m in [15, 30, 60]" :key="m" :disabled="busy || !validSpeed" @click="limit(m)"
          >{{ m }} {{ t('bt_min') }}</UiPillButton
        >
      </div>
    </section>
    <p v-if="offline || error" role="alert">{{ t(error ?? 'bt_offline') }}</p>
    <section v-if="draft" class="grid min-w-0 gap-12 rounded-12 border border-line bg-raised p-16">
      <strong class="break-all">{{ draft.Name }}</strong>
      <label class="grid min-w-0 gap-6"
        >{{ t('bt_dir') }}
        <select class="w-full rounded-10 border border-line bg-raised p-10" :disabled="busy" @change="navigate">
          <option value="">{{ dir }}</option>
          <option v-if="dir !== '/'" :value="dir.slice(0, dir.lastIndexOf('/')) || '/'">..</option>
          <option v-for="name in folders" :key="name" :value="(dir === '/' ? '' : dir) + '/' + name">{{ name }}</option>
        </select></label
      >
      <label
        ><input
          type="checkbox"
          :checked="draft.Files.every((f) => f.Wanted)"
          @change="draft.Files.forEach((f) => (f.Wanted = ($event.target as HTMLInputElement).checked))"
        />
        {{ t('bt_all') }} · {{ bytes(totals(draft.Files).total) }}</label
      >
      <div class="file-list">
        <label v-for="f in draft.Files" :key="f.Name" class="flex items-center gap-10 py-6">
          <input v-model="f.Wanted" type="checkbox" /><span class="flex-1 break-all">{{ f.Name }}</span
          >{{ bytes(f.Size) }}</label
        >
      </div>
      <div class="flex flex-wrap items-center gap-10">
        <UiPillButton :disabled="busy || !selected" @click="add"
          >{{ t('bt_start') }} · {{ bytes(selected) }}</UiPillButton
        >
        <UiPillButton variant="secondary" :disabled="busy" @click="cancel">{{ t('bt_cancel') }}</UiPillButton>
      </div>
    </section>
    <p v-if="!rows.length && !draft && !offline && powered !== undefined" class="text-secondary">{{ t('bt_empty') }}</p>
    <article v-for="j in rows" :key="j.ID" class="grid min-w-0 gap-10 rounded-12 border border-line bg-raised p-16">
      <div class="flex flex-wrap items-center justify-between gap-10">
        <strong class="break-all">{{ j.Name }}</strong>
        <span>{{ t(`bt_${j.Status}` as MessageKey) }} · {{ j.percent }}%</span>
      </div>
      <progress class="w-full" :value="j.done" :max="j.size || 1" />
      <div class="flex flex-wrap justify-between gap-10 text-footnote">
        <span>{{ t('bt_selected') }} · {{ bytes(j.done) }} / {{ bytes(j.size) }}</span>
        <span v-if="j.Down > 0 && j.done < j.size">{{ t('bt_eta') }} · {{ eta((j.size - j.done) / j.Down) }}</span>
        <span>{{ t('bt_total') }} · {{ bytes(j.total) }}</span>
        <span>↓ {{ bytes(j.Down) }}{{ t('bt_second') }} · ↑ {{ bytes(j.Up) }}{{ t('bt_second') }}</span>
      </div>
      <div class="flex flex-wrap gap-12 text-footnote text-secondary">
        <span>{{ t('bt_received') }} · {{ bytes(j.Received) }}</span
        ><span>{{ t('bt_sent') }} · {{ bytes(j.Sent) }}</span> <span>{{ t('bt_peers') }} · {{ j.Peers }}</span
        ><span>{{ t('bt_ratio') }} · {{ j.Received ? (j.Sent / j.Received).toFixed(2) : '—' }}</span>
        <span>{{ t('bt_seeds') }} · {{ j.Seeds }}</span>
      </div>
      <div class="text-footnote break-all text-secondary">
        {{ t('bt_added') }} · {{ new Date(j.Added * 1000).toLocaleString(locale) }} · /{{ j.Dir === '.' ? '' : j.Dir }}
      </div>
      <details>
        <summary class="cursor-pointer">{{ t('bt_files') }} ({{ j.Files.length }})</summary>
        <div class="file-list">
          <div v-for="f in j.Files" :key="f.Name" class="flex flex-wrap justify-between gap-6 py-6 text-footnote">
            <span class="break-all">{{ f.Name }}</span
            ><span>{{ f.Wanted ? bytes(f.Done) : t('bt_skip') }} / {{ bytes(f.Size) }}</span>
          </div>
        </div>
      </details>
      <div class="flex flex-wrap gap-10">
        <UiPillButton
          v-if="j.Status === 'paused' || j.Status === 'error'"
          icon="play"
          :disabled="busy || low"
          @click="change(j, 'resume')"
          >{{ t('bt_resume') }}</UiPillButton
        >
        <UiPillButton v-else variant="secondary" icon="pause" :disabled="busy" @click="change(j, 'pause')">{{
          t('bt_pause')
        }}</UiPillButton>
        <UiPillButton variant="secondary" :disabled="busy" @click="change(j, 'remove')">{{
          t('bt_remove')
        }}</UiPillButton>
      </div>
    </article>
  </div>
</template>
<style scoped>
.file-list {
  max-height: 40vh;
  overflow: auto;
}
progress {
  height: 6px;
  accent-color: var(--color-ink);
}
</style>
