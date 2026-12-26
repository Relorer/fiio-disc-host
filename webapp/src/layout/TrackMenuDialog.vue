<script setup lang="ts">
/**
 * Reference track actions menu (#track-dialog): a modal popover anchored to
 * the row's ⋯ button, a bottom sheet up to 700px. Arrow keys move through
 * enabled items with wrap-around, Home/End jump, Escape closes (native).
 * Activating an item closes the menu first.
 */
import { creditLabel } from '../domain/artist'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Artwork from '../components/artwork/Artwork.vue'
import { lookupTrackMedia } from '../cardmode/mediaSync'
import { encodeCardPath } from '../cardmode/scan'
import { coverFor, setCustomCover } from '../stores/enrichment'
import { t } from '../i18n'
import { connection } from '../stores/connection'
import {
  deleteCardFile,
  isDisliked as isHostDisliked,
  saveCoverSidecar,
  saveLyricsSidecar,
  setTrackMetaOverride,
  toggleDislike as toggleHostDislike,
} from '../stores/hostState'
import { library, loadCollection, trackByPath } from '../stores/library'
import { disliked, isDisliked, toggleDislike } from '../stores/disliked'
import { closeTrackMenu, openPlaylistDialog, toast, ui } from '../stores/ui'
import { backdropDismissal, trackOpen } from '../ui/dialogs'
import UiIcon from '../ui/UiIcon.vue'
import type { IconName } from '../ui/icons'
import UiIconButton from '../ui/UiIconButton.vue'
import { playFrom } from '../views/playAlbum'

const router = useRouter()
const dialog = ref<HTMLDialogElement | null>(null)
const coverInput = ref<HTMLInputElement | null>(null)
const lyricsInput = ref<HTMLInputElement | null>(null)
const pendingTarget = ref<{ path: string; title: string; artist: string | null; album: string | null } | null>(null)
const editingMeta = ref(false)
const editArtist = ref('')
const editAlbum = ref('')
const menu = computed(() => ui.trackMenu)
/**
 * The row's file is on the card. A favorite or playlist entry whose file was deleted stays
 * listed (stock keeps it); its menu can still go to the album or leave the playlist, but
 * nothing that needs the file (owner, 2026-09-28).
 */
const onCard = computed(() => {
  const path = menu.value?.track.path
  return library.status !== 'ready' || (path != null && trackByPath.value.has(path))
})
const items = computed<{ id: string; icon: IconName; label: string; enabled: boolean }[]>(() => [
  {
    id: 'play',
    icon: 'play',
    label: t('play_label'),
    enabled: menu.value?.play != null && onCard.value,
  },
  // A pure media server keeps no playlists: adding to one is the player's work.
  ...(connection.mediaServer
    ? []
    : [
        {
          id: 'add',
          icon: 'playlist' as const,
          label: t('add_to_playlist'),
          enabled: Boolean(menu.value?.track.title) && onCard.value,
        },
      ]),
  { id: 'album', icon: 'album', label: t('go_to_album'), enabled: Boolean(menu.value?.track.album) },
  { id: 'artist', icon: 'artist', label: t('go_to_artist'), enabled: Boolean(menu.value?.track.artist) },
  // combined-008: the service's store and audio route.
  ...(connection.mediaServer && menu.value?.track.path
    ? [
        {
          id: 'host-dislike',
          icon: 'ban' as const,
          label: isHostDisliked(menu.value.track.path) ? 'Remove from Disliked' : 'Dislike',
          enabled: true,
        },
        {
          id: 'edit-meta',
          icon: 'artist' as const,
          label: 'Edit artist / album',
          enabled: true,
        },
        {
          id: 'find-media',
          icon: 'search' as const,
          label: 'Find cover & lyrics',
          enabled: true,
        },
        {
          id: 'upload-cover',
          icon: 'image' as const,
          label: 'Upload cover',
          enabled: true,
        },
        {
          id: 'upload-lyrics',
          icon: 'lyrics' as const,
          label: 'Upload lyrics',
          enabled: true,
        },
        {
          id: 'download-file',
          icon: 'download' as const,
          label: 'Download',
          enabled: true,
        },
        {
          id: 'delete-file',
          icon: 'trash' as const,
          label: 'Delete track',
          enabled: true,
        },
      ]
    : connection.store && disliked.available && menu.value?.track.path
      ? [
          {
            id: 'dislike',
            icon: 'ban' as const,
            label: t(isDisliked(menu.value.track) ? 'undislike' : 'dislike'),
            enabled: !disliked.busy && onCard.value,
          },
        ]
      : []),
  // Only rows opened from a playlist page can leave it.
  ...(menu.value?.playlist
    ? [{ id: 'remove', icon: 'close' as const, label: t('remove_from_playlist'), enabled: true }]
    : []),
])
let cleanup = (): void => undefined

async function sync(open: boolean): Promise<void> {
  const element = dialog.value
  if (!element) return
  if (open && !element.open) {
    element.showModal()
    trackOpen(element, true)
    await nextTick()
    // Re-anchor with the real height, as the reference does after showModal.
    const current = menu.value
    if (current) {
      const height = element.getBoundingClientRect().height
      element.style.setProperty('--menu-y', `${Math.max(12, Math.min(innerHeight - height - 12, current.y))}px`)
    }
    element.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')?.focus()
  } else if (!open && element.open) {
    element.close()
    trackOpen(element, false)
  }
}

function move(event: KeyboardEvent): void {
  const buttons = [...(dialog.value?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)') ?? [])]
  if (!buttons.length) return
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    event.key === 'ArrowDown'
      ? (index + 1) % buttons.length
      : event.key === 'ArrowUp'
        ? (index - 1 + buttons.length) % buttons.length
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : null
  if (next === null) return
  event.preventDefault()
  buttons[next]?.focus()
}

async function onCoverFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  const target = pendingTarget.value
  input.value = ''
  pendingTarget.value = null
  if (!file || !target) return
  const saved = await saveCoverSidecar(target.path, file, !target.album)
  if (saved) {
    await setCustomCover(target, file)
    toast('lyrics_saved')
  }
}

async function onLyricsFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  const target = pendingTarget.value
  input.value = ''
  pendingTarget.value = null
  if (!file || !target) return
  const text = await file.text()
  if (text.trim()) {
    const saved = await saveLyricsSidecar(target.path, text)
    if (saved) toast('lyrics_saved')
  }
}

async function saveMetaEdit(): Promise<void> {
  const current = menu.value
  if (!current?.track.path) return
  await setTrackMetaOverride(current.track.path, {
    artist: editArtist.value,
    album: editAlbum.value,
  })
  editingMeta.value = false
  closeTrackMenu()
}

async function choose(id: string): Promise<void> {
  const current = menu.value
  if (id === 'edit-meta' && current?.track.path) {
    editArtist.value = current.track.artist ?? ''
    editAlbum.value = current.track.album ?? ''
    editingMeta.value = true
    return
  }
  editingMeta.value = false
  closeTrackMenu()
  if (!current) return
  if (id === 'play' && current.play) await playFrom(current.play)
  if (id === 'dislike') await toggleDislike(current.track)
  if (id === 'host-dislike' && current.track.path) await toggleHostDislike(current.track.path)
  if (id === 'find-media' && current.track.path) {
    const path = current.track.path
    const res = await lookupTrackMedia(
      {
        path,
        title: current.track.title,
        artist: current.track.artist,
        album: current.track.album,
        durationMs: current.track.durationMs,
      },
      {
        force: true,
        onCover: (blob) => void setCustomCover({ path, album: current.track.album, artist: current.track.artist }, blob),
      },
    )
    if (res.coverFound || res.lyricsFound) toast('lyrics_saved')
  }
  if (id === 'upload-cover' && current.track.path) {
    pendingTarget.value = {
      path: current.track.path,
      title: current.track.title,
      artist: current.track.artist,
      album: current.track.album,
    }
    coverInput.value?.click()
  }
  if (id === 'upload-lyrics' && current.track.path) {
    pendingTarget.value = {
      path: current.track.path,
      title: current.track.title,
      artist: current.track.artist,
      album: current.track.album,
    }
    lyricsInput.value?.click()
  }
  if (id === 'download-file' && current.track.path) {
    const path = current.track.path
    const a = document.createElement('a')
    a.href = `/files${encodeCardPath(path)}`
    a.download = path.slice(path.lastIndexOf('/') + 1)
    document.body.appendChild(a)
    a.click()
    a.remove()
  }
  if (id === 'delete-file' && current.track.path) {
    const ok = window.confirm(`Delete "${current.track.title}" from the card?`)
    if (ok) {
      const deleted = await deleteCardFile(current.track.path)
      if (deleted) await loadCollection(true)
    }
  }
  if (id === 'add') openPlaylistDialog({ mode: 'add', tracks: [{ ...current.track }], title: current.track.title })
  if (id === 'remove' && current.playlist)
    openPlaylistDialog({ mode: 'remove', playlist: current.playlist, track: { ...current.track } })
  if (id === 'album' && current.track.album) {
    // Keep the opening scope; otherwise the track's own artist separates homonymous albums.
    const scope = current.play?.kind === 'artistAlbum' ? current.play.artist : current.track.artist
    await router.push(
      scope
        ? { name: 'album', params: { name: current.track.album, artist: scope } }
        : { name: 'album', params: { name: current.track.album } },
    )
  }
  if (id === 'artist' && current.track.artist)
    await router.push({ name: 'artist', params: { name: current.track.artist } })
}

onMounted(() => {
  const element = dialog.value
  if (!element) return
  cleanup = backdropDismissal(element, closeTrackMenu)
  element.addEventListener('close', () => {
    trackOpen(element, false)
    if (menu.value) closeTrackMenu()
  })
})
watch(menu, (value) => {
  if (!value) editingMeta.value = false
  void sync(value !== null)
})
onBeforeUnmount(() => cleanup())
</script>

<template>
  <dialog
    ref="dialog"
    :aria-label="t('track_actions')"
    :style="menu ? { '--menu-x': `${menu.x}px`, '--menu-y': `${menu.y}px` } : undefined"
    class="fixed [inset:var(--menu-y)_auto_auto_var(--menu-x)] m-0 w-320 rounded-18 border border-line bg-paper p-12 text-ink shadow-[0_18px_70px_#0004] backdrop:bg-[#0002] sheet:[inset:auto_10px_12px] sheet:w-[calc(100%-20px)] sheet:max-w-none sheet:rounded-22 sheet:p-16"
    @keydown="move"
  >
    <template v-if="menu">
      <div class="mb-8 flex items-center gap-12 px-3">
        <span class="size-44 shrink-0 overflow-hidden rounded-8"
          ><Artwork :title="menu.track.title" :cover="coverFor(menu.track)"
        /></span>
        <span class="min-w-0 flex-1">
          <strong class="block truncate text-body font-semibold">{{ menu.track.title }}</strong>
          <small class="mt-3 block truncate text-footnote text-muted">{{
            menu.track.artist ? creditLabel(menu.track.artist) : '—'
          }}</small>
        </span>
        <UiIconButton icon="close" :label="t('close')" @click="closeTrackMenu" />
      </div>
      <form v-if="editingMeta" class="grid gap-10 px-4 py-6" @submit.prevent="saveMetaEdit">
        <label class="grid gap-4 text-caption text-muted">
          <span>Artist</span>
          <input
            v-model="editArtist"
            type="text"
            class="w-full rounded-8 border border-line bg-surface px-10 py-7 text-body text-ink"
          />
        </label>
        <label class="grid gap-4 text-caption text-muted">
          <span>Album</span>
          <input
            v-model="editAlbum"
            type="text"
            class="w-full rounded-8 border border-line bg-surface px-10 py-7 text-body text-ink"
          />
        </label>
        <div class="mt-4 flex justify-end gap-8">
          <button
            type="button"
            class="rounded-8 border border-line bg-surface px-12 py-6 text-footnote text-ink hover:bg-hover"
            @click="editingMeta = false"
          >
            Cancel
          </button>
          <button
            type="submit"
            class="rounded-8 bg-accent px-14 py-6 text-footnote font-semibold text-white hover:opacity-90"
          >
            Save
          </button>
        </div>
      </form>
      <div v-else role="menu" :aria-label="t('track_actions')">
        <input ref="coverInput" type="file" accept="image/*" class="hidden" @change="onCoverFile" />
        <input ref="lyricsInput" type="file" accept=".lrc,.txt,text/plain" class="hidden" @change="onLyricsFile" />
        <template v-for="item in items" :key="item.id">
          <div v-if="item.id === 'album'" role="separator" class="mx-10 my-7 h-1 bg-line" />
          <button
            type="button"
            role="menuitem"
            :disabled="!item.enabled"
            class="flex w-full items-center gap-13 rounded-9 p-12 text-left text-body text-ink focus-visible:bg-hover hover:enabled:bg-hover disabled:cursor-not-allowed"
            @click="choose(item.id)"
          >
            <UiIcon :name="item.icon" class="size-18" />{{ item.label }}
          </button>
        </template>
      </div>
    </template>
  </dialog>
</template>
