<script setup lang="ts">
import { computed, ref } from 'vue'
import CoverCard from '../components/collection/CoverCard.vue'
import CoverCardSkeleton from '../components/collection/CoverCardSkeleton.vue'
import CoverGrid from '../components/collection/CoverGrid.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { formatDuration, type LibraryTrack } from '../domain/track'
import { t } from '../i18n'
import { playInBrowser } from '../stores/browser'
import { connection } from '../stores/connection'
import {
  addTrackToHostPlaylist,
  createHostPlaylist,
  deleteHostPlaylist,
  hostState,
  moveTrackInHostPlaylist,
  removeTrackFromHostPlaylist,
  renameHostPlaylist,
} from '../stores/hostState'
import { allTracks, library } from '../stores/library'
import { openPlaylistDialog } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import { countLine, playlistLines, playlistRoute } from './captions'
import { playFrom } from './playAlbum'
import CollectionGate from './CollectionGate.vue'
import AutoPlaylistsSection from './AutoPlaylistsSection.vue'
import { autoPlaylists } from '../stores/autoPlaylists'

const items = computed(() => library.playlists)
const skeletonCards = computed(() => Math.max(1, Math.min(library.summary?.playlists ?? 4, 8)))

// Host mode playlist management (synced to .fiio-disc-host/state.json + /Playlists/*.m3u8).
const newName = ref('')
const selectedId = ref<string | null>(null)
const renameDraft = ref('')
const addFilter = ref('')

const trackMap = computed(() => new Map(allTracks.value.flatMap((tr) => (tr.path ? [[tr.path, tr] as const] : []))))
const selectedPlaylist = computed<{ readonly id: string; readonly name: string; readonly paths: readonly string[]; readonly updatedAt: number } | null>(
  () => hostState.playlists.find((p) => p.id === selectedId.value) ?? hostState.playlists[0] ?? null,
)
const selectedTracks = computed<LibraryTrack[]>(() =>
  (selectedPlaylist.value?.paths ?? []).map((p) => trackMap.value.get(p)).filter((tr): tr is LibraryTrack => Boolean(tr)),
)
const addCandidates = computed(() => {
  const existing = new Set(selectedPlaylist.value?.paths ?? [])
  const q = addFilter.value.trim().toLowerCase()
  return allTracks.value
    .filter((tr) => tr.path && !existing.has(tr.path))
    .filter(
      (tr) =>
        !q ||
        tr.title.toLowerCase().includes(q) ||
        (tr.artist ?? '').toLowerCase().includes(q) ||
        (tr.album ?? '').toLowerCase().includes(q),
    )
    .slice(0, 15)
})

async function handleCreate(): Promise<void> {
  const created = await createHostPlaylist(newName.value)
  if (created) {
    newName.value = ''
    selectedId.value = created.id
    renameDraft.value = created.name
  }
}

function selectPlaylist(pl: { readonly id: string; readonly name: string }): void {
  selectedId.value = pl.id
  renameDraft.value = pl.name
}

async function handleRename(): Promise<void> {
  if (!selectedPlaylist.value) return
  await renameHostPlaylist(selectedPlaylist.value.id, renameDraft.value)
}

async function handleDelete(pl: { readonly id: string }): Promise<void> {
  await deleteHostPlaylist(pl.id)
  if (selectedId.value === pl.id) selectedId.value = null
}
</script>

<template>
  <template v-if="connection.mediaServer">
    <ViewHeading
      :eyebrow="t('my_collection')"
      :title="t('playlists')"
      :meta="`${hostState.playlists.length} playlists · synced to /Playlists/*.m3u8`"
    />

    <form class="mb-20 flex max-w-520 gap-10" @submit.prevent="handleCreate">
      <input
        v-model="newName"
        type="text"
        placeholder="New playlist name"
        class="min-w-0 flex-1 rounded-10 border border-line bg-raised px-14 py-9 text-body text-ink"
      />
      <UiPillButton type="submit" :disabled="!newName.trim()">Create</UiPillButton>
    </form>

    <div class="grid min-w-0 grid-cols-[240px_minmax(0,1fr)] gap-20 compact:grid-cols-1">
      <aside class="grid min-w-0 content-start gap-8">
        <p v-if="!hostState.playlists.length" class="m-0 text-footnote text-muted">No playlists yet.</p>
        <button
          v-for="pl in hostState.playlists"
          :key="pl.id"
          type="button"
          class="flex items-center justify-between gap-8 rounded-10 border px-14 py-10 text-left"
          :class="
            selectedPlaylist?.id === pl.id
              ? 'border-accent bg-selected font-semibold text-ink'
              : 'border-line bg-raised text-ink hover:bg-soft'
          "
          @click="selectPlaylist(pl)"
        >
          <span class="flex min-w-0 items-center gap-6">
            <span class="truncate">{{ pl.name }}</span>
            <span
              v-if="pl.generated"
              class="shrink-0 rounded-full bg-soft px-6 py-1 text-[10px] font-semibold tracking-wide text-muted uppercase"
            >
              auto
            </span>
          </span>
          <span class="text-caption text-muted tabular-nums">{{ pl.paths.length }}</span>
        </button>
      </aside>

      <section
        v-if="selectedPlaylist"
        class="grid min-w-0 content-start gap-16 overflow-hidden rounded-14 border border-line bg-raised p-18"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-10">
          <input
            v-model="renameDraft"
            type="text"
            class="min-w-0 flex-1 rounded-8 border border-line bg-surface px-12 py-7 text-body text-ink"
            @keyup.enter="handleRename"
          />
          <button
            type="button"
            class="rounded-8 border border-line bg-surface px-12 py-7 text-footnote hover:bg-hover"
            @click="handleRename"
          >
            Rename
          </button>
          <UiPillButton :disabled="!selectedTracks.length" @click="playInBrowser(selectedTracks, 0)">
            <UiIcon name="play" filled class="size-14" />
            <span>Play</span>
          </UiPillButton>
          <button
            type="button"
            class="rounded-8 border border-line bg-surface px-12 py-7 text-footnote text-accent hover:bg-hover"
            @click="handleDelete(selectedPlaylist)"
          >
            Delete
          </button>
        </div>

        <div
          v-if="selectedTracks.length"
          class="divide-y divide-line overflow-hidden rounded-10 border border-line bg-surface"
        >
          <div
            v-for="(track, idx) in selectedTracks"
            :key="`${track.path}-${idx}`"
            class="flex items-center gap-10 px-12 py-8 hover:bg-soft"
          >
            <button
              type="button"
              class="grid size-28 shrink-0 place-items-center rounded-full bg-raised hover:bg-accent hover:text-white"
              @click="playInBrowser(selectedTracks, idx)"
            >
              <UiIcon name="play" filled class="size-12 translate-x-0.5" />
            </button>
            <div class="min-w-0 flex-1">
              <p class="m-0 truncate text-body font-medium">{{ track.title }}</p>
              <p class="m-0 truncate text-caption text-muted">{{ track.artist || '—' }}</p>
            </div>
            <span class="w-44 shrink-0 text-right text-caption text-muted tabular-nums">{{
              formatDuration(track.durationMs) ?? '--:--'
            }}</span>
            <button
              type="button"
              class="px-4 text-footnote text-muted hover:text-ink"
              :disabled="idx === 0"
              aria-label="Move up"
              @click="moveTrackInHostPlaylist(selectedPlaylist.id, idx, idx - 1)"
            >
              ↑
            </button>
            <button
              type="button"
              class="px-4 text-footnote text-muted hover:text-ink"
              :disabled="idx === selectedTracks.length - 1"
              aria-label="Move down"
              @click="moveTrackInHostPlaylist(selectedPlaylist.id, idx, idx + 1)"
            >
              ↓
            </button>
            <button
              type="button"
              class="px-6 text-footnote text-accent hover:underline"
              @click="track.path && removeTrackFromHostPlaylist(selectedPlaylist.id, track.path)"
            >
              ×
            </button>
          </div>
        </div>
        <p v-else class="m-0 text-footnote text-muted">No tracks in this playlist yet.</p>

        <div class="min-w-0 border-t border-line pt-14">
          <p class="mt-0 mb-8 text-footnote font-semibold">Add tracks</p>
          <input
            v-model="addFilter"
            type="text"
            placeholder="Filter tracks by title, artist, album…"
            class="mb-10 w-full min-w-0 rounded-8 border border-line bg-surface px-12 py-7 text-footnote text-ink"
          />
          <div class="grid max-h-240 min-w-0 gap-4 overflow-x-hidden overflow-y-auto">
            <button
              v-for="cand in addCandidates"
              :key="cand.path ?? cand.id"
              type="button"
              class="flex min-w-0 items-center justify-between gap-10 overflow-hidden rounded-8 px-10 py-6 text-left text-footnote hover:bg-soft"
              @click="cand.path && addTrackToHostPlaylist(selectedPlaylist.id, cand.path)"
            >
              <span class="min-w-0 flex-1 truncate"
                >{{ cand.title }} <span class="text-muted">— {{ cand.artist || '—' }}</span></span
              >
              <span class="shrink-0 text-accent">+ Add</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  </template>
  <CollectionGate v-else :count="items.length">
    <template #heading="{ loading }">
      <ViewHeading
        :eyebrow="t('my_collection')"
        :title="t('playlists')"
        :meta="loading ? null : countLine(false, items.length)"
      >
        <UiPillButton
          icon="playlist"
          variant="secondary"
          class="self-end"
          @click="openPlaylistDialog({ mode: 'create' })"
          >{{ t('new_playlist') }}</UiPillButton
        >
      </ViewHeading>
    </template>
    <template #skeleton>
      <CoverGrid><CoverCardSkeleton v-for="n in skeletonCards" :key="n" :lines="1" /></CoverGrid>
    </template>
    <CoverGrid>
      <CoverCard
        v-for="playlist in items"
        :key="playlist.id"
        :title="playlist.name"
        :to="playlistRoute(playlist.id)"
        :lines="playlistLines(playlist)"
        :open-label="t('open_item', { name: playlist.name })"
        :play-label="t('play_item', { name: playlist.name })"
        @play="playFrom({ kind: 'playlist', name: playlist.name })"
      />
    </CoverGrid>
  </CollectionGate>
  <!-- Combined-009: the page's automatic playlists, M3U lists the player plays by itself. -->
  <AutoPlaylistsSection v-if="autoPlaylists.available" />
</template>
