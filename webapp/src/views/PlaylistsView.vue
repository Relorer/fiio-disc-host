<script setup lang="ts">
import LibraryGrid from '../components/collection/LibraryGrid.vue'
import { computed } from 'vue'
import PlaylistCover from '../layout/PlaylistCover.vue'
import CoverCardSkeleton from '../components/collection/CoverCardSkeleton.vue'
import CollectionHeading from './CollectionHeading.vue'
import { useRouter } from 'vue-router'
import { t } from '../i18n'
import { playInBrowser } from '../stores/browser'
import { connection } from '../stores/connection'
import { hostState } from '../stores/hostState'
import { allTracks, library } from '../stores/library'
import { openPlaylistDialog } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import { countLine, playlistRoute } from './captions'
import { playFrom } from './playAlbum'
import CollectionGate from './CollectionGate.vue'
import AutoPlaylistsSection from './AutoPlaylistsSection.vue'
import { autoPlaylists } from '../stores/autoPlaylists'

const items = computed(() => library.playlists)
const skeletonCards = computed(() => Math.max(1, Math.min(library.summary?.playlists ?? 4, 8)))

const router = useRouter()
const cards = computed(() =>
  connection.mediaServer
    ? hostState.playlists.map((pl) => ({
        id: pl.id,
        name: pl.name,
        count: pl.paths.length,
        paths: pl.paths,
        mixId: pl.mixId,
        generated: pl.generated,
        to: { name: 'hostPlaylist', params: { id: pl.id } },
      }))
    : items.value.map((pl) => ({
        id: pl.id,
        name: pl.name,
        count: pl.trackCount,
        paths: [] as string[],
        mixId: undefined,
        generated: false,
        to: playlistRoute(pl.id),
      })),
)
function play(card: (typeof cards.value)[number]) {
  if (!connection.mediaServer) {
    void playFrom({ kind: 'playlist', name: card.name })
    return
  }
  const byPath = new Map(allTracks.value.map((tr) => [tr.path, tr]))
  const tracks = card.paths.flatMap((path) => byPath.get(path) ?? [])
  if (tracks.length) playInBrowser(tracks, 0)
  else void router.push(card.to)
}
</script>
<template>
  <component :is="connection.mediaServer ? 'div' : CollectionGate" :count="cards.length">
    <template v-if="!connection.mediaServer" #heading="{ loading }">
      <CollectionHeading :title="t('playlists')" :meta="loading ? null : countLine(false, cards.length)">
        <UiPillButton icon="playlist" variant="secondary" @click="openPlaylistDialog({ mode: 'create' })">{{
          t('new_playlist')
        }}</UiPillButton>
      </CollectionHeading>
    </template>
    <template v-if="!connection.mediaServer" #skeleton
      ><LibraryGrid class="playlist-grid"
        ><CoverCardSkeleton v-for="n in skeletonCards" :key="n" :lines="1" /></LibraryGrid
    ></template>
    <CollectionHeading v-if="connection.mediaServer" :title="t('playlists')" :meta="countLine(false, cards.length)">
      <UiPillButton icon="playlist" @click="openPlaylistDialog({ mode: 'create' })">{{
        t('new_playlist')
      }}</UiPillButton>
    </CollectionHeading>
    <p v-if="!cards.length" class="ui-empty">{{ t('playlist_empty') }}</p>
    <LibraryGrid class="playlist-grid">
      <article v-for="card in cards" :key="card.id" class="group relative min-w-0">
        <RouterLink :to="card.to" :aria-label="t('open_item', { name: card.name })" class="block rounded-12">
          <div class="aspect-square overflow-hidden rounded-12 bg-soft">
            <PlaylistCover :name="card.name" :paths="card.paths" :mix-id="card.mixId" />
          </div>
          <h2 class="mt-10 truncate text-body font-semibold" :title="card.name">{{ card.name }}</h2>
          <p class="mt-4 flex min-h-20 items-center gap-6 text-footnote text-muted">
            <span class="truncate">{{ t('track_count', { count: card.count }) }}</span>
            <span
              v-if="card.generated && card.mixId"
              class="inline-flex shrink-0 items-center gap-4 rounded-full bg-soft px-7 py-2 text-caption2 font-medium"
              :title="t('pl_auto')"
            >
              <UiIcon name="refresh" class="size-11" />{{ t('pl_badge') }}
            </span>
          </p>
        </RouterLink>
        <button
          v-if="card.count"
          type="button"
          class="absolute top-10 right-10 grid size-36 place-items-center rounded-full bg-black/55 text-white hover:bg-black/80"
          :aria-label="t('play_item', { name: card.name })"
          @click="play(card)"
        >
          <UiIcon name="play" filled class="size-14" />
        </button>
      </article>
    </LibraryGrid>
  </component>
  <AutoPlaylistsSection v-if="autoPlaylists.available" />
</template>

<style scoped>
@media (width > 800px) {
  .playlist-grid {
    --expanded-content-width: calc(
      min(var(--workspace-max-width), 100vw - var(--sidebar-open-width) - var(--workspace-panel)) - 2 *
        var(--workspace-gutter)
    );
    max-inline-size: var(--expanded-content-width);
  }

  @supports (grid-template-columns: repeat(round(down, calc(350px / 175px), 1), minmax(0, 1fr))) {
    .playlist-grid {
      /* Keep the same columns in both sidebar states so the covers resize continuously. */
      --playlist-columns: max(
        1,
        round(
          down,
          calc(
            (var(--expanded-content-width) + var(--library-tile-gap)) /
              (var(--library-tile-min) + var(--library-tile-gap))
          ),
          1
        )
      );
      grid-template-columns: repeat(var(--playlist-columns), minmax(0, 1fr));
      max-inline-size: none;
    }
  }
}
</style>
