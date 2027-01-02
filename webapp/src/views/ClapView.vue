<script setup lang="ts">
/**
 * CLAP Audio Indexing & Sound Playlists page (#/clap).
 *
 * Manual opt-in: nothing is downloaded or computed until the user clicks Start.
 * Shows live progress across the library, the shared player sync status
 * (`.fiio-disc-host/clap-index.json` on the card), profile switching,
 * export/import and Clear of the selected profile, and lets the user
 * optionally cluster indexed embeddings (cosine k-means, adapted from `musik`)
 * into playlists.
 */
import { computed, onMounted, ref } from 'vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import HostConfirmDialog from '../components/host/HostConfirmDialog.vue'
import { t } from '../i18n'
import { isUsbConnected } from '../stores/usb'
import { clapPrimaryActionLabel, type ClapDtype, type ClapProfile, type ClapWindowCount } from '../domain/clap'
import {
  activeProfileLabel,
  clapState,
  clapStats,
  clapSyncStatus,
  clearClapIndex,
  exportClapIndexJson,
  importClapIndexJson,
  isClapBusy,
  pauseClapIndexing,
  retryFailedClapTracks,
  selectClapProfile,
  setClapAutoIndexNew,
  startClapIndexing,
  storedProfiles,
  syncClapIndex,
} from '../stores/clap'
import { toast } from '../stores/ui'
import {
  pauseWaveIndexing,
  rescanWaveIndexing,
  restoreWaveIndexing,
  retryFailedWaveIndexing,
  setWaveIndexingEnabled,
  startWaveIndexing,
  waveIndexingState,
} from '../stores/waveIndexing'
import UiIcon from '../ui/UiIcon.vue'

const fileInputRef = ref<HTMLInputElement | null>(null)
const clearDialogOpen = ref(false)
const clearing = ref(false)

onMounted(() => {
  void syncClapIndex()
  void restoreWaveIndexing()
})

const waveBusy = computed(
  () => waveIndexingState.status === 'loading-models' || waveIndexingState.status === 'indexing',
)
const waveStatusLabel = computed(() => {
  if (waveIndexingState.waitingFor === 'playback') return t('wave_indexing_status_waiting_playback')
  if (waveIndexingState.waitingFor === 'clap') return t('wave_indexing_status_waiting_clap')
  switch (waveIndexingState.status) {
    case 'loading-models':
      return t('wave_indexing_status_loading')
    case 'indexing':
      return t('wave_indexing_status_indexing')
    case 'paused':
      return t('wave_indexing_status_paused')
    case 'done':
      return t('wave_indexing_status_done')
    case 'error':
      return t('wave_indexing_status_error')
    default:
      return t('wave_indexing_status_idle')
  }
})
const wavePrimaryLabel = computed(() =>
  waveBusy.value
    ? t('wave_indexing_stop')
    : waveIndexingState.complete > 0 || waveIndexingState.failed > 0
      ? t('wave_indexing_resume')
      : t('wave_indexing_start'),
)
const waveDownloadLabel = computed(() =>
  t('wave_indexing_download', { size: formatBytes(waveIndexingState.downloadBytes) }),
)
const isDev = import.meta.env.DEV
const waveErrorUrl = computed(() => waveIndexingState.lastErrorUrl || 'manifest.json')
const wavePackageError = computed(
  () =>
    waveIndexingState.lastErrorCode === 'package-missing' ||
    waveIndexingState.lastErrorCode === 'package-invalid' ||
    waveIndexingState.lastErrorReason !== '',
)
const waveErrorSummary = computed(() => {
  const state = waveIndexingState
  if (!state.lastError) return ''
  if (state.lastErrorReason === 'manifest-not-found')
    return t('wave_indexing_error_manifest_404', { url: waveErrorUrl.value })
  if (state.lastErrorReason === 'manifest-http-error')
    return t('wave_indexing_error_manifest_http', {
      status: state.lastErrorStatus || '?',
      url: waveErrorUrl.value,
    })
  if (state.lastErrorReason === 'manifest-network-error')
    return t('wave_indexing_error_manifest_network', { url: waveErrorUrl.value })
  if (state.lastErrorReason === 'manifest-invalid-json')
    return t('wave_indexing_error_manifest_not_json', { url: waveErrorUrl.value })
  if (state.lastErrorCode === 'package-invalid' || state.lastErrorReason === 'manifest-invalid')
    return t('wave_indexing_error_manifest_invalid', { url: waveErrorUrl.value })
  if (state.lastErrorCode === 'package-missing' && state.lastErrorStatus === 404)
    return t('wave_indexing_error_manifest_404', { url: waveErrorUrl.value })
  if (state.lastErrorCode === 'package-missing' && state.lastErrorStatus > 0)
    return t('wave_indexing_error_manifest_http', {
      status: state.lastErrorStatus,
      url: waveErrorUrl.value,
    })
  return state.lastError
})

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`
  return `${bytes} B`
}

function onWaveToggle(event: Event): void {
  setWaveIndexingEnabled((event.target as HTMLInputElement).checked)
}

function toggleWaveRun(): void {
  if (!waveIndexingState.enabled) return
  if (waveBusy.value) pauseWaveIndexing()
  else void startWaveIndexing()
}

function onWaveRetry(): void {
  void retryFailedWaveIndexing()
}

function onWaveRescan(): void {
  void rescanWaveIndexing()
}

const syncPending = computed(() => clapSyncStatus.value.pending)
const syncTone = computed<'ok' | 'busy' | 'muted' | 'error'>(() => {
  const status = clapSyncStatus.value
  if (status.phase === 'error') return 'error'
  if (status.phase === 'local-only') return 'muted'
  if (status.phase === 'synced' && !status.pending) return 'ok'
  return 'busy'
})
const syncPanelClass = computed(() => {
  switch (syncTone.value) {
    case 'error':
      return 'border-danger/30 bg-danger/10'
    case 'ok':
      return 'border-accent/30 bg-accent/10'
    default:
      return 'border-line bg-soft'
  }
})
const syncTitleClass = computed(() =>
  syncTone.value === 'error' ? 'text-danger' : syncTone.value === 'ok' ? 'text-accent' : 'text-ink',
)
const syncDotClass = computed(() =>
  syncTone.value === 'error'
    ? 'bg-danger'
    : syncTone.value === 'ok'
      ? 'bg-accent'
      : syncTone.value === 'muted'
        ? 'bg-muted'
        : 'animate-pulse bg-accent',
)
const syncTitle = computed(() => {
  const status = clapSyncStatus.value
  if (status.pending) {
    if (status.phase === 'syncing') return t('clap_sync_saving')
    if (status.phase === 'error') return t('clap_sync_not_saved')
    if (status.phase === 'local-only') return t('clap_sync_local_only')
    return t('clap_sync_pending')
  }
  switch (status.phase) {
    case 'syncing':
      return status.reason ? t('clap_sync_reconnecting') : t('clap_sync_reading')
    case 'synced':
      return t('clap_sync_saved')
    case 'local-only':
      return t('clap_sync_local_only')
    case 'error':
      return status.reason === 'too-large' ? t('clap_sync_not_saved') : t('clap_sync_error')
    default:
      return t('clap_sync_loading')
  }
})
const syncDetail = computed(() => {
  const status = clapSyncStatus.value
  if (status.phase === 'error') {
    return status.pending ? t('clap_sync_not_saved_detail') : t('clap_sync_error_detail')
  }
  if (status.phase === 'local-only') return t('clap_sync_local_only_detail')
  if (status.phase === 'synced' && !status.pending) return t('clap_sync_saved_detail')
  if (status.pending) return t('clap_sync_pending_detail')
  return t('clap_sync_loading_detail')
})
const syncReason = computed(() => {
  const status = clapSyncStatus.value
  if (!status.reason || status.reason === 'no-host') return null
  if (status.phase !== 'error' && !(status.phase === 'syncing' && status.retryable)) return null
  switch (status.reason) {
    case 'timeout':
      return t('clap_sync_reason_timeout')
    case 'network':
      return t('clap_sync_reason_network')
    case 'server-error':
      return t('clap_sync_reason_server')
    case 'unauthorized':
      return t('clap_sync_reason_unauthorized')
    case 'read-only':
      return t('clap_sync_reason_read_only')
    case 'unsupported':
      return t('clap_sync_reason_unsupported')
    case 'too-large':
      return t('clap_sync_reason_too_large')
    case 'invalid-response':
    case 'missing-etag':
    case 'invalid-snapshot':
      return t('clap_sync_reason_invalid')
    case 'conflict':
      return t('clap_sync_reason_conflict')
    case 'http-error':
      return t('clap_sync_reason_http', { status: status.httpStatus ?? '?' })
    case 'cache-unreadable':
      return t('clap_sync_reason_cache')
    default:
      return status.message
  }
})
const syncOverflow = computed(() => clapSyncStatus.value.reason === 'too-large')
const syncStorageRisk = computed(() => clapSyncStatus.value.lossRiskOnClose)
const showSyncActions = computed(() => syncOverflow.value || syncStorageRisk.value)
const canRetrySync = computed(() => clapSyncStatus.value.phase === 'error')
const syncConflictCount = computed(() => clapSyncStatus.value.conflicts.length)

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

const concurrencyBadge = computed(() => {
  if (clapState.concurrencyMode === 0) {
    if (!isClapBusy.value && clapState.activeConcurrency === 1 && !clapState.concurrencyLocked) return 'Auto'
    return clapState.concurrencyLocked
      ? `Auto: ${clapState.activeConcurrency}× (best)`
      : `Auto: probing ${clapState.activeConcurrency}×`
  }
  return `Parallel: ${clapState.concurrencyMode}×`
})

const primaryActionLabel = computed(() =>
  clapPrimaryActionLabel({
    busy: isClapBusy.value,
    indexed: clapStats.value.indexed,
    remaining: clapStats.value.remaining,
    failed: clapStats.value.failed,
  }),
)

function toggleRun(): void {
  if (isClapBusy.value) {
    pauseClapIndexing()
  } else {
    void startClapIndexing('continue')
  }
}

function onClear(): void {
  if (!clapStats.value.totalStored && !clapStats.value.failed) return
  clearDialogOpen.value = true
}

function closeClearDialog(): void {
  if (!clearing.value) clearDialogOpen.value = false
}

async function confirmClear(): Promise<void> {
  if (clearing.value) return
  clearing.value = true
  try {
    await clearClapIndex()
    clearDialogOpen.value = false
    toast('clap_cleared')
  } finally {
    clearing.value = false
  }
}

function onRetrySync(): void {
  void syncClapIndex()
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
    toast('clap_imported', false, { count })
  } catch (err) {
    toast('clap_import_failed', true, { error: err instanceof Error ? err.message : String(err) })
  }
}
</script>

<template>
  <ViewHeading
    eyebrow="AUDIO ANALYSIS"
    title="CLAP Indexing"
    :meta="`${clapStats.indexed} / ${clapStats.total} tracks`"
  />

  <!-- Summary & Controls -->
  <section class="ui-panel">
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
            data-testid="clap-active-profile"
            class="inline-flex items-center rounded-full border border-accent/25 bg-accent/10 px-10 py-3 text-caption font-semibold text-accent"
          >
            {{ activeProfileLabel }}
          </span>
          <span
            class="inline-flex items-center rounded-full border border-line bg-soft px-10 py-3 text-caption text-secondary"
          >
            My Wave:
            {{
              clapStats.waveReady
                ? `CLAP active (${activeProfileLabel})`
                : `Fallback (${clapStats.indexed}/${clapStats.minForWave})`
            }}
          </span>
          <span
            v-if="clapState.backend"
            class="inline-flex items-center rounded-full border border-line bg-soft px-10 py-3 text-caption text-muted uppercase"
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

        <p class="mt-12 mb-0 text-body break-words text-secondary">
          {{ t('clap_description_local', { model: 'Xenova/clap-htsat-unfused' }) }}
        </p>
        <p class="mt-6 mb-0 text-footnote break-words text-muted">
          {{ t('clap_description_shared', { path: '.fiio-disc-host/clap-index.json' }) }}
        </p>

        <label class="mt-12 flex items-start gap-8 text-footnote text-ink">
          <input
            type="checkbox"
            :checked="clapState.autoIndexNew"
            class="mt-3 accent-progress-fill"
            @change="setClapAutoIndexNew(($event.target as HTMLInputElement).checked)"
          />
          <span>
            <strong class="font-medium">{{ t('clap_auto_index_new') }}</strong>
            <small class="mt-2 block text-caption text-muted">{{ t('clap_auto_index_new_note') }}</small>
          </span>
        </label>
      </div>

      <div class="flex flex-wrap items-center gap-8">
        <button
          type="button"
          :disabled="!clapStats.total"
          class="ui-pill bg-strong text-strong-ink hover:bg-strong-hover disabled:opacity-40"
          @click="toggleRun"
        >
          <UiIcon :name="isClapBusy ? 'pause' : 'play'" filled class="size-15" />
          <span>{{ primaryActionLabel }}</span>
        </button>
        <button
          v-if="clapStats.failed > 0"
          type="button"
          :disabled="isClapBusy"
          class="ui-action disabled:opacity-40"
          @click="onRetryFailed"
        >
          <UiIcon name="refresh" class="size-15" />
          <span>Retry failed ({{ clapStats.failed }})</span>
        </button>
      </div>
    </div>

    <!-- Shared index sync status (separate from model download progress) -->
    <div
      class="mt-18 rounded-12 border p-14"
      :class="syncPanelClass"
      data-testid="clap-sync-status"
      :data-phase="clapSyncStatus.phase"
      :data-pending="String(syncPending)"
      :data-reason="clapSyncStatus.reason ?? ''"
      :data-persistence="clapSyncStatus.persistence"
    >
      <div class="flex flex-wrap items-start justify-between gap-10">
        <div class="min-w-0 flex-1">
          <div class="flex min-w-0 flex-wrap items-center gap-8">
            <span class="size-8 shrink-0 rounded-full" :class="syncDotClass" aria-hidden="true" />
            <strong class="min-w-0 text-callout font-semibold break-words" :class="syncTitleClass">{{
              syncTitle
            }}</strong>
          </div>
          <p class="mt-4 mb-0 text-caption break-words text-secondary">{{ syncDetail }}</p>
          <p
            v-if="syncReason"
            class="mt-4 mb-0 text-caption break-words"
            :class="syncTone === 'error' ? 'text-danger' : 'text-muted'"
          >
            {{ syncReason }}
          </p>
          <p v-if="syncOverflow" class="text-danger mt-4 mb-0 text-caption break-words">
            {{ t('clap_sync_overflow') }}
          </p>
          <p v-if="syncStorageRisk" class="text-danger mt-4 mb-0 text-caption break-words">
            {{ t('clap_sync_storage_warning') }}
          </p>
          <p v-if="syncConflictCount > 0" class="mt-4 mb-0 text-caption text-muted">
            {{ t('clap_sync_conflicts', { count: syncConflictCount }) }}
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-8">
          <button
            v-if="canRetrySync"
            type="button"
            class="ui-action"
            data-testid="clap-sync-retry"
            @click="onRetrySync"
          >
            <UiIcon name="refresh" class="size-14" />
            <span>{{ t('clap_sync_retry') }}</span>
          </button>
          <template v-if="showSyncActions">
            <button
              type="button"
              :disabled="!clapStats.totalStored"
              class="ui-action disabled:opacity-40"
              @click="onExport"
            >
              <UiIcon name="download" class="size-14" />
              <span>{{ t('clap_export') }}</span>
            </button>
            <button
              type="button"
              :disabled="(!clapStats.totalStored && !clapStats.failed) || isClapBusy"
              class="ui-action disabled:opacity-40"
              @click="onClear"
            >
              <UiIcon name="trash" class="size-14" />
              <span>{{ t('clap_clear') }}</span>
            </button>
          </template>
        </div>
      </div>
    </div>

    <!-- Model download progress -->
    <div v-if="clapState.status === 'loading-model'" class="mt-18 rounded-12 border border-line bg-soft p-14">
      <div class="flex items-center justify-between text-caption text-secondary">
        <span>{{ clapState.modelStatusText || 'Downloading model weights…' }}</span>
        <span class="font-semibold tabular-nums">{{ clapState.modelProgress }}%</span>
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
        <div data-testid="clap-stat-total" class="mt-4 text-title3 font-bold tabular-nums">{{ clapStats.total }}</div>
      </div>
      <div class="rounded-12 border border-line bg-soft p-14">
        <div class="text-caption text-muted">Indexed</div>
        <div data-testid="clap-stat-indexed" class="mt-4 text-title3 font-bold text-accent tabular-nums">
          {{ clapStats.indexed }}
        </div>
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
    <div
      v-if="clapState.lastError"
      class="border-danger/30 bg-danger/10 text-danger mt-10 rounded-10 border px-12 py-8 text-caption"
    >
      {{ clapState.lastError }}
    </div>

    <!-- Saved profiles switcher (uniform isolated indexes) -->
    <div v-if="storedProfiles.length" class="mt-18 flex flex-wrap items-center gap-8 border-t border-line pt-14">
      <span class="mr-4 text-caption text-muted">Saved indexes:</span>
      <button
        v-for="item in storedProfiles"
        :key="item.key"
        type="button"
        :data-profile-key="item.key"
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
          <select :value="clapState.dtype" :disabled="isClapBusy" class="ui-field" @change="onDtypeChange">
            <option value="q8">q8 (~163 MB)</option>
            <option value="fp32">fp32 (~620 MB)</option>
          </select>
        </label>
        <label class="inline-flex items-center gap-6">
          <span>Windows:</span>
          <select :value="clapState.windowsPerTrack" :disabled="isClapBusy" class="ui-field" @change="onWindowsChange">
            <option :value="1">1 × 10s (middle, fast)</option>
            <option :value="3">3 × 10s (start/mid/end)</option>
            <option :value="5">5 × 10s (even, 50s)</option>
            <option :value="9">9 × 10s (3×30s musik)</option>
          </select>
        </label>
        <label class="inline-flex items-center gap-6">
          <span>Parallel:</span>
          <select v-model.number="clapState.concurrencyMode" class="ui-field">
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
          <select v-model.number="clapState.pacingMs" class="ui-field">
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
          class="ui-action disabled:opacity-40"
          @click="onExport"
        >
          <UiIcon name="download" class="size-14" />
          <span>{{ t('clap_export') }}</span>
        </button>
        <button type="button" class="ui-action" @click="triggerImport">
          <UiIcon name="upload" class="size-14" />
          <span>{{ t('clap_import') }}</span>
        </button>
        <input ref="fileInputRef" type="file" accept="application/json,.json" class="hidden" @change="onImportFile" />
        <button
          type="button"
          data-testid="clap-clear"
          :disabled="!clapStats.totalStored && !clapStats.failed"
          class="hover:border-danger/40 hover:text-danger inline-flex items-center gap-6 rounded-full border border-line px-12 py-6 text-footnote text-muted disabled:opacity-40"
          @click="onClear"
        >
          <UiIcon name="trash" class="size-14" />
          <span>{{ t('clap_clear') }}</span>
        </button>
      </div>
    </div>
  </section>

  <!-- Separate Wave classifier background indexing -->
  <section class="ui-panel mt-24" data-testid="wave-indexing-panel">
    <div class="flex flex-wrap items-start justify-between gap-16">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-10">
          <h2 class="m-0 text-title3 font-bold tracking-heading">{{ t('wave_indexing_title') }}</h2>
          <span
            class="inline-flex items-center gap-7 rounded-full border px-10 py-3 text-caption font-semibold"
            :class="
              waveBusy
                ? 'border-accent/40 bg-accent/10 text-accent'
                : waveIndexingState.status === 'error'
                  ? 'border-danger/30 bg-danger/10 text-danger'
                  : 'border-line bg-soft text-secondary'
            "
          >
            <span
              class="size-7 rounded-full"
              :class="
                waveBusy ? 'animate-pulse bg-accent' : waveIndexingState.status === 'error' ? 'bg-danger' : 'bg-muted'
              "
              aria-hidden="true"
            />
            {{ waveStatusLabel }}
          </span>
          <span
            class="inline-flex items-center rounded-full border border-line bg-soft px-10 py-3 text-caption text-secondary"
          >
            {{ waveDownloadLabel }}
          </span>
        </div>
        <p class="mt-10 mb-0 text-footnote break-words text-muted">{{ t('wave_indexing_description') }}</p>
        <p class="mt-4 mb-0 text-caption break-words text-muted">{{ t('wave_indexing_text_note') }}</p>
        <label class="mt-12 flex items-start gap-8 text-footnote text-ink">
          <input
            type="checkbox"
            data-testid="wave-indexing-enabled"
            :checked="waveIndexingState.enabled"
            class="mt-3 accent-progress-fill"
            @change="onWaveToggle"
          />
          <span>
            <strong class="font-medium">{{ t('wave_indexing_enabled') }}</strong>
            <small class="mt-2 block text-caption text-muted">{{ t('wave_indexing_enabled_note') }}</small>
          </span>
        </label>
      </div>

      <div class="flex flex-wrap items-center gap-8">
        <button
          type="button"
          data-testid="wave-indexing-toggle-run"
          :disabled="!waveIndexingState.enabled || waveIndexingState.total === 0"
          class="ui-pill bg-strong text-strong-ink hover:bg-strong-hover disabled:opacity-40"
          @click="toggleWaveRun"
        >
          <UiIcon :name="waveBusy ? 'pause' : 'play'" filled class="size-15" />
          <span>{{ wavePrimaryLabel }}</span>
        </button>
        <button
          v-if="waveIndexingState.failed > 0"
          type="button"
          class="ui-action"
          :disabled="!waveIndexingState.enabled || waveBusy"
          @click="onWaveRetry"
        >
          <UiIcon name="refresh" class="size-15" />
          <span>{{ t('wave_indexing_retry', { count: waveIndexingState.failed }) }}</span>
        </button>
        <button
          type="button"
          class="ui-action"
          :disabled="!waveIndexingState.enabled || waveBusy"
          @click="onWaveRescan"
        >
          <UiIcon name="refresh" class="size-15" />
          <span>{{ t('wave_indexing_rescan') }}</span>
        </button>
      </div>
    </div>

    <div class="mt-18">
      <div class="flex items-baseline justify-between gap-12">
        <span class="text-title3 font-bold tabular-nums">{{ waveIndexingState.percent }}%</span>
        <span class="text-footnote text-muted tabular-nums">
          {{ t('wave_indexing_progress', { complete: waveIndexingState.complete, total: waveIndexingState.total }) }}
          ·
          {{
            t('wave_indexing_remaining', { remaining: waveIndexingState.remaining, failed: waveIndexingState.failed })
          }}
        </span>
      </div>
      <div class="mt-8 h-10 overflow-hidden rounded-full bg-soft">
        <div
          class="h-full rounded-full bg-accent transition-all duration-300"
          :style="{ width: `${waveIndexingState.percent}%` }"
        />
      </div>
    </div>

    <div
      v-if="waveIndexingState.currentTitle"
      class="mt-14 truncate rounded-10 bg-soft px-12 py-8 text-caption text-secondary"
    >
      {{ t('wave_indexing_current', { title: waveIndexingState.currentTitle }) }}
    </div>
    <div
      v-if="waveIndexingState.lastError"
      class="border-danger/30 bg-danger/10 text-danger mt-10 rounded-10 border px-12 py-8 text-caption"
      data-testid="wave-indexing-error"
    >
      <div class="flex flex-wrap items-start justify-between gap-8">
        <span class="min-w-0 flex-1 break-words">{{ waveErrorSummary }}</span>
        <button
          type="button"
          data-testid="wave-indexing-retry-package"
          :disabled="!waveIndexingState.enabled || waveBusy"
          class="ui-action shrink-0 disabled:opacity-40"
          @click="onWaveRetry"
        >
          <UiIcon name="refresh" class="size-14" />
          <span>{{ t('wave_indexing_retry_package') }}</span>
        </button>
      </div>
      <template v-if="wavePackageError">
        <p class="mt-6 mb-0 break-words" data-testid="wave-indexing-recovery-device">
          {{ t('wave_indexing_error_recovery_device') }}
        </p>
        <p class="mt-6 mb-0 break-words" data-testid="wave-indexing-recovery-zip">
          {{ t('wave_indexing_error_recovery_zip') }}
        </p>
        <p v-if="isDev" class="mt-6 mb-0 break-words">
          {{ t('wave_indexing_error_recovery_dev') }}
          <code class="mt-4 block overflow-x-auto rounded-6 bg-black/10 px-8 py-6 font-mono text-caption"
            >npm run prepare:wave-models -- --out work/wave-models/wave-classifiers/v1 --profile lite</code
          >
        </p>
      </template>
    </div>
  </section>

  <!-- Generated mixes now live on Home -->
  <section class="ui-panel mt-24 flex flex-wrap items-center justify-between gap-14">
    <div class="min-w-0">
      <h2 class="m-0 text-title3 font-bold tracking-heading">Generated Mixes</h2>
      <p class="mt-4 mb-0 text-footnote text-muted">
        Personalized playlists (For You, Daily, Weekly, Recently Added, Weekday, Forgotten Favorites) now appear on Home
        and use your CLAP embeddings automatically.
      </p>
    </div>
    <RouterLink
      to="/"
      class="inline-flex shrink-0 items-center gap-6 rounded-full bg-soft px-16 py-8 text-body font-medium text-ink hover:bg-hover"
    >
      <span>Open Home</span>
      <UiIcon name="arrow" class="size-15" />
    </RouterLink>
  </section>

  <HostConfirmDialog
    :open="clearDialogOpen"
    :title="t('clap_clear_title')"
    :message="t('clap_clear_confirm', { profile: activeProfileLabel })"
    :detail="t('clap_clear_detail')"
    :confirm-label="t('clap_clear_confirm_action')"
    :busy="clearing"
    @confirm="confirmClear"
    @close="closeClearDialog"
  />
</template>
