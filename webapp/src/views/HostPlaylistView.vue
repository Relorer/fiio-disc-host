<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '../i18n'
import {
  hostState,
  createHostPlaylist,
  renameHostPlaylist,
  deleteHostPlaylist,
  moveTrackInHostPlaylist,
  removeTrackFromHostPlaylist,
  safePlaylistFilename,
} from '../stores/hostState'
import { allTracks } from '../stores/library'
import { playInBrowser } from '../stores/browser'
import { openTrackMenu, toast } from '../stores/ui'
import { coverFor } from '../stores/enrichment'
import { formatDuration } from '../domain/track'
import { useCrumbs } from './crumbs'
import PlaylistCover from '../layout/PlaylistCover.vue'
import PlaylistTrackPicker from './PlaylistTrackPicker.vue'
import Artwork from '../components/artwork/Artwork.vue'
import UiActionMenu from '../ui/UiActionMenu.vue'
import UiIconButton from '../ui/UiIconButton.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import UiTextField from '../ui/UiTextField.vue'
const props = defineProps<{ id: string }>()
const router = useRouter()
const playlist = computed(() => hostState.playlists.find((pl) => pl.id === props.id))
useCrumbs(() => [{ text: t('playlists'), to: '/playlists' }, { text: playlist.value?.name ?? '' }])
const byPath = computed(() => new Map(allTracks.value.map((tr) => [tr.path, tr])))
const rows = computed(
  () =>
    playlist.value?.paths.flatMap((path, index) => {
      const track = byPath.value.get(path)
      return track ? [{ track, index, path }] : []
    }) ?? [],
)
const playable = computed(() => rows.value.map((row) => row.track))
const picking = ref(false)
const copying = ref(false)
async function saveCopy() {
  const source = playlist.value
  if (!source?.generated || !source.mixId || copying.value) return
  copying.value = true
  try {
    const taken = new Set(hostState.playlists.map((pl) => safePlaylistFilename(pl.name).toLowerCase()))
    const base = t('pl_copy_name', { name: source.name })
    let name = base
    for (let n = 2; taken.has(safePlaylistFilename(name).toLowerCase()); n++) name = base + ' ' + String(n)
    const copy = await createHostPlaylist(name, source.paths)
    if (!copy) return
    if (hostState.playlistSyncFailed) toast('pl_saved_local', true)
    if (router.currentRoute.value.name === 'hostPlaylist' && router.currentRoute.value.params.id === source.id) {
      await router.push({ name: 'hostPlaylist', params: { id: copy.id } })
    }
  } finally {
    copying.value = false
  }
}
const editing = ref(false)
const draft = ref('')
const duplicate = computed(() =>
  hostState.playlists.some(
    (pl) =>
      pl.id !== props.id &&
      safePlaylistFilename(pl.name).toLowerCase() === safePlaylistFilename(draft.value.trim()).toLowerCase(),
  ),
)
async function change(action: () => Promise<void>) {
  if (hostState.saving) return
  await action()
  if (hostState.playlistSyncFailed) toast('pl_saved_local', true)
}
async function actions(action: string) {
  const pl = playlist.value
  if (!pl) return
  if (action === 'rename') {
    draft.value = pl.name
    editing.value = true
  }
  if (action === 'delete' && window.confirm(t('playlist_delete_confirm', { name: pl.name }))) {
    await change(() => deleteHostPlaylist(props.id))
    if (!hostState.playlists.some((item) => item.id === props.id)) await router.push('/playlists')
  }
}
async function rename() {
  if (!draft.value.trim() || duplicate.value || hostState.saving) return
  await change(() => renameHostPlaylist(props.id, draft.value))
  editing.value = false
}
</script>
<template>
  <template v-if="playlist">
    <section class="mb-24 flex min-w-0 items-center gap-24 phone:flex-col phone:items-start phone:gap-14">
      <div class="size-180 shrink-0 overflow-hidden rounded-14 phone:size-120">
        <PlaylistCover :name="playlist.name" :paths="playlist.paths" :mix-id="playlist.mixId" />
      </div>
      <div class="grid max-w-full min-w-0 gap-12">
        <span class="text-caption2 font-semibold tracking-caps text-muted uppercase">{{
          t(playlist.generated ? 'kind_auto_playlist' : 'kind_playlist')
        }}</span>
        <form v-if="editing" class="grid gap-8" @submit.prevent="rename">
          <UiTextField v-model="draft" :label="t('playlist_name')" variant="pill" />
          <p v-if="duplicate" class="text-notice">{{ t('playlist_exists') }}</p>
          <div class="flex flex-wrap gap-8">
            <UiPillButton type="submit" :disabled="!draft.trim() || duplicate || hostState.saving">{{
              t('save')
            }}</UiPillButton
            ><UiPillButton variant="secondary" @click="editing = false">{{ t('cancel') }}</UiPillButton>
          </div>
        </form>
        <h1 v-else class="text-title1 font-bold tracking-title wrap-anywhere">{{ playlist.name }}</h1>
        <p class="text-footnote text-muted">
          {{ t('track_count', { count: playlist.paths.length }) }}
          <span v-if="playlist.paths.length > rows.length">
            · {{ t('pl_unavailable', { count: playlist.paths.length - rows.length }) }}</span
          >
        </p>
        <div class="flex flex-wrap items-center gap-8">
          <UiPillButton icon="play" :disabled="!rows.length" @click="playInBrowser(playable, 0)">{{
            t('listen_playlist')
          }}</UiPillButton>
          <UiPillButton
            v-if="playlist.generated && playlist.mixId"
            icon="add-music"
            variant="secondary"
            :disabled="copying || hostState.saving"
            @click="saveCopy"
            >{{ t('pl_save_copy') }}</UiPillButton
          >
          <UiPillButton icon="playlist" variant="secondary" @click="picking = true">{{
            t('pl_add_track')
          }}</UiPillButton>
          <UiActionMenu
            :label="t('more_actions')"
            :disabled="hostState.saving"
            :items="[
              { id: 'rename', label: t('rename'), icon: 'pencil' },
              { id: 'delete', label: t('delete'), icon: 'trash', danger: true },
            ]"
            @choose="actions"
          />
        </div>
        <p v-if="playlist.generated" class="text-footnote text-muted">{{ t('pl_auto') }}</p>
      </div>
    </section>
    <p v-if="!playlist.paths.length" class="ui-empty">{{ t('pl_empty') }}</p>
    <div
      v-for="({ track, path, index }, i) in rows"
      :key="String(index) + ':' + path"
      class="ui-media-row ui-line flex phone:gap-4"
    >
      <button
        class="flex min-w-0 flex-1 items-center gap-12 text-left"
        :aria-label="t('play_item', { name: track.title })"
        @click="playInBrowser(playable, i)"
      >
        <span class="size-44 shrink-0 overflow-hidden rounded-8"
          ><Artwork class="size-full" :cover="coverFor(track)" :title="track.title"
        /></span>
        <span class="min-w-0"
          ><strong class="block truncate">{{ track.title }}</strong
          ><span class="block truncate text-footnote text-muted">{{ track.artist }}</span></span
        >
      </button>
      <span class="text-footnote text-muted tabular-nums phone:hidden">{{ formatDuration(track.durationMs) }}</span>
      <UiIconButton
        icon="chevron"
        class="rotate-180"
        :label="t('pl_up')"
        :disabled="!i || hostState.saving"
        @click="change(() => moveTrackInHostPlaylist(id, index, rows[i - 1]?.index ?? index))"
      />
      <UiIconButton
        icon="chevron"
        :label="t('pl_down')"
        :disabled="i === rows.length - 1 || hostState.saving"
        @click="change(() => moveTrackInHostPlaylist(id, index, rows[i + 1]?.index ?? index))"
      />
      <UiIconButton
        icon="close"
        :label="t('remove_from_playlist')"
        :disabled="hostState.saving"
        @click="change(() => removeTrackFromHostPlaylist(id, path))"
      />
      <UiIconButton
        icon="more"
        :label="t('track_actions') + ': ' + track.title"
        @click="openTrackMenu(track, { kind: 'library', track }, $event.currentTarget as HTMLElement)"
      />
    </div>
    <PlaylistTrackPicker
      v-if="picking"
      :name="playlist.name"
      :host-id="id"
      :paths="playlist.paths"
      @close="picking = false"
    />
  </template>
  <p v-else class="text-muted">{{ t('pl_missing') }}</p>
</template>
