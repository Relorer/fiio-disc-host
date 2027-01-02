<script setup lang="ts">
/**
 * Host media settings: podcast genre/folder rules, movie & series folders,
 * default import folders, and automatic saving of found online lyrics/covers.
 * Multi-folder rules use separate rows with Browse + Remove + Add buttons.
 */
import { computed, onMounted, ref, watch } from 'vue'
import FolderPickerDialog from './FolderPickerDialog.vue'
import { t } from '../i18n'
import { hostState, normalizeMirrorUrl, updateHostSettings } from '../stores/hostState'
import { probeInvidiousMirror, type MirrorProbeResult } from '../lib/invidious'
import {
  localAiApiSource,
  localAiAvailability,
  localAiDetail,
  localAiPref,
  localAiRawStatus,
  probeLocalAi,
  setLocalAiPref,
  triggerLocalAiDownload,
} from '../lib/localAi'
import { browserPlayback, setCrossfadeEnabled, setCrossfadeSeconds } from '../stores/browser'
import { generateAiTitlesForMixes } from '../stores/generatedMixes'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'

onMounted(() => void probeLocalAi())
const localAiChecked = computed({
  get: () => localAiPref.value === 'on' || (localAiPref.value === 'auto' && localAiAvailability.value === 'available'),
  set: (val: boolean) => {
    setLocalAiPref(val ? 'on' : 'off')
    if (val) void generateAiTitlesForMixes()
  },
})
const crossfadeOn = computed({
  get: () => browserPlayback.crossfadeEnabled,
  set: (val: boolean) => setCrossfadeEnabled(val),
})
const crossfadeSec = computed({
  get: () => browserPlayback.crossfadeSeconds,
  set: (val: number) => setCrossfadeSeconds(val),
})

const podcastGenres = ref(hostState.settings.podcastGenres.join(', '))
const podcastFolders = ref([...hostState.settings.podcastFolders])
const movieFolders = ref([...hostState.settings.movieFolders])
const seriesFolders = ref([...hostState.settings.seriesFolders])
const photoFolders = ref([...hostState.settings.photoFolders])
const bookFolders = ref([...hostState.settings.bookFolders])
const musicImportFolder = ref(hostState.settings.musicImportFolder)
const podcastImportFolder = ref(hostState.settings.podcastImportFolder)
const movieImportFolder = ref(hostState.settings.movieImportFolder)
const seriesImportFolder = ref(hostState.settings.seriesImportFolder)
const photoImportFolder = ref(hostState.settings.photoImportFolder)
const autoSaveOnlineMedia = ref(hostState.settings.autoSaveOnlineMedia)
const invidiousMirrors = ref([...hostState.settings.invidiousMirrors])
const invidiousQuality = ref<'m4a' | 'highest-wav'>(hostState.settings.invidiousQuality)
const mirrorProbe = ref<Record<string, MirrorProbeResult | 'testing'>>({})
const savedNote = ref('')
const youtubePageHttps = typeof location !== 'undefined' && location.protocol === 'https:'
const hasHttpMirror = computed(() => invidiousMirrors.value.some((mirror) => /^http:\/\//i.test(mirror.trim())))

function addMirrorRow(): void {
  invidiousMirrors.value.push('')
}

function removeMirrorRow(idx: number): void {
  invidiousMirrors.value.splice(idx, 1)
}

async function testMirror(idx: number): Promise<void> {
  const raw = invidiousMirrors.value[idx] ?? ''
  const key = String(idx)
  mirrorProbe.value = { ...mirrorProbe.value, [key]: 'testing' }
  const res = await probeInvidiousMirror(raw)
  mirrorProbe.value = { ...mirrorProbe.value, [key]: res }
}

type SingleField =
  'musicImportFolder' | 'podcastImportFolder' | 'movieImportFolder' | 'seriesImportFolder' | 'photoImportFolder'
type ListField = 'podcastFolders' | 'movieFolders' | 'seriesFolders' | 'photoFolders' | 'bookFolders'

const pickerOpen = ref(false)
const pickerTitle = ref('Choose folder')
const pickerInitial = ref('/')
let onPickerApply: ((path: string) => void) | null = null

function openSinglePicker(field: SingleField, title: string, initial: string): void {
  pickerTitle.value = title
  pickerInitial.value = initial || '/'
  onPickerApply = (path: string) => {
    if (field === 'musicImportFolder') musicImportFolder.value = path
    else if (field === 'podcastImportFolder') podcastImportFolder.value = path
    else if (field === 'movieImportFolder') movieImportFolder.value = path
    else if (field === 'seriesImportFolder') seriesImportFolder.value = path
    else photoImportFolder.value = path
  }
  pickerOpen.value = true
}

function listRef(field: ListField) {
  if (field === 'podcastFolders') return podcastFolders
  if (field === 'movieFolders') return movieFolders
  if (field === 'photoFolders') return photoFolders
  if (field === 'bookFolders') return bookFolders
  return seriesFolders
}

function openListPicker(field: ListField, idx: number, title: string): void {
  const arr = listRef(field)
  pickerTitle.value = title
  pickerInitial.value = arr.value[idx] || '/'
  onPickerApply = (path: string) => {
    arr.value[idx] = path
  }
  pickerOpen.value = true
}

function addFolderRow(field: ListField, title: string): void {
  const arr = listRef(field)
  pickerTitle.value = title
  pickerInitial.value = '/'
  onPickerApply = (path: string) => {
    if (!arr.value.includes(path)) arr.value.push(path)
  }
  pickerOpen.value = true
}

function removeFolderRow(field: ListField, idx: number): void {
  listRef(field).value.splice(idx, 1)
}

function onPicked(path: string): void {
  onPickerApply?.(path)
  onPickerApply = null
}

watch(
  () => hostState.loaded,
  () => {
    podcastGenres.value = hostState.settings.podcastGenres.join(', ')
    podcastFolders.value = [...hostState.settings.podcastFolders]
    movieFolders.value = [...hostState.settings.movieFolders]
    seriesFolders.value = [...hostState.settings.seriesFolders]
    photoFolders.value = [...hostState.settings.photoFolders]
    bookFolders.value = [...hostState.settings.bookFolders]
    musicImportFolder.value = hostState.settings.musicImportFolder
    podcastImportFolder.value = hostState.settings.podcastImportFolder
    movieImportFolder.value = hostState.settings.movieImportFolder
    seriesImportFolder.value = hostState.settings.seriesImportFolder
    photoImportFolder.value = hostState.settings.photoImportFolder
    autoSaveOnlineMedia.value = hostState.settings.autoSaveOnlineMedia
    invidiousMirrors.value = [...hostState.settings.invidiousMirrors]
    invidiousQuality.value = hostState.settings.invidiousQuality
  },
)

const splitCsv = (raw: string) =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

async function save(): Promise<void> {
  await updateHostSettings({
    podcastGenres: splitCsv(podcastGenres.value),
    podcastFolders: podcastFolders.value.map((s) => s.trim()).filter(Boolean),
    movieFolders: movieFolders.value.map((s) => s.trim()).filter(Boolean),
    seriesFolders: seriesFolders.value.map((s) => s.trim()).filter(Boolean),
    photoFolders: photoFolders.value.map((s) => s.trim()).filter(Boolean),
    bookFolders: bookFolders.value.map((s) => s.trim()).filter(Boolean),
    musicImportFolder: musicImportFolder.value,
    podcastImportFolder: podcastImportFolder.value,
    movieImportFolder: movieImportFolder.value,
    seriesImportFolder: seriesImportFolder.value,
    photoImportFolder: photoImportFolder.value,
    autoSaveOnlineMedia: autoSaveOnlineMedia.value,
    invidiousMirrors: invidiousMirrors.value.map(normalizeMirrorUrl).filter(Boolean),
    invidiousQuality: invidiousQuality.value,
  })
  savedNote.value = 'Saved to player'
  setTimeout(() => (savedNote.value = ''), 2500)
}
</script>

<template>
  <form class="grid max-w-720 gap-18" @submit.prevent="save">
    <div class="ui-panel grid gap-14">
      <h3 class="m-0 text-callout font-semibold">Podcast rules</h3>
      <p class="m-0 -mt-8 text-caption text-muted">
        Audio files matching these genres or inside these folders appear under Podcasts (grouped by album) and are
        excluded from Music sections and My Wave.
      </p>
      <label class="grid gap-6 text-footnote text-muted">
        Podcast genres (comma separated)
        <input v-model="podcastGenres" type="text" class="ui-field" placeholder="podcast, podcasts, подкаст" />
      </label>

      <div class="grid gap-8">
        <span class="text-footnote text-muted">Podcast folders</span>
        <div v-for="(_, idx) in podcastFolders" :key="idx" class="flex gap-8">
          <input v-model="podcastFolders[idx]" type="text" class="ui-field min-w-0 flex-1" placeholder="/Podcasts" />
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover"
            @click="openListPicker('podcastFolders', idx, 'Choose podcast folder')"
          >
            <UiIcon name="folder" class="size-15" />
            <span>Browse</span>
          </button>
          <button
            type="button"
            class="grid w-36 shrink-0 place-items-center rounded-8 border border-line bg-surface text-muted hover:bg-hover hover:text-accent"
            aria-label="Remove folder"
            @click="removeFolderRow('podcastFolders', idx)"
          >
            <UiIcon name="close" class="size-14" />
          </button>
        </div>
        <button type="button" class="ui-action w-fit" @click="addFolderRow('podcastFolders', 'Add podcast folder')">
          <span>+ Add folder</span>
        </button>
      </div>
    </div>

    <div class="ui-panel grid gap-14">
      <h3 class="m-0 text-callout font-semibold">Video libraries</h3>

      <div class="grid gap-8">
        <span class="text-footnote text-muted">Movies folders</span>
        <div v-for="(_, idx) in movieFolders" :key="idx" class="flex gap-8">
          <input v-model="movieFolders[idx]" type="text" class="ui-field min-w-0 flex-1" placeholder="/Movies" />
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover"
            @click="openListPicker('movieFolders', idx, 'Choose movies folder')"
          >
            <UiIcon name="folder" class="size-15" />
            <span>Browse</span>
          </button>
          <button
            type="button"
            class="grid w-36 shrink-0 place-items-center rounded-8 border border-line bg-surface text-muted hover:bg-hover hover:text-accent"
            aria-label="Remove folder"
            @click="removeFolderRow('movieFolders', idx)"
          >
            <UiIcon name="close" class="size-14" />
          </button>
        </div>
        <button type="button" class="ui-action w-fit" @click="addFolderRow('movieFolders', 'Add movies folder')">
          <span>+ Add folder</span>
        </button>
      </div>

      <div class="grid gap-8">
        <span class="text-footnote text-muted">Series folders</span>
        <div v-for="(_, idx) in seriesFolders" :key="idx" class="flex gap-8">
          <input v-model="seriesFolders[idx]" type="text" class="ui-field min-w-0 flex-1" placeholder="/Series" />
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover"
            @click="openListPicker('seriesFolders', idx, 'Choose series folder')"
          >
            <UiIcon name="folder" class="size-15" />
            <span>Browse</span>
          </button>
          <button
            type="button"
            class="grid w-36 shrink-0 place-items-center rounded-8 border border-line bg-surface text-muted hover:bg-hover hover:text-accent"
            aria-label="Remove folder"
            @click="removeFolderRow('seriesFolders', idx)"
          >
            <UiIcon name="close" class="size-14" />
          </button>
        </div>
        <button type="button" class="ui-action w-fit" @click="addFolderRow('seriesFolders', 'Add series folder')">
          <span>+ Add folder</span>
        </button>
      </div>
    </div>

    <div class="ui-panel grid gap-14">
      <h3 class="m-0 text-callout font-semibold">{{ t('book_folders') }}</h3>
      <p class="m-0 -mt-8 text-caption text-muted">{{ t('book_folders_note') }}</p>
      <div class="grid gap-8">
        <div v-for="(_, idx) in bookFolders" :key="idx" class="flex gap-8">
          <input v-model="bookFolders[idx]" type="text" class="ui-field min-w-0 flex-1" placeholder="/Books" />
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover"
            @click="openListPicker('bookFolders', idx, t('books_choose_folder'))"
          >
            <UiIcon name="folder" class="size-15" />
            <span>{{ t('books_browse') }}</span>
          </button>
          <button
            type="button"
            class="grid w-36 shrink-0 place-items-center rounded-8 border border-line bg-surface text-muted hover:bg-hover hover:text-accent"
            :aria-label="t('books_remove_folder')"
            @click="removeFolderRow('bookFolders', idx)"
          >
            <UiIcon name="close" class="size-14" />
          </button>
        </div>
        <button type="button" class="ui-action w-fit" @click="addFolderRow('bookFolders', t('books_add_folder'))">
          <span>+ {{ t('books_add_folder') }}</span>
        </button>
      </div>
    </div>

    <div class="ui-panel grid gap-14">
      <h3 class="m-0 text-callout font-semibold">Import &amp; download destinations</h3>
      <div class="grid grid-cols-2 gap-12 phone:grid-cols-1">
        <label class="grid gap-6 text-footnote text-muted">
          Music folder
          <div class="flex gap-6">
            <input v-model="musicImportFolder" type="text" class="ui-field min-w-0 flex-1" />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Music folder"
              @click="openSinglePicker('musicImportFolder', 'Music import folder', musicImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Podcasts folder
          <div class="flex gap-6">
            <input v-model="podcastImportFolder" type="text" class="ui-field min-w-0 flex-1" />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Podcasts folder"
              @click="openSinglePicker('podcastImportFolder', 'Podcasts download folder', podcastImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Movies folder
          <div class="flex gap-6">
            <input v-model="movieImportFolder" type="text" class="ui-field min-w-0 flex-1" />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Movies folder"
              @click="openSinglePicker('movieImportFolder', 'Movies import folder', movieImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Series folder
          <div class="flex gap-6">
            <input v-model="seriesImportFolder" type="text" class="ui-field min-w-0 flex-1" />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Series folder"
              @click="openSinglePicker('seriesImportFolder', 'Series import folder', seriesImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Photos folder
          <div class="flex gap-6">
            <input v-model="photoImportFolder" type="text" class="ui-field min-w-0 flex-1" />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Photos folder"
              @click="openSinglePicker('photoImportFolder', 'Photos import folder', photoImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
      </div>
    </div>

    <div class="ui-panel">
      <label class="flex items-start gap-10 text-body text-ink">
        <input v-model="autoSaveOnlineMedia" type="checkbox" class="mt-4 accent-progress-fill" />
        <span>
          <strong>Save found lyrics &amp; covers to the card</strong>
          <small class="mt-2 block text-caption text-muted">
            When lyrics or artwork are found online and missing on the player, save <code>.lrc</code> and cover images
            next to the audio file (sidecar JPEG avoids rewriting large FLAC/MP3 files over Wi-Fi).
          </small>
        </span>
      </label>
    </div>

    <div class="ui-panel">
      <label class="flex items-start gap-10 text-body text-ink">
        <input v-model="crossfadeOn" type="checkbox" class="mt-4 accent-progress-fill" />
        <span class="min-w-0 flex-1">
          <strong>Smooth transitions between tracks (Crossfade)</strong>
          <small class="mt-2 block text-caption text-muted">
            Plays both tracks simultaneously with an equal-power dual-deck overlap (Apple Music / Metrolist-style).
          </small>
        </span>
      </label>
      <div v-if="crossfadeOn" class="mt-10 flex items-center gap-10 pl-24 text-footnote text-muted">
        <label for="crossfade-sec">Fade duration:</label>
        <select
          id="crossfade-sec"
          v-model.number="crossfadeSec"
          class="rounded-8 border border-line bg-surface px-10 py-4 text-footnote text-ink"
        >
          <option :value="2">2 sec</option>
          <option :value="3">3 sec</option>
          <option :value="4">4 sec</option>
          <option :value="6">6 sec</option>
          <option :value="8">8 sec</option>
        </select>
      </div>
    </div>

    <div class="ui-panel">
      <label class="flex items-start gap-10 text-body text-ink">
        <input
          v-model="localAiChecked"
          type="checkbox"
          :disabled="localAiAvailability === 'unavailable'"
          class="mt-4 accent-progress-fill disabled:opacity-40"
        />
        <span class="min-w-0 flex-1">
          <strong>Use Chrome local AI for playlist titles</strong>
          <span
            class="ml-8 inline-block rounded-full bg-soft px-8 py-1 text-[11px] font-medium"
            :class="
              localAiAvailability === 'available'
                ? 'text-green-500'
                : localAiAvailability === 'downloadable' || localAiAvailability === 'downloading'
                  ? 'text-amber-500'
                  : 'text-muted'
            "
          >
            {{
              localAiAvailability === 'available'
                ? 'Available (auto-on)'
                : localAiAvailability === 'downloadable'
                  ? 'Downloadable'
                  : localAiAvailability === 'downloading'
                    ? 'Downloading…'
                    : localAiAvailability === 'checking'
                      ? 'Checking…'
                      : 'Unavailable'
            }}
          </span>
          <small class="mt-4 block text-caption text-muted">
            API: <code>{{ localAiApiSource }}</code>
            <template v-if="localAiRawStatus">
              · status: <code>{{ localAiRawStatus }}</code></template
            >
            <template v-if="localAiDetail"> — {{ localAiDetail }}</template>
          </small>
          <div class="mt-8 flex flex-wrap items-center gap-8">
            <button
              type="button"
              class="rounded-full border border-line bg-soft px-12 py-4 text-caption text-ink hover:bg-hover"
              @click.prevent="probeLocalAi(true)"
            >
              Re-check status
            </button>
            <button
              v-if="localAiAvailability === 'downloadable'"
              type="button"
              class="rounded-full bg-accent px-12 py-4 text-caption font-medium text-white hover:opacity-90"
              @click.prevent="triggerLocalAiDownload()"
            >
              Download model in Chrome
            </button>
          </div>
          <details class="mt-10 text-caption text-muted">
            <summary class="cursor-pointer font-medium text-secondary">How to enable &amp; download in Chrome</summary>
            <ol class="mt-6 mb-0 list-decimal space-y-4 pl-18">
              <li>Use desktop Google Chrome 138+ over <code>https://</code> or <code>localhost</code>.</li>
              <li>
                Open <code>chrome://flags/#prompt-api-for-gemini-nano</code> and set it to <strong>Enabled</strong>.
              </li>
              <li>
                Open <code>chrome://flags/#optimization-guide-on-device-model</code> and set it to
                <strong>Enabled BypassPerfRequirement</strong>.
              </li>
              <li>
                Relaunch Chrome, then open <code>chrome://components</code> and update
                <strong>Optimization Guide On Device Model</strong>.
              </li>
              <li>
                Return here and click <strong>Re-check status</strong> (or <strong>Download model in Chrome</strong> if
                shown).
              </li>
            </ol>
          </details>
        </span>
      </label>
    </div>

    <div class="ui-panel grid gap-14">
      <h3 class="m-0 text-callout font-semibold">YouTube (Invidious)</h3>
      <p class="m-0 -mt-8 text-caption text-muted">
        {{ t('host_media_youtube_note') }}
      </p>
      <p class="m-0 text-caption text-muted">{{ t('host_media_mirrors_help') }}</p>
      <p class="m-0 text-caption text-muted">{{ t('host_media_mirrors_https') }}</p>
      <p v-if="youtubePageHttps && hasHttpMirror" role="alert" class="m-0 text-caption text-notice">
        {{ t('host_media_mirrors_http_blocked') }}
      </p>
      <div class="grid gap-8">
        <span class="text-footnote text-muted">Invidious mirrors (tried in order)</span>
        <div v-for="(_, idx) in invidiousMirrors" :key="idx" class="grid gap-4">
          <div class="flex gap-8">
            <input
              v-model="invidiousMirrors[idx]"
              type="url"
              class="ui-field min-w-0 flex-1"
              placeholder="http://192.168.1.158:3000"
            />
            <button
              type="button"
              class="shrink-0 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover disabled:opacity-50"
              :disabled="!invidiousMirrors[idx]?.trim() || mirrorProbe[String(idx)] === 'testing'"
              @click="testMirror(idx)"
            >
              {{ mirrorProbe[String(idx)] === 'testing' ? 'Testing…' : 'Test' }}
            </button>
            <button
              type="button"
              class="grid w-36 shrink-0 place-items-center rounded-8 border border-line bg-surface text-muted hover:bg-hover hover:text-accent"
              aria-label="Remove mirror"
              @click="removeMirrorRow(idx)"
            >
              <UiIcon name="close" class="size-14" />
            </button>
          </div>
          <span
            v-if="mirrorProbe[String(idx)] && mirrorProbe[String(idx)] !== 'testing'"
            class="text-caption"
            :class="(mirrorProbe[String(idx)] as MirrorProbeResult).ok ? 'text-green-500' : 'text-accent'"
          >
            <template v-if="(mirrorProbe[String(idx)] as MirrorProbeResult).ok">
              Online · {{ (mirrorProbe[String(idx)] as MirrorProbeResult).latencyMs }} ms
              <template v-if="(mirrorProbe[String(idx)] as MirrorProbeResult).version">
                · v{{ (mirrorProbe[String(idx)] as MirrorProbeResult).version }}
              </template>
            </template>
            <template v-else> Offline · {{ (mirrorProbe[String(idx)] as MirrorProbeResult).error }} </template>
          </span>
        </div>
        <button type="button" class="ui-action w-fit" @click="addMirrorRow">
          <span>+ Add mirror</span>
        </button>
      </div>
      <label class="grid max-w-360 gap-6 text-footnote text-muted">
        Download quality &amp; format
        <select v-model="invidiousQuality" class="ui-field">
          <option value="m4a">Best compatible (M4A / AAC)</option>
          <option value="highest-wav">Highest bitrate (convert to WAV in browser)</option>
        </select>
      </label>
    </div>

    <div class="flex items-center gap-12">
      <UiPillButton type="submit">Save settings</UiPillButton>
      <span v-if="savedNote" role="status" class="text-footnote text-muted">{{ savedNote }}</span>
    </div>
  </form>

  <FolderPickerDialog
    :open="pickerOpen"
    :initial-path="pickerInitial"
    :title="pickerTitle"
    @close="pickerOpen = false"
    @select="onPicked"
  />
</template>
