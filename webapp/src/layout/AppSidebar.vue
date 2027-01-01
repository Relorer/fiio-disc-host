<script setup lang="ts">
/** Navigation that collapses to an icon rail and becomes a bottom bar on phones. */
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import type { CardScanState } from '../cardmode/client'
import BrandLogo from '../components/brand/BrandLogo.vue'
import { t } from '../i18n'
import { visibleSections, navigationSection } from '../router'
import { connection } from '../stores/connection'
import { imports } from '../stores/imports'
import { runFlag } from '../stores/runFlag'
import { narrowWindow, railShown, sidebarRail, toggleSidebar } from '../stores/sidebar'
import { activePodcastCount } from '../stores/podcastDownloads'
import { activeUploadCount } from '../stores/uploads'
import { activeSoundCloudCount } from '../stores/soundcloud'
import { activeYouTubeCount, youtubeConfigured } from '../stores/youtube'
import UiIcon from '../ui/UiIcon.vue'

const props = defineProps<{ scan: CardScanState }>()
const scanPercent = computed(() =>
  props.scan.total > 0 ? Math.min(100, Math.floor((props.scan.done / props.scan.total) * 100)) : 0,
)
const navItem =
  'group relative my-3 flex w-full items-center gap-12 rounded-12 px-11 py-11 compact:px-15 text-left font-medium min-[541px]:whitespace-nowrap text-ink hover:bg-hover hover:text-ink aria-[current=page]:bg-selected aria-[current=page]:font-semibold aria-[current=page]:text-ink rail:text-[0px] rail:mb-10 rail:justify-center rail:gap-0 rail:p-14 phone:m-0 phone:w-auto phone:min-w-0 phone:flex-1 phone:flex-col phone:gap-4 phone:rounded-none phone:px-1 phone:py-8 phone:text-[clamp(9px,2.6vw,10px)] phone:font-medium phone:text-muted phone:aria-[current=page]:bg-transparent phone:aria-[current=page]:text-secondary short:py-9 short:rail:mb-6 short:rail:py-9'
const route = useRoute()
// Live workspace reflows content during the sidebar slide. Routes whose pinned
// DetailHeading anchors to --sidebar keep the snapshot transition.
const liveSidebarLayout = computed(() =>
  [
    'home',
    'wave',
    'tracks',
    'playlists',
    'albums',
    'artists',
    'genres',
    'search',
    'movies',
    'series',
    'photos',
    'podcasts',
    'torrents',
    'podcastDownloads',
    'uploads',
    'stats',
    'board',
    'settings',
    'card',
    'cardFiles',
    'cardTrash',
    'cardState',
  ].includes(String(route.name ?? '')),
)
const boardPath = ref('/board')
watch(
  () => route.path,
  (path) => {
    if (route.name === 'board') boardPath.value = path
  },
  { immediate: true },
)
const sections = computed(() =>
  visibleSections(connection.mediaServer)
    .filter(({ name }) => name === 'albums' || name === 'movies' || navigationSection(name) === name)
    .map((section) => {
      if (section.name === 'albums')
        return { name: 'music', path: section.path, title: 'space_music', icon: 'music' } as const
      if (section.name === 'movies')
        return { name: 'media', path: section.path, title: 'media_section', icon: 'film' } as const
      return section
    }),
)
/**
 * Music on its way to the card or being scanned (it left the top bar, 2026-09-30), or the library's enrichment
 * going (2026-10-02): a dot on Card.
 */
const importActive = computed(() => imports.transferring || imports.scan.phase === 'scanning' || runFlag.active)
/** Active YouTube and SoundCloud downloads on the Music badge; SoundCloud works without Invidious mirrors. */
const musicActiveCount = computed(
  () => (youtubeConfigured.value ? activeYouTubeCount.value : 0) + activeSoundCloudCount.value,
)
</script>

<template>
  <aside
    :aria-label="t('main_navigation')"
    class="app-navigation fixed top-0 bottom-(--player) left-0 z-15 flex w-(--sidebar) [scrollbar-width:none] flex-col overflow-x-hidden overflow-y-auto border-line bg-paper px-16 pt-26 pb-18 compact:px-12 compact:pt-30 compact:pb-15 rail:px-10 rail:pt-26 phone:inset-x-0 phone:top-auto phone:bottom-0 phone:z-35 phone:block phone:h-58 phone:w-full phone:overflow-visible phone:border-t phone:bg-surface phone:p-0 [&::-webkit-scrollbar]:hidden"
  >
    <BrandLogo
      :label="t(narrowWindow ? 'disc_home' : sidebarRail ? 'sidebar_expand' : 'sidebar_collapse')"
      :expanded="narrowWindow ? undefined : !sidebarRail"
      @toggle="toggleSidebar(liveSidebarLayout)"
    />
    <span
      class="px-12 pt-10 pb-18 text-[8px] font-bold tracking-[1.7px] whitespace-nowrap text-muted compact:text-[7px] compact:tracking-[1px] rail:hidden slim:invisible short:pb-22"
      >YOUR MUSIC. YOUR SPACE.</span
    >
    <nav
      class="[scrollbar-width:none] min-[541px]:overflow-x-hidden min-[541px]:overflow-y-auto rail:mt-55 phone:m-0 phone:flex phone:h-full phone:justify-around short:rail:mt-44"
    >
      <template v-for="section in sections" :key="section.name">
        <p
          v-if="section.name === 'music' || section.name === 'board'"
          class="relative mx-14 mt-20 mb-6 text-caption2 font-semibold tracking-caps whitespace-nowrap text-muted rail:hidden phone:hidden short:mt-16 short:mb-8"
        >
          <span class="slim:invisible">{{ t(section.name === 'board' ? 'your_player' : 'my_collection') }}</span>
          <span
            aria-hidden="true"
            data-testid="sidebar-section-divider"
            class="absolute top-1/2 left-1/2 hidden h-px w-16 -translate-x-1/2 rounded-full bg-muted/50 slim:block"
          />
        </p>
        <RouterLink
          :to="section.name === 'board' ? boardPath : section.path"
          :title="railShown ? t(section.title) : undefined"
          :aria-current="navigationSection(route.name) === section.name ? 'page' : undefined"
          :class="[navItem, { 'phone:hidden': 'phone' in section }]"
        >
          <!-- Links in the ink, icons quieter, the current section's icon in the accent (owner, 2026-09-30, option B);
               the phone's tab bar keeps quiet labels. -->
          <UiIcon
            :name="section.icon"
            class="text-secondary group-aria-[current=page]:text-accent phone:size-19 phone:text-current"
          />
          <span class="slim:opacity-0 phone:opacity-100">{{ t(section.title) }}</span>
          <template v-if="section.name === 'music' && musicActiveCount">
            <span
              class="ml-auto rounded-full bg-accent px-7 py-2 text-[10px] leading-none font-bold text-white tabular-nums slim:hidden"
            >
              {{ musicActiveCount }}
            </span>
          </template>
          <template v-if="section.name === 'transfers' && (activeUploadCount || activePodcastCount)">
            <span
              class="ml-auto rounded-full bg-accent px-7 py-2 text-[10px] leading-none font-bold text-white tabular-nums slim:hidden"
            >
              {{ activeUploadCount + activePodcastCount }}
            </span>
            <i
              aria-hidden="true"
              class="hidden size-7 shrink-0 rounded-full bg-accent slim:absolute slim:top-10 slim:right-10 slim:block"
            />
          </template>
          <template v-if="section.name === 'card' && importActive">
            <span class="sr-only">, {{ t(runFlag.active ? 'state_run_going' : 'import_workflow') }}</span>
            <i
              aria-hidden="true"
              data-testid="card-import-dot"
              class="ml-auto size-7 shrink-0 rounded-full bg-accent slim:absolute slim:top-10 slim:right-10 slim:ml-0"
            />
          </template>
        </RouterLink>
      </template>
    </nav>
    <div
      v-if="scan.phase === 'scanning' && scan.total > 0"
      role="progressbar"
      :aria-label="t('library_indexing')"
      :aria-valuenow="scan.done"
      :aria-valuemax="scan.total"
      :title="`${t('library_indexing')} · ${scan.done} / ${scan.total}`"
      class="mt-auto shrink-0 px-14 pt-16 pb-6 text-caption2 text-muted slim:px-5 phone:pointer-events-none phone:absolute phone:inset-x-0 phone:top-0 phone:p-0"
    >
      <div class="mb-6 flex items-center justify-between gap-6 slim:justify-center phone:hidden">
        <span class="truncate slim:hidden">{{ t('library_indexing') }}</span>
        <span class="tabular-nums">{{ scanPercent }}%</span>
      </div>
      <div class="h-3 overflow-hidden rounded-full bg-line phone:h-2 phone:rounded-none">
        <div
          class="h-full rounded-full bg-secondary/60 transition-[width] duration-300 motion-reduce:transition-none"
          :style="{ width: `${scanPercent}%` }"
        />
      </div>
    </div>
  </aside>
</template>
