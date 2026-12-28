<script setup lang="ts">
import { computed, ref, type DeepReadonly } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '../i18n'
import { hostState, createHostPlaylist, addTracksToHostPlaylist, safePlaylistFilename } from '../stores/hostState'
import { closePlaylistDialog, toast, type PlaylistDialog } from '../stores/ui'
import UiDialog from '../ui/UiDialog.vue'
import UiTextField from '../ui/UiTextField.vue'
import UiPillButton from '../ui/UiPillButton.vue'
import UiIcon from '../ui/UiIcon.vue'
import PlaylistCover from './PlaylistCover.vue'
const props = defineProps<{ dialog: DeepReadonly<Extract<PlaylistDialog, { mode: 'create' | 'add' }>> }>()
const router = useRouter()
const name = ref('')
const busy = ref(false)
const paths = computed(() =>
  props.dialog.mode === 'add' ? [...new Set(props.dialog.tracks.flatMap((tr) => (tr.path ? [tr.path] : [])))] : [],
)
const duplicate = computed(() =>
  hostState.playlists.some(
    (pl) => safePlaylistFilename(pl.name).toLowerCase() === safePlaylistFilename(name.value.trim()).toLowerCase(),
  ),
)
const lists = computed(() =>
  hostState.playlists.map((pl) => {
    const existing = new Set(pl.paths)
    return { ...pl, included: paths.value.every((path) => existing.has(path)) }
  }),
)
async function save(id?: string) {
  if (busy.value || (!id && (!name.value.trim() || duplicate.value))) return
  busy.value = true
  try {
    const pl = id
      ? hostState.playlists.find((item) => item.id === id)
      : await createHostPlaylist(name.value, paths.value)
    if (!pl) return
    if (id) await addTracksToHostPlaylist(id, paths.value)
    closePlaylistDialog()
    if (props.dialog.mode === 'create') await router.push({ name: 'hostPlaylist', params: { id: pl.id } })
    else if (!hostState.playlistSyncFailed) toast('pl_added', false, { name: pl.name })
    if (hostState.playlistSyncFailed) toast('pl_saved_local', true)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <UiDialog
    open
    wide
    :eyebrow="t(dialog.mode === 'create' ? 'new_playlist' : 'add_to_playlist')"
    :close-label="t('close')"
    @close="closePlaylistDialog"
  >
    <template v-if="dialog.mode === 'add'">
      <h2 class="my-12 truncate text-title3 font-semibold">{{ dialog.title }}</h2>
      <div class="max-h-[42dvh] overflow-y-auto">
        <button
          v-for="pl in lists"
          :key="pl.id"
          type="button"
          class="flex w-full items-center gap-12 rounded-10 p-8 text-left hover:bg-hover"
          :disabled="busy || pl.included"
          @click="save(pl.id)"
        >
          <span class="size-44 shrink-0 overflow-hidden rounded-8"
            ><PlaylistCover :name="pl.name" :paths="pl.paths" :mix-id="pl.mixId"
          /></span>
          <span class="min-w-0 flex-1"
            ><strong class="block truncate">{{ pl.name }}</strong
            ><span class="block text-footnote text-muted">{{
              pl.included
                ? t('playlist_duplicate')
                : pl.generated
                  ? t('pl_auto')
                  : t('track_count', { count: pl.paths.length })
            }}</span></span
          >
          <UiIcon :name="pl.included ? 'check' : 'playlist'" />
        </button>
      </div>
      <p class="mt-16 text-footnote font-semibold">{{ t('new_playlist') }}</p>
    </template>
    <form class="mt-12 grid gap-12" @submit.prevent="save()">
      <UiTextField v-model="name" variant="pill" :label="t('playlist_name')" :invalid="duplicate" />
      <p v-if="duplicate" class="text-footnote text-notice" role="alert">{{ t('playlist_exists') }}</p>
      <div class="flex flex-wrap justify-end gap-8">
        <UiPillButton variant="secondary" @click="closePlaylistDialog">{{ t('cancel') }}</UiPillButton>
        <UiPillButton
          type="submit"
          :disabled="busy || !name.trim() || duplicate || (dialog.mode === 'add' && !paths.length)"
          >{{ t('create') }}</UiPillButton
        >
      </div>
    </form>
  </UiDialog>
</template>
