<script setup lang="ts">
/**
 * Host media settings: podcast genre/folder rules, movie & series folders,
 * default import folders, and automatic saving of found online lyrics/covers.
 * Includes a visual SD-card folder picker with new-folder creation.
 */
import { ref, watch } from 'vue'
import FolderPickerDialog from './FolderPickerDialog.vue'
import { hostState, updateHostSettings } from '../stores/hostState'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'

const podcastGenres = ref(hostState.settings.podcastGenres.join(', '))
const podcastFolders = ref(hostState.settings.podcastFolders.join(', '))
const movieFolders = ref(hostState.settings.movieFolders.join(', '))
const seriesFolders = ref(hostState.settings.seriesFolders.join(', '))
const musicImportFolder = ref(hostState.settings.musicImportFolder)
const podcastImportFolder = ref(hostState.settings.podcastImportFolder)
const movieImportFolder = ref(hostState.settings.movieImportFolder)
const seriesImportFolder = ref(hostState.settings.seriesImportFolder)
const autoSaveOnlineMedia = ref(hostState.settings.autoSaveOnlineMedia)
const savedNote = ref('')

type PickerField =
  | 'podcastFolders'
  | 'movieFolders'
  | 'seriesFolders'
  | 'musicImportFolder'
  | 'podcastImportFolder'
  | 'movieImportFolder'
  | 'seriesImportFolder'

const pickerOpen = ref(false)
const pickerField = ref<PickerField>('podcastImportFolder')
const pickerInitial = ref('/')
const pickerTitle = ref('Choose folder')

function openPicker(field: PickerField, title: string, initial: string): void {
  pickerField.value = field
  pickerTitle.value = title
  pickerInitial.value = initial.split(',')[0]?.trim() || '/'
  pickerOpen.value = true
}

function onPicked(path: string): void {
  const f = pickerField.value
  if (f === 'podcastFolders') podcastFolders.value = path
  else if (f === 'movieFolders') movieFolders.value = path
  else if (f === 'seriesFolders') seriesFolders.value = path
  else if (f === 'musicImportFolder') musicImportFolder.value = path
  else if (f === 'podcastImportFolder') podcastImportFolder.value = path
  else if (f === 'movieImportFolder') movieImportFolder.value = path
  else if (f === 'seriesImportFolder') seriesImportFolder.value = path
}

watch(
  () => hostState.loaded,
  () => {
    podcastGenres.value = hostState.settings.podcastGenres.join(', ')
    podcastFolders.value = hostState.settings.podcastFolders.join(', ')
    movieFolders.value = hostState.settings.movieFolders.join(', ')
    seriesFolders.value = hostState.settings.seriesFolders.join(', ')
    musicImportFolder.value = hostState.settings.musicImportFolder
    podcastImportFolder.value = hostState.settings.podcastImportFolder
    movieImportFolder.value = hostState.settings.movieImportFolder
    seriesImportFolder.value = hostState.settings.seriesImportFolder
    autoSaveOnlineMedia.value = hostState.settings.autoSaveOnlineMedia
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
    podcastFolders: splitCsv(podcastFolders.value),
    movieFolders: splitCsv(movieFolders.value),
    seriesFolders: splitCsv(seriesFolders.value),
    musicImportFolder: musicImportFolder.value,
    podcastImportFolder: podcastImportFolder.value,
    movieImportFolder: movieImportFolder.value,
    seriesImportFolder: seriesImportFolder.value,
    autoSaveOnlineMedia: autoSaveOnlineMedia.value,
  })
  savedNote.value = 'Saved to player'
  setTimeout(() => (savedNote.value = ''), 2500)
}
</script>

<template>
  <form class="grid max-w-720 gap-18" @submit.prevent="save">
    <div class="grid gap-14 rounded-12 border border-line bg-raised p-18">
      <h3 class="m-0 text-callout font-semibold">Podcast rules</h3>
      <p class="m-0 -mt-8 text-caption text-muted">
        Audio files matching these genres or inside these folders appear under Podcasts (grouped by album) and are
        excluded from Music sections and My Wave.
      </p>
      <label class="grid gap-6 text-footnote text-muted">
        Podcast genres (comma separated)
        <input
          v-model="podcastGenres"
          type="text"
          class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          placeholder="podcast, podcasts, подкаст"
        />
      </label>
      <label class="grid gap-6 text-footnote text-muted">
        Podcast folders (comma separated)
        <div class="flex gap-8">
          <input
            v-model="podcastFolders"
            type="text"
            class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
            placeholder="/Podcasts"
          />
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover"
            @click="openPicker('podcastFolders', 'Podcast folders', podcastFolders)"
          >
            <UiIcon name="folder" class="size-15" />
            <span>Browse</span>
          </button>
        </div>
      </label>
    </div>

    <div class="grid gap-14 rounded-12 border border-line bg-raised p-18">
      <h3 class="m-0 text-callout font-semibold">Video libraries</h3>
      <label class="grid gap-6 text-footnote text-muted">
        Movies folders (comma separated)
        <div class="flex gap-8">
          <input
            v-model="movieFolders"
            type="text"
            class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
            placeholder="/Movies"
          />
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover"
            @click="openPicker('movieFolders', 'Movies folder', movieFolders)"
          >
            <UiIcon name="folder" class="size-15" />
            <span>Browse</span>
          </button>
        </div>
      </label>
      <label class="grid gap-6 text-footnote text-muted">
        Series folders (comma separated)
        <div class="flex gap-8">
          <input
            v-model="seriesFolders"
            type="text"
            class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
            placeholder="/Series"
          />
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-6 rounded-8 border border-line bg-surface px-12 text-footnote text-ink hover:bg-hover"
            @click="openPicker('seriesFolders', 'Series folder', seriesFolders)"
          >
            <UiIcon name="folder" class="size-15" />
            <span>Browse</span>
          </button>
        </div>
      </label>
    </div>

    <div class="grid gap-14 rounded-12 border border-line bg-raised p-18">
      <h3 class="m-0 text-callout font-semibold">Import &amp; download destinations</h3>
      <div class="grid grid-cols-2 gap-12 phone:grid-cols-1">
        <label class="grid gap-6 text-footnote text-muted">
          Music folder
          <div class="flex gap-6">
            <input
              v-model="musicImportFolder"
              type="text"
              class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
            />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Music folder"
              @click="openPicker('musicImportFolder', 'Music import folder', musicImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Podcasts folder
          <div class="flex gap-6">
            <input
              v-model="podcastImportFolder"
              type="text"
              class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
            />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Podcasts folder"
              @click="openPicker('podcastImportFolder', 'Podcasts download folder', podcastImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Movies folder
          <div class="flex gap-6">
            <input
              v-model="movieImportFolder"
              type="text"
              class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
            />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Movies folder"
              @click="openPicker('movieImportFolder', 'Movies import folder', movieImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Series folder
          <div class="flex gap-6">
            <input
              v-model="seriesImportFolder"
              type="text"
              class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
            />
            <button
              type="button"
              class="grid w-38 shrink-0 place-items-center rounded-8 border border-line bg-surface text-ink hover:bg-hover"
              aria-label="Browse Series folder"
              @click="openPicker('seriesImportFolder', 'Series import folder', seriesImportFolder)"
            >
              <UiIcon name="folder" class="size-15" />
            </button>
          </div>
        </label>
      </div>
    </div>

    <div class="rounded-12 border border-line bg-raised p-18">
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
