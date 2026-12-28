<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '../i18n'
import { tracks } from '../stores/library'
import { coverFor } from '../stores/enrichment'
import { addTracksToHostPlaylist, hostState } from '../stores/hostState'
import { addToPlaylist, playlistMessage } from '../stores/playlistEdits'
import { toast } from '../stores/ui'
import { ensureControl } from './ensureControl'
import { useProgressiveList } from './useProgressiveList'
import Artwork from '../components/artwork/Artwork.vue'
import UiDialog from '../ui/UiDialog.vue'
import UiTextField from '../ui/UiTextField.vue'
import UiPillButton from '../ui/UiPillButton.vue'
const props = defineProps<{ name: string; hostId?: string; paths: readonly string[] }>()
const emit = defineEmits<{ close: [] }>()
const query = ref('')
const selected = ref<string[]>([])
const busy = ref(false)
const error = ref('')
const available = computed(() => {
  const used = new Set(props.paths)
  return tracks.value.filter((tr) => tr.path && !used.has(tr.path))
})
const results = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return []
  return available.value.filter((tr) =>
    [tr.title, tr.album, tr.artist].some((field) => field?.toLowerCase().includes(q)),
  )
})
const { visible, sentinel, hasMore } = useProgressiveList(results)
async function submit() {
  if (busy.value || !selected.value.length) return
  busy.value = true
  try {
    const chosen = new Set(selected.value)
    const items = available.value.filter((tr) => tr.path && chosen.has(tr.path))
    if (!items.length) {
      error.value = t('playlist_duplicate')
      return
    }
    if (props.hostId) {
      await addTracksToHostPlaylist(props.hostId, selected.value)
      if (hostState.playlistSyncFailed) toast('pl_saved_local', true)
    } else {
      if (!(await ensureControl())) return
      const result = await addToPlaylist(props.name, items)
      if (result !== 'confirmed' && result !== 'already') {
        error.value = t(playlistMessage(result)[0])
        return
      }
    }
    emit('close')
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <UiDialog open size="lg" :eyebrow="t('pl_add_track')" :close-label="t('close')" @close="emit('close')">
    <h2 class="my-12 truncate text-title3 font-semibold">{{ name }}</h2>
    <UiTextField v-model="query" variant="search" :label="t('pl_find')" />
    <div class="my-12 max-h-[45dvh] overflow-y-auto">
      <p v-if="query.trim() && !results.length" class="p-12 text-footnote text-muted">{{ t('bt_none') }}</p>
      <label
        v-for="track in visible"
        :key="track.path!"
        class="ui-media-row ui-line flex cursor-pointer"
      >
        <input
          v-model="selected"
          type="checkbox"
          class="size-18 shrink-0 accent-strong"
          :value="track.path"
          :disabled="busy"
        />
        <span class="size-40 shrink-0 overflow-hidden rounded-6"
          ><Artwork :title="track.title" :cover="coverFor(track)" class="size-full"
        /></span>
        <span class="min-w-0"
          ><strong class="block truncate">{{ track.title }}</strong
          ><span class="block truncate text-footnote text-muted">{{
            [track.artist, track.album].filter(Boolean).join(' · ')
          }}</span></span
        >
      </label>
      <div v-if="hasMore" ref="sentinel" class="h-1" aria-hidden="true" />
    </div>
    <p v-if="error" role="alert" class="mb-12 text-notice">{{ error }}</p>
    <div class="flex flex-wrap justify-end gap-8">
      <UiPillButton variant="secondary" @click="emit('close')">{{ t('cancel') }}</UiPillButton>
      <UiPillButton :disabled="busy || !selected.length" @click="submit"
        >{{ t('add_to_playlist') }} · {{ selected.length }}</UiPillButton
      >
    </div>
  </UiDialog>
</template>
