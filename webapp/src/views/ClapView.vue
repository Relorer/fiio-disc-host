<script setup lang="ts">
/**
 * CLAP Audio Indexing & Sound Playlists page (#/clap).
 *
 * Manual opt-in: nothing is downloaded or computed until the user clicks Start.
 * Shows live progress across the library and lets the user optionally cluster
 * indexed embeddings (cosine k-means, adapted from `musik`) into playlists.
 */
import { computed, onMounted, ref } from 'vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { t } from '../i18n'
import { isUsbConnected } from '../stores/usb'
import type { ClapCluster, ClapDtype, ClapProfile, ClapWindowCount } from '../domain/clap'
import type { LibraryTrack } from '../domain/track'
import { playInBrowser } from '../stores/browser'
import {
  activeProfileLabel,
  buildClapClusters,
  clapState,
  clapStats,
  clearClapIndex,
  exportClapIndexJson,
  hydrateClapIndex,
  importClapIndexJson,
  isClapBusy,
  pauseClapIndexing,
  playableMusicTracks,
  retryFailedClapTracks,
  selectClapProfile,
  startClapIndexing,
  storedProfiles,
} from '../stores/clap'
import { addTrackToHostPlaylist, createHostPlaylist } from '../stores/hostState'
import { toast } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'

const clusterK = ref(5)
const clusters = ref<ClapCluster[]>([])
const savedClusterIds = ref<Set<number>>(new Set())
const fileInputRef = ref<HTMLInputElement | null>(null)

onMounted(() => {
  void hydrateClapIndex()
})

const trackByPath = computed(() => {
  const map = new Map<string, LibraryTrack>()
  for (const t of playableMusicTracks.value) {
    if (t.path) map.set(t.path, t)
  }
  return map
})

const statusLabel = computed(() => {
  switch (clapState.status) {
    case 'loading-model':
      return 'Loading CLAP model…'
    case 'indexing':
      return 'Indexing in background…'
    case 'paused':
      return 'Paused'
    case 'done':
      return 'Up to date'
    case 'error':
      return 'Error'
    default:
      return clapStats.value.indexed > 0 ? 'Idle' : 'Not started'
  }
})

const etaText = computed(() => {
  const { remaining } = clapStats.value
  const avg = clapState.avgSecondsPerTrack
  if (!remaining || !avg) return null
  const sec = Math.round(remaining * avg)
  if (sec < 60) return `~${sec}s left`
  const min = Math.round(sec / 60)
  if (min < 60) return `~${min}m left`
  const hr = (sec / 3600).toFixed(1)
  return `~${hr}h left`
})

const maxClusters = computed(() => Math.max(2, Math.min(16, clapStats.value.indexed)))

const concurrencyBadge = computed(() => {
  if (clapState.concurrencyMode === 0) {
    if (!isClapBusy.value && clapState.activeConcurrency === 1 && !clapState.concurrencyLocked) return 'Auto'
    return clapState.concurrencyLocked
      ? `Auto: ${clapState.activeConcurrency}× (best)`
      : `Auto: probing ${clapState.activeConcurrency}×`
  }
  return `Parallel: ${clapState.concurrencyMode}×`
})

function toggleRun(): void {
  if (isClapBusy.value) {
    pauseClapIndexing()
  } else {
    void startClapIndexing()
  }
}

async function onClear(): Promise<void> {
  if (!clapStats.value.totalStored && !clapStats.value.failed) return
  await clearClapIndex()
  clusters.value = []
  savedClusterIds.value = new Set()
  toast('clap_cleared')
}

async function onRetryFailed(): Promise<void> {
  await retryFailedClapTracks()
  toast('clap_retry_reset')
}

function onExport(): void {
  const json = exportClapIndexJson()
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const slug = `${clapState.dtype}-${clapState.windowsPerTrack}x10s`
  const a = document.createElement('a')
  a.href = url
  a.download = `clap-index-${slug}-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
}

function onSelectProfile(next: Partial<Pick<ClapProfile, 'model' | 'dtype' | 'windows'>>): void {
  if (isClapBusy.value) return
  clusters.value = []
  savedClusterIds.value = new Set()
  void selectClapProfile(next)
}

function onDtypeChange(event: Event): void {
  const val = (event.target as HTMLSelectElement).value as ClapDtype
  onSelectProfile({ dtype: val })
}

function onWindowsChange(event: Event): void {
  const val = Number((event.target as HTMLSelectElement).value) as ClapWindowCount
  onSelectProfile({ windows: val })
}

function triggerImport(): void {
  fileInputRef.value?.click()
}

async function onImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const text = await file.text()
    const count = await importClapIndexJson(text)
    clusters.value = []
    savedClusterIds.value = new Set()
    toast('clap_imported', false, { count })
  } catch (err) {
    toast('clap_import_failed', true, { error: err instanceof Error ? err.message : String(err) })
  }
}

function generateClusters(): void {
  const k = Math.max(1, Math.min(clusterK.value, maxClusters.value))
  clusters.value = buildClapClusters(k)
  savedClusterIds.value = new Set()
}

function clusterTitle(cluster: ClapCluster): string {
  const rep = trackByPath.value.get(cluster.representativePath)
  const genre = rep?.genre?.trim()
  if (genre) return `Sound Mix ${cluster.id + 1} · ${genre}`
  return `Sound Mix ${cluster.id + 1}`
}

function clusterArtists(cluster: ClapCluster): string {
  const seen = new Set<string>()
  const names: string[] = []
  for (const path of cluster.paths) {
    const artist = trackByPath.value.get(path)?.artist?.trim()
    if (!artist || seen.has(artist)) continue
    seen.add(artist)
    names.push(artist)
    if (names.length >= 4) break
  }
  return names.join(', ') || 'Mixed artists'
}

function playCluster(cluster: ClapCluster): void {
  const queue = cluster.paths
    .map((p) => trackByPath.value.get(p))
    .filter((t): t is LibraryTrack => Boolean(t))
  if (queue.length) playInBrowser(queue, 0)
}

async function saveClusterPlaylist(cluster: ClapCluster): Promise<void> {
  const name = clusterTitle(cluster)
  const pl = await createHostPlaylist(name)
  if (!pl) return
  for (const path of cluster.paths) {
    await addTrackToHostPlaylist(pl.id, path)
  }
  const next = new Set(savedClusterIds.value)
  next.add(cluster.id)
  savedClusterIds.value = next
  toast('clap_playlist_saved', false, { name, count: cluster.paths.length })
}
</script>

<template>
  <ViewHeading
    eyebrow="AUDIO ANALYSIS"
    title="CLAP Indexing"
    :meta="`${clapStats.indexed} / ${clapStats.total} tracks`"
  />

  <!-- Summary & Controls -->
  <section class="rounded-16 border border-line bg-raised p-24 phone:p-18">
    <div class="flex flex-wrap items-start justify-between gap-16">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-10">
          <span
            class="inline-flex items-center gap-7 rounded-full border px-10 py-3 text-caption font-semibold"
            :class="
              isClapBusy
                ? 'border-accent/40 bg-accent/10 text-accent'
                : clapStats.waveReady
                  ? 'border-accent/30 bg-soft text-ink'
                  : 'border-line bg-soft text-muted'
            "
          >
            <span
              class="size-7 rounded-full"
              :class="isClapBusy ? 'animate-pulse bg-accent' : clapStats.waveReady ? 'bg-accent' : 'bg-muted'"
              aria-hidden="true"
            />
            {{ statusLabel }}
          </span>
          <span
            class="inline-flex items-center rounded-full border border-accent/25 bg-accent/10 px-10 py-3 text-caption font-semibold text-accent"
          >
            {{ activeProfileLabel }}
          </span>
          <span
            class="inline-flex items-center rounded-full border border-line bg-soft px-10 py-3 text-caption text-secondary"
          >
            My Wave: {{ clapStats.waveReady ? `CLAP active (${activeProfileLabel})` : `Fallback (${clapStats.indexed}/${clapStats.minForWave})` }}
          </span>
          <span
            v-if="clapState.backend"
            class="inline-flex items-center rounded-full border border-line bg-soft px-10 py-3 text-caption uppercase text-muted"
          >
            {{ clapState.backend }}
          </span>
          <span
            v-if="clapState.status === 'indexing' && isUsbConnected()"
            class="inline-flex items-center rounded-full border border-line bg-soft px-10 py-3 text-caption text-accent"
          >
            {{ t('clap_usb_read') }}
          </span>
          <span
            class="inline-flex items-center rounded-full border border-line bg-soft px-10 py-3 text-caption text-secondary tabular-nums"
          >
            {{ concurrencyBadge }}
            <template v-if="clapState.inFlightCount > 0"> · {{ clapState.inFlightCount }} active</template>
          </span>
        </div>

        <p class="mt-12 mb-0 text-body text-secondary">
          Computes audio embeddings locally in this browser (<code>Xenova/clap-htsat-unfused</code>) so
          <strong>My Wave</strong> can match tracks by sound. Everything runs manually and gently one track at a time.
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-8">
        <button
          type="button"
          :disabled="!clapStats.total"
          class="inline-flex items-center gap-8 rounded-full bg-accent px-20 py-9 text-body font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
          @click="toggleRun"
        >
          <UiIcon :name="isClapBusy ? 'pause' : 'play'" filled class="size-15" />
          <span>{{ isClapBusy ? 'Pause' : clapStats.indexed > 0 && clapStats.remaining > 0 ? 'Resume' : 'Start indexing' }}</span>
        </button>
        <button
          v-if="clapStats.failed > 0"
          type="button"
          class="inline-flex items-center gap-6 rounded-full border border-line bg-soft px-14 py-9 text-body text-ink hover:bg-hover"
          @click="onRetryFailed"
        >
          <UiIcon name="refresh" class="size-15" />
          <span>Retry failed ({{ clapStats.failed }})</span>
        </button>
      </div>
    </div>

    <!-- Model download progress -->
    <div v-if="clapState.status === 'loading-model'" class="mt-18 rounded-12 border border-line bg-soft p-14">
      <div class="flex items-center justify-between text-caption text-secondary">
        <span>{{ clapState.modelStatusText || 'Downloading model weights…' }}</span>
        <span class="tabular-nums font-semibold">{{ clapState.modelProgress }}%</span>
      </div>
      <div class="mt-8 h-6 overflow-hidden rounded-full bg-line/60">
        <div
          class="h-full rounded-full bg-accent transition-all duration-200"
          :style="{ width: `${clapState.modelProgress}%` }"
        />
      </div>
    </div>

    <!-- Overall library progress bar -->
    <div class="mt-20">
      <div class="flex items-baseline justify-between gap-12">
        <span class="text-title3 font-bold tabular-nums">{{ clapStats.percent }}%</span>
        <span class="text-footnote text-muted tabular-nums">
          {{ clapStats.indexed }} indexed · {{ clapStats.remaining }} remaining
          <template v-if="etaText"> · {{ etaText }}</template>
        </span>
      </div>
      <div class="mt-8 h-10 overflow-hidden rounded-full bg-soft">
        <div
          class="h-full rounded-full bg-accent transition-all duration-300"
          :style="{ width: `${clapStats.percent}%` }"
        />
      </div>
    </div>

    <!-- Stats grid -->
    <div class="mt-20 grid grid-cols-4 gap-12 phone:grid-cols-2">
      <div class="rounded-12 border border-line bg-soft p-14">
        <div class="text-caption text-muted">Total tracks</div>
        <div class="mt-4 text-title3 font-bold tabular-nums">{{ clapStats.total }}</div>
      </div>
      <div class="rounded-12 border border-line bg-soft p-14">
        <div class="text-caption text-muted">Indexed</div>
        <div class="mt-4 text-title3 font-bold tabular-nums text-accent">{{ clapStats.indexed }}</div>
      </div>
      <div class="rounded-12 border border-line bg-soft p-14">
        <div class="text-caption text-muted">Remaining</div>
        <div class="mt-4 text-title3 font-bold tabular-nums">{{ clapStats.remaining }}</div>
      </div>
      <div class="rounded-12 border border-line bg-soft p-14">
        <div class="text-caption text-muted">Avg speed</div>
        <div class="mt-4 text-title3 font-bold tabular-nums">
          {{ clapState.avgSecondsPerTrack > 0 ? `${clapState.avgSecondsPerTrack}s/trk` : '—' }}
        </div>
      </div>
    </div>

    <!-- Current track & error -->
    <div v-if="clapState.currentTitle" class="mt-14 truncate rounded-10 bg-soft px-12 py-8 text-caption text-secondary">
      Now analyzing: <strong class="text-ink">{{ clapState.currentTitle }}</strong>
    </div>
    <div v-if="clapState.lastError" class="mt-10 rounded-10 border border-danger/30 bg-danger/10 px-12 py-8 text-caption text-danger">
      {{ clapState.lastError }}
    </div>

    <!-- Saved profiles switcher (uniform isolated indexes) -->
    <div v-if="storedProfiles.length" class="mt-18 flex flex-wrap items-center gap-8 border-t border-line pt-14">
      <span class="mr-4 text-caption text-muted">Saved indexes:</span>
      <button
        v-for="item in storedProfiles"
        :key="item.key"
        type="button"
        :disabled="isClapBusy"
        class="inline-flex items-center gap-7 rounded-full border px-12 py-5 text-caption transition-colors disabled:opacity-50"
        :class="
          item.isActive
            ? 'border-accent bg-accent/12 font-semibold text-accent'
            : 'border-line bg-soft text-secondary hover:border-accent/40 hover:text-ink'
        "
        @click="onSelectProfile(item.profile)"
      >
        <span>{{ item.label }}</span>
        <span class="tabular-nums opacity-80">{{ item.indexed }}/{{ clapStats.total }}</span>
      </button>
    </div>

    <!-- Options & Index Backup -->
    <div class="mt-18 flex flex-wrap items-center justify-between gap-14 border-t border-line pt-16">
      <div class="flex flex-wrap items-center gap-14 text-footnote text-secondary">
        <label class="inline-flex items-center gap-6">
          <span>Model:</span>
          <select
            :value="clapState.dtype"
            :disabled="isClapBusy"
            class="rounded-8 border border-line bg-soft px-8 py-4 text-footnote text-ink"
            @change="onDtypeChange"
          >
            <option value="q8">q8 (~163 MB)</option>
            <option value="fp32">fp32 (~620 MB)</option>
          </select>
        </label>
        <label class="inline-flex items-center gap-6">
          <span>Windows:</span>
          <select
            :value="clapState.windowsPerTrack"
            :disabled="isClapBusy"
            class="rounded-8 border border-line bg-soft px-8 py-4 text-footnote text-ink"
            @change="onWindowsChange"
          >
            <option :value="1">1 × 10s (middle, fast)</option>
            <option :value="3">3 × 10s (start/mid/end)</option>
            <option :value="5">5 × 10s (even, 50s)</option>
            <option :value="9">9 × 10s (3×30s musik)</option>
          </select>
        </label>
        <label class="inline-flex items-center gap-6">
          <span>Parallel:</span>
          <select
            v-model.number="clapState.concurrencyMode"
            class="rounded-8 border border-line bg-soft px-8 py-4 text-footnote text-ink"
          >
            <option :value="0">Auto (adaptive)</option>
            <option :value="1">1×</option>
            <option :value="2">2×</option>
            <option :value="3">3×</option>
            <option :value="4">4×</option>
            <option :value="6">6×</option>
          </select>
        </label>
        <label class="inline-flex items-center gap-6">
          <span>Pause:</span>
          <select
            v-model.number="clapState.pacingMs"
            class="rounded-8 border border-line bg-soft px-8 py-4 text-footnote text-ink"
          >
            <option :value="0">0 ms</option>
            <option :value="400">400 ms</option>
            <option :value="800">800 ms</option>
            <option :value="1500">1.5 s</option>
          </select>
        </label>
      </div>

      <div class="flex flex-wrap items-center gap-8">
        <button
          type="button"
          :disabled="!clapStats.totalStored"
          class="inline-flex items-center gap-6 rounded-full border border-line px-12 py-6 text-footnote text-secondary hover:bg-hover hover:text-ink disabled:opacity-40"
          @click="onExport"
        >
          <UiIcon name="download" class="size-14" />
          <span>Export</span>
        </button>
        <button
          type="button"
          class="inline-flex items-center gap-6 rounded-full border border-line px-12 py-6 text-footnote text-secondary hover:bg-hover hover:text-ink"
          @click="triggerImport"
        >
          <UiIcon name="upload" class="size-14" />
          <span>Import</span>
        </button>
        <input ref="fileInputRef" type="file" accept="application/json,.json" class="hidden" @change="onImportFile" />
        <button
          type="button"
          :disabled="!clapStats.totalStored && !clapStats.failed"
          class="inline-flex items-center gap-6 rounded-full border border-line px-12 py-6 text-footnote text-muted hover:border-danger/40 hover:text-danger disabled:opacity-40"
          @click="onClear"
        >
          <UiIcon name="trash" class="size-14" />
          <span>Clear</span>
        </button>
      </div>
    </div>
  </section>

  <!-- Optional Cluster Playlists -->
  <section class="mt-24 rounded-16 border border-line bg-raised p-24 phone:p-18">
    <div class="flex flex-wrap items-center justify-between gap-12">
      <div>
        <h2 class="m-0 text-title3 font-bold tracking-heading">Sound Playlists (k-means)</h2>
        <p class="mt-4 mb-0 text-footnote text-muted">
          Optionally group indexed tracks by audio similarity and save them as regular playlists.
        </p>
      </div>
      <div class="flex items-center gap-10">
        <label class="inline-flex items-center gap-6 text-footnote text-secondary">
          <span>Clusters:</span>
          <input
            v-model.number="clusterK"
            type="number"
            min="2"
            :max="maxClusters"
            class="w-58 rounded-8 border border-line bg-soft px-8 py-5 text-center text-footnote text-ink tabular-nums"
          />
        </label>
        <button
          type="button"
          :disabled="clapStats.indexed < 2"
          class="inline-flex items-center gap-6 rounded-full bg-soft px-16 py-8 text-body font-medium text-ink hover:bg-hover disabled:opacity-40"
          @click="generateClusters"
        >
          <UiIcon name="playlist" class="size-15" />
          <span>Generate</span>
        </button>
      </div>
    </div>

    <div v-if="clusters.length" class="mt-18 grid grid-cols-2 gap-12 phone:grid-cols-1">
      <div
        v-for="cluster in clusters"
        :key="cluster.id"
        class="flex flex-col justify-between gap-12 rounded-12 border border-line bg-soft p-16"
      >
        <div class="min-w-0">
          <div class="flex items-center justify-between gap-8">
            <h3 class="m-0 truncate text-body font-semibold">{{ clusterTitle(cluster) }}</h3>
            <span class="shrink-0 text-caption text-muted tabular-nums">{{ cluster.paths.length }} tracks</span>
          </div>
          <p class="mt-4 mb-0 truncate text-caption text-secondary">{{ clusterArtists(cluster) }}</p>
          <p class="mt-4 mb-0 text-caption2 text-muted tabular-nums">
            Cohesion: {{ Math.round(cluster.cohesion * 100) }}%
          </p>
        </div>
        <div class="flex items-center gap-8">
          <button
            type="button"
            class="inline-flex items-center gap-6 rounded-full bg-accent px-14 py-6 text-footnote font-medium text-white hover:opacity-90"
            @click="playCluster(cluster)"
          >
            <UiIcon name="play" filled class="size-13" />
            <span>Play</span>
          </button>
          <button
            type="button"
            :disabled="savedClusterIds.has(cluster.id)"
            class="inline-flex items-center gap-6 rounded-full border border-line bg-raised px-14 py-6 text-footnote text-ink hover:bg-hover disabled:opacity-50"
            @click="saveClusterPlaylist(cluster)"
          >
            <UiIcon :name="savedClusterIds.has(cluster.id) ? 'check' : 'add-music'" class="size-13" />
            <span>{{ savedClusterIds.has(cluster.id) ? 'Saved' : 'Save playlist' }}</span>
          </button>
        </div>
      </div>
    </div>
    <p v-else class="mt-14 mb-0 text-footnote text-muted">
      {{
        clapStats.indexed < 2
          ? 'Index at least 2 tracks above to generate sound-based playlists.'
          : 'Click Generate to cluster your indexed tracks by sound.'
      }}
    </p>
  </section>
</template>
