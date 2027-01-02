<script setup lang="ts">
/**
 * Application shell after the reference layout: skip link, fixed sidebar,
 * scrolling workspace (top bar, view), fixed player (only while a track is
 * observed), listening panel, dialogs, toast.
 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch, watchEffect } from 'vue'
import { t } from './i18n'
import { useRoute } from 'vue-router'
import { navigationSection, sectionOf } from './router'
import CollectionTabs from './layout/CollectionTabs.vue'
import AppPlayerBar from './layout/AppPlayerBar.vue'
import UsbSetup from './layout/UsbSetup.vue'
import AppSidebar from './layout/AppSidebar.vue'
import AppToast from './layout/AppToast.vue'
import AppTopbar from './layout/AppTopbar.vue'
import ListeningPanel from './layout/ListeningPanel.vue'
import MiniPlayer from './layout/MiniPlayer.vue'
import './layout/mediaSession'
import './layout/documentTitle'
import './layout/favicon'
import './stores/appearance'
import { snowfall } from './stores/appearance'
// combined-008: disliked tracks (and their skip rule) and pins follow the store once health reports it.
import './stores/disliked'
import './stores/pins'
import { onCardIndexApplied, onCardScanState, type CardScanState } from './cardmode/client'
import { lookupTrackMedia } from './cardmode/mediaSync'
import { createHostCoverAutoLookup } from './cardmode/hostCoverAutoLookup'
import { detectPodcastsApp, importPodcastsAppSubscriptions } from './cardmode/podcasts'
import { browserLookupSnapshot, browserTrack, restoreBrowserSession } from './stores/browser'
import { connection, probeGateway, resumeAfterReload } from './stores/connection'
import { coverFor, loadEnrichment } from './stores/enrichment'
import { checkSubscriptions } from './stores/podcastDownloads'
import { hostState, isPodcastSubscribed, loadHostState, normalizeMirrorUrl, subscribePodcast } from './stores/hostState'
import { mirrorConfigId } from './lib/mediaLookup'
import { startStatsTracker } from './stores/stats'
import { autoResumeInterruptedUploads } from './stores/uploads'
import { restoreClapIndex } from './stores/clap'
import { startDurationIndex } from './stores/durations'
import { loadArtistPictures } from './stores/artistPictures'
import { loadCollection, loadLibraryFacts, loadSavedCollection } from './stores/library'
import { output, setSide } from './stores/output'
import { playerVisible } from './stores/playback'
import { ui } from './stores/ui'
import { handleShortcut } from './views/shortcuts'
import { readLocalAccess } from './stores/localAccess'

/* Lazy-loaded overlays and dialogs to shrink the initial JS bundle. */
const ImportDialog = defineAsyncComponent(() => import('./layout/ImportDialog.vue'))
const KaraokeMode = defineAsyncComponent(() => import('./layout/KaraokeMode.vue'))
const VisualizerMode = defineAsyncComponent(() => import('./layout/VisualizerMode.vue'))
const CoverViewer = defineAsyncComponent(() => import('./layout/CoverViewer.vue'))
const HostPlaylistDialog = defineAsyncComponent(() => import('./layout/HostPlaylistDialog.vue'))
const PlaylistDialog = defineAsyncComponent(() => import('./layout/PlaylistDialog.vue'))
const SearchPalette = defineAsyncComponent(() => import('./layout/SearchPalette.vue'))
const SoundDialog = defineAsyncComponent(() => import('./layout/SoundDialog.vue'))
const TrackMenuDialog = defineAsyncComponent(() => import('./layout/TrackMenuDialog.vue'))
const SnowOverlay = defineAsyncComponent(() => import('./layout/SnowOverlay.vue'))

const currentRoute = useRoute()

const cardScan = ref<CardScanState>({ phase: 'idle', done: 0, total: 0, deviceId: '', cardId: '', revision: '' })
let stopScanWatch: (() => void) | null = null
let stopIndexWatch: (() => void) | null = null

/** The bar shows while the player has a track, and always on this browser's side: it holds the switch back. */
const barVisible = computed(() => playerVisible.value || output.side === 'browser')
// Auto-lookup missing cover & lyrics when a track plays in Host mode (with 3-day retry cooldown).
// Saved mirror changes retry the current track (cover only); drafts and the
// initial Host-state application do not trigger another lookup.
const hostMirrorConfig = computed(() =>
  mirrorConfigId([...new Set(hostState.settings.invidiousMirrors.map(normalizeMirrorUrl).filter(Boolean))]),
)
const hostCoverLookup = createHostCoverAutoLookup({
  mediaServer: () => connection.mediaServer,
  activePath: () => browserTrack.value?.path ?? null,
  loadHostState,
  snapshot: (path) => {
    const track = browserTrack.value
    if (!track || track.path !== path) return null
    return browserLookupSnapshot(track)
  },
  // A cached cover is only a positive hint: lookupTrackMedia checks the
  // store and card before any network request.
  hasCover: (track) => Boolean(coverFor(track)),
  mirrorsConfig: () => hostMirrorConfig.value,
  lookup: (track, options) => lookupTrackMedia(track, options),
})
watch(
  () => [connection.mediaServer, browserTrack.value?.path] as const,
  ([mediaServer, path]) => hostCoverLookup.sync(mediaServer, path ?? null),
  { immediate: true },
)
watch(hostMirrorConfig, (config) => hostCoverLookup.mirrorsChanged(config))

// A player that becomes unreachable keeps the shown collection as a saved copy.
watch(
  () => connection.gateway,
  (reachable) => {
    if (reachable === false) void loadSavedCollection()
  },
)

function skipToContent(event: MouseEvent): void {
  event.preventDefault()
  document.getElementById('main')?.focus()
}

function checkVisiblePodcasts() {
  void checkSubscriptions()
}
function checkVisibleClap() {
  if (document.hidden) return
  void restoreClapIndex()
}
function checkOnlineClap() {
  void restoreClapIndex()
}
let subscriptionTimer: ReturnType<typeof setInterval> | undefined
onMounted(async () => {
  document.addEventListener('keydown', handleShortcut)
  document.addEventListener('visibilitychange', checkVisibleClap)
  window.addEventListener('online', checkOnlineClap)
  // Restore the CLAP index from Host regardless of auto-indexing; non-blocking.
  void restoreClapIndex()
  let lastRefreshPhase: CardScanState['phase'] = 'idle'
  let lastRefreshedRev = ''
  stopScanWatch = onCardScanState((next) => {
    const prev = lastRefreshPhase
    lastRefreshPhase = next.phase
    cardScan.value = next
    // Refresh the library view once a background card-mode scan finishes updating tags.
    if (prev === 'scanning' && next.phase === 'ready' && next.revision !== lastRefreshedRev) {
      lastRefreshedRev = next.revision
      void loadCollection(true)
    }
  })
  // Incremental card edits (uploads, SoundCloud downloads, tag writes) update
  // the live card library without a scanning phase: refresh the open tab's
  // collection so UI, CLAP and Wave see the new tracks without a reload.
  stopIndexWatch = onCardIndexApplied(() => void loadCollection(true))
  void readLocalAccess()
  void loadHostState()
  startStatsTracker()
  void autoResumeInterruptedUploads()
  void startDurationIndex()
  void loadEnrichment()
  void loadArtistPictures()
  // Stale-while-revalidate: show saved collection immediately before network probe finishes.
  void loadSavedCollection()
  if (await probeGateway()) {
    // A reachable Host may have been the first moment the card map is readable.
    void restoreClapIndex()
    if (connection.mediaServer) {
      // The Host is a pure media server: no control session to resume, and
      // tracks play in this browser straight away.
      setSide('browser')
      restoreBrowserSession()
      // Auto-sync subscriptions from fiio-disc-podcasts on startup (best-effort, non-blocking).
      void detectPodcastsApp().then(async (st) => {
        if (st.installed && st.hasLibrary) {
          const subs = await importPodcastsAppSubscriptions()
          for (const s of subs) {
            if (!isPodcastSubscribed(s.feedUrl)) await subscribePodcast(s)
          }
        }
      })
    } else {
      // A tab that was connected before its reload takes control back (reads only).
      void resumeAfterReload()
    }
    await loadLibraryFacts()
    await loadCollection()
    if (connection.mediaServer) {
      await loadHostState()
      void checkSubscriptions()
      document.addEventListener('visibilitychange', checkVisiblePodcasts)
      subscriptionTimer = setInterval(checkVisiblePodcasts, 60000)
    }
  } else {
    // The player is unreachable: browse the saved copy, labelled with its date.
    await loadSavedCollection()
  }
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleShortcut)
  document.removeEventListener('visibilitychange', checkVisibleClap)
  window.removeEventListener('online', checkOnlineClap)
  document.removeEventListener('visibilitychange', checkVisiblePodcasts)
  clearInterval(subscriptionTimer)
  stopScanWatch?.()
  hostCoverLookup.dispose()
  stopIndexWatch?.()
})
// The player's height drives the layout through --player (styles/main.css).
watchEffect(() => {
  document.documentElement.dataset.player = barVisible.value ? 'shown' : 'hidden'
})
// A full-window overlay leaves the page behind it without a scrollbar or its gutter (styles/main.css).
watchEffect(() => {
  document.documentElement.classList.toggle('overlay-open', ui.karaoke || ui.visualizer)
})
</script>

<template>
  <SnowOverlay v-if="snowfall" />
  <a
    href="#main"
    class="fixed -top-100 left-10 z-100 bg-white p-10 text-[#242521] focus:top-10"
    @click="skipToContent"
    >{{ t('skip_to_content') }}</a
  >
  <AppSidebar :scan="cardScan" />
  <div
    id="workspace"
    class="relative isolate mr-(--workspace-panel) ml-(--sidebar) min-h-screen pb-(--player) [--workspace-panel:0px] listening:[--workspace-panel:380px]"
    :class="{ 'listening-open': ui.panel, 'album-detail': currentRoute.name === 'album' }"
  >
    <AppTopbar />
    <main
      id="main"
      tabindex="-1"
      class="mx-auto max-w-(--workspace-max-width) px-(--workspace-gutter) pt-14 pb-36 outline-none [--workspace-gutter:44px] [--workspace-max-width:1680px] wide:pt-18 wide:pb-48 wide:[--workspace-gutter:60px] compact:pt-14 compact:[--workspace-gutter:26px] phone:pt-10 phone:pb-28 phone:[--workspace-gutter:18px] listening:[--workspace-gutter:30px]"
    >
      <UsbSetup />
      <CollectionTabs
        v-if="
          currentRoute.name !== 'album' &&
          navigationSection(currentRoute.name) === 'music' &&
          sectionOf(currentRoute.name) !== currentRoute.name
        "
        class="ui-stack-gap"
      />
      <RouterView v-slot="{ Component, route }">
        <KeepAlive :max="12">
          <component :is="Component" :key="navigationSection(route.name) === 'transfers' ? '/transfers' : route.path" />
        </KeepAlive>
      </RouterView>
    </main>
  </div>
  <AppPlayerBar v-if="barVisible" class="app-player-bar" />
  <ListeningPanel />
  <SearchPalette />
  <TrackMenuDialog />
  <SoundDialog />
  <ImportDialog />
  <HostPlaylistDialog
    v-if="connection.mediaServer && (ui.playlistDialog?.mode === 'add' || ui.playlistDialog?.mode === 'create')"
    :dialog="ui.playlistDialog"
  />
  <PlaylistDialog v-else />
  <KaraokeMode v-if="ui.karaoke" />
  <VisualizerMode v-if="ui.visualizer" />
  <MiniPlayer />
  <CoverViewer />
  <AppToast />
</template>
