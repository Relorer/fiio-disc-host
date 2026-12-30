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
import SidebarToggle from './layout/SidebarToggle.vue'
import AppToast from './layout/AppToast.vue'
import HomeBackdrop from './layout/HomeBackdrop.vue'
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
import { onCardScanState, type CardScanState } from './cardmode/client'
import { lookupTrackMedia } from './cardmode/mediaSync'
import { detectPodcastsApp, importPodcastsAppSubscriptions } from './cardmode/podcasts'
import { browserTrack, restoreBrowserSession } from './stores/browser'
import { connection, probeGateway, resumeAfterReload } from './stores/connection'
import { coverFor, loadEnrichment, setCustomCover } from './stores/enrichment'
import { checkSubscriptions } from './stores/podcastDownloads'
import { isPodcastSubscribed, loadHostState, subscribePodcast } from './stores/hostState'
import { startStatsTracker } from './stores/stats'
import { autoResumeInterruptedUploads } from './stores/uploads'
import { hydrateClapIndex, isClapAutoIndexEnabled } from './stores/clap'
import { startDurationIndex } from './stores/durations'
import { loadArtistPictures } from './stores/artistPictures'
import { loadCollection, loadLibraryFacts, loadSavedCollection } from './stores/library'
import { output, setSide } from './stores/output'
import { playerVisible } from './stores/playback'
import { ui } from './stores/ui'
import { handleShortcut } from './views/shortcuts'
import { readLocalAccess } from './stores/localAccess'

/* Lazy-loaded overlays and dialogs to shrink the initial JS bundle. */
const ConnectionDialog = defineAsyncComponent(() => import('./layout/ConnectionDialog.vue'))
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

/** The bar shows while the player has a track, and always on this browser's side: it holds the switch back. */
const barVisible = computed(() => playerVisible.value || output.side === 'browser')
// Auto-lookup missing cover & lyrics when a track plays in Host mode (with 3-day retry cooldown).
watch(
  () => browserTrack.value?.path,
  (path) => {
    const track = browserTrack.value
    if (!connection.mediaServer || !path || !track) return
    const hasCover = Boolean(coverFor(track))
    void lookupTrackMedia(
      {
        path,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
      },
      {
        hasCover,
        hasLyrics: false,
        onCover: (blob) => void setCustomCover({ path, album: track.album, artist: track.artist }, blob),
      },
    )
  },
)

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

function checkVisiblePodcasts(){
  void checkSubscriptions()
}
let subscriptionTimer: ReturnType<typeof setInterval> | undefined
onMounted(async () => {
  document.addEventListener('keydown', handleShortcut)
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
  void readLocalAccess()
  void loadHostState()
  startStatsTracker()
  void autoResumeInterruptedUploads()
  if (isClapAutoIndexEnabled()) void hydrateClapIndex()
  void startDurationIndex()
  void loadEnrichment()
  void loadArtistPictures()
  // Stale-while-revalidate: show saved collection immediately before network probe finishes.
  void loadSavedCollection()
  if (await probeGateway()) {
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
  document.removeEventListener('visibilitychange', checkVisiblePodcasts)
  clearInterval(subscriptionTimer)
  stopScanWatch?.()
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
  <SidebarToggle />
  <div
    id="workspace"
    class="relative isolate ml-(--sidebar) min-h-screen pb-(--player) listening:mr-380"
    :class="{ 'listening-open': ui.panel, 'album-detail': currentRoute.name === 'album' }"
  >
    <HomeBackdrop v-if="currentRoute.name === 'home'" />
    <AppTopbar />
    <main
      id="main"
      tabindex="-1"
      class="mx-auto max-w-1680 px-44 pt-14 pb-36 outline-none wide:px-60 wide:pt-18 wide:pb-48 compact:px-26 compact:pt-14 phone:px-18 phone:pt-10 phone:pb-28 listening:px-30"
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
  <AppPlayerBar v-if="barVisible" />
  <ListeningPanel />
  <SearchPalette />
  <ConnectionDialog v-if="!connection.mediaServer" />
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
