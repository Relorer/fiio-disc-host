<script setup lang="ts">
/**
 * Host media settings: podcast genre/folder rules, movie & series folders,
 * default import folders, and automatic saving of found online lyrics/covers.
 * Saved to the player's TF card via /api/host/state.
 */
import { ref, watch } from 'vue'
import { hostState, updateHostSettings } from '../stores/hostState'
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
        Audio files matching these genres or inside these folders appear under Podcasts (grouped by artist) and are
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
        <input
          v-model="podcastFolders"
          type="text"
          class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          placeholder="/Podcasts"
        />
      </label>
    </div>

    <div class="grid gap-14 rounded-12 border border-line bg-raised p-18">
      <h3 class="m-0 text-callout font-semibold">Video libraries</h3>
      <label class="grid gap-6 text-footnote text-muted">
        Movies folders (comma separated)
        <input
          v-model="movieFolders"
          type="text"
          class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          placeholder="/Movies"
        />
      </label>
      <label class="grid gap-6 text-footnote text-muted">
        Series folders (comma separated)
        <input
          v-model="seriesFolders"
          type="text"
          class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          placeholder="/Series"
        />
      </label>
    </div>

    <div class="grid gap-14 rounded-12 border border-line bg-raised p-18">
      <h3 class="m-0 text-callout font-semibold">Import destinations</h3>
      <div class="grid grid-cols-2 gap-12 phone:grid-cols-1">
        <label class="grid gap-6 text-footnote text-muted">
          Music folder
          <input
            v-model="musicImportFolder"
            type="text"
            class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          />
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Podcasts folder
          <input
            v-model="podcastImportFolder"
            type="text"
            class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          />
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Movies folder
          <input
            v-model="movieImportFolder"
            type="text"
            class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          />
        </label>
        <label class="grid gap-6 text-footnote text-muted">
          Series folder
          <input
            v-model="seriesImportFolder"
            type="text"
            class="rounded-8 border border-line bg-surface px-12 py-9 text-body text-ink"
          />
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
</template>
