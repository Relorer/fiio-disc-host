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
import HostConfirmDialog from '../components/host/HostConfirmDialog.vue'
import { planCoverRemoval, removeTrackCover, type CoverRemovalPlan } from '../cardmode/coverActions'
import { lookupTrackMedia, type LookupResult } from '../cardmode/mediaSync'
import { clearCoverRemoved } from '../lib/mediaLookup'
import { clearTrackCoverFailure, isTrackCoverFailureReason, trackCoverFailureHintKey } from '../stores/trackCoverStatus'
import { downloadFromPlayer } from '../stores/download'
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
import { closeTrackMenu, openPlaylistDialog, toast, ui, type TrackMenu } from '../stores/ui'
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
interface CoverRemoveTarget {
  track: { path: string; title: string; artist: string | null; album: string | null }
  plan: CoverRemovalPlan
}
interface TrackMenuItem {
  id: string
  icon: IconName
  label: string
  enabled: boolean
  note?: string
}
const removeTarget = ref<CoverRemoveTarget | null>(null)
const position = ref({ x: 0, y: 0 })
const MENU_WIDTH = 320
const MENU_GAP = 6
const MENU_MARGIN = 12
const SHEET_QUERY = '(max-width: 700px)'
const MENU_MAX_HEIGHT = 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)'
const menuStyle = computed(() => {
  if (!menu.value) return undefined
  return {
    '--menu-x': `${position.value.x}px`,
    '--menu-y': `${position.value.y}px`,
    maxHeight: MENU_MAX_HEIGHT,
  }
})
let viewportBound = false
let resizeObserver: ResizeObserver | null = null
let safeProbe: HTMLDivElement | null = null

function isSheet(): boolean {
  return typeof window.matchMedia === 'function' ? window.matchMedia(SHEET_QUERY).matches : window.innerWidth <= 700
}

function safeInsets(): { top: number; right: number; bottom: number; left: number } {
  if (!safeProbe) {
    safeProbe = document.createElement('div')
    safeProbe.setAttribute('aria-hidden', 'true')
    safeProbe.style.cssText = [
      'position: fixed',
      'top: 0',
      'left: 0',
      'width: 0',
      'height: 0',
      'visibility: hidden',
      'pointer-events: none',
      'padding-top: env(safe-area-inset-top, 0px)',
      'padding-right: env(safe-area-inset-right, 0px)',
      'padding-bottom: env(safe-area-inset-bottom, 0px)',
      'padding-left: env(safe-area-inset-left, 0px)',
    ].join(';')
    document.body.appendChild(safeProbe)
  }
  const styles = getComputedStyle(safeProbe)
  return {
    top: Number.parseFloat(styles.paddingTop) || 0,
    right: Number.parseFloat(styles.paddingRight) || 0,
    bottom: Number.parseFloat(styles.paddingBottom) || 0,
    left: Number.parseFloat(styles.paddingLeft) || 0,
  }
}

function place(): void {
  const element = dialog.value
  const current = menu.value
  if (!element || !current || !element.open || isSheet()) return
  const rect = element.getBoundingClientRect()
  const width = rect.width || MENU_WIDTH
  const height = rect.height
  const vv = window.visualViewport
  const box = vv
    ? { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height }
    : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
  const insets = safeInsets()
  const leftEdge = box.left + MENU_MARGIN + insets.left
  const rightEdge = box.right - MENU_MARGIN - insets.right
  const topEdge = box.top + MENU_MARGIN + insets.top
  const bottomEdge = box.bottom - MENU_MARGIN - insets.bottom
  const below = current.anchor.bottom + MENU_GAP
  const spaceBelow = bottomEdge - below
  const spaceAbove = current.anchor.top - MENU_GAP - topEdge
  let y = below
  if (height > spaceBelow && spaceAbove > spaceBelow) y = current.anchor.top - MENU_GAP - height
  const maxY = Math.max(topEdge, bottomEdge - height)
  y = Math.min(Math.max(y, topEdge), maxY)
  const maxX = Math.max(leftEdge, rightEdge - width)
  const x = Math.min(Math.max(current.anchor.right - width, leftEdge), maxX)
  position.value = { x, y }
}

function onViewportChange(): void {
  place()
}

function attachViewport(): void {
  if (!viewportBound) {
    viewportBound = true
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('orientationchange', onViewportChange)
    window.visualViewport?.addEventListener('resize', onViewportChange)
    window.visualViewport?.addEventListener('scroll', onViewportChange)
  }
  const element = dialog.value
  if (element && !resizeObserver && typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => place())
    resizeObserver.observe(element)
  }
}

function detachViewport(): void {
  if (viewportBound) {
    viewportBound = false
    window.removeEventListener('resize', onViewportChange)
    window.removeEventListener('orientationchange', onViewportChange)
    window.visualViewport?.removeEventListener('resize', onViewportChange)
    window.visualViewport?.removeEventListener('scroll', onViewportChange)
  }
  resizeObserver?.disconnect()
  resizeObserver = null
}
const removeBusy = ref(false)
const coverPlan = ref<CoverRemovalPlan | null>(null)
const coverPlanPath = ref<string | null>(null)
let coverPlanRequest = 0

function resetCoverPlan(): void {
  coverPlanRequest++
  coverPlan.value = null
  coverPlanPath.value = null
}

async function loadCoverPlan(track: {
  path: string | null
  album: string | null
  artist: string | null
}): Promise<void> {
  const request = ++coverPlanRequest
  coverPlan.value = null
  coverPlanPath.value = null
  if (!connection.mediaServer || !track.path) return
  const path = track.path
  try {
    const plan = await planCoverRemoval({ path, album: track.album, artist: track.artist })
    if (request !== coverPlanRequest) return
    coverPlan.value = plan
    coverPlanPath.value = path
  } catch {
    if (request === coverPlanRequest) {
      coverPlan.value = null
      coverPlanPath.value = null
    }
  }
}

const coverRemoveItem = computed<TrackMenuItem | null>(() => {
  const current = menu.value
  if (!connection.mediaServer || !current?.track.path) return null
  const plan = coverPlan.value
  if (!plan || coverPlanPath.value !== current.track.path) return null
  if (plan.action === 'embedded') {
    return {
      id: 'cover-remove',
      icon: 'image',
      label: t('cover_remove'),
      enabled: false,
      note: t('cover_embedded_readonly'),
    }
  }
  if (plan.action === 'unavailable') return null
  if (plan.action === 'hide' && plan.source === 'absent') return null
  if (plan.action === 'hide') {
    return { id: 'cover-remove', icon: 'ban', label: t('cover_hide_track'), enabled: !removeBusy.value }
  }
  return { id: 'cover-remove', icon: 'trash', label: t('cover_remove'), enabled: !removeBusy.value }
})

const coverConfirm = computed(() => {
  const target = removeTarget.value
  if (!target) return { title: '', message: '', confirmLabel: '' }
  const { plan, track } = target
  if (plan.action === 'hide') {
    return {
      title: t('cover_hide_track'),
      message: t('cover_hide_confirm', { title: track.title }),
      confirmLabel: t('cover_hide_track'),
    }
  }
  const file = plan.path ? (plan.path.split('/').pop() ?? plan.path) : ''
  return {
    title: t('cover_remove'),
    message:
      plan.action === 'forget'
        ? t('cover_cache_confirm', { title: track.title })
        : t('cover_remove_confirm', { title: track.title, file }),
    confirmLabel: t('cover_remove'),
  }
})
/**
 * The row's file is on the card. A favorite or playlist entry whose file was deleted stays
 * listed (stock keeps it); its menu can still go to the album or leave the playlist, but
 * nothing that needs the file (owner, 2026-09-28).
 */
const onCard = computed(() => {
  const path = menu.value?.track.path
  return library.status !== 'ready' || (path != null && trackByPath.value.has(path))
})
const items = computed<TrackMenuItem[]>(() => [
  {
    id: 'play',
    icon: 'play',
    label: t('play_label'),
    enabled: menu.value?.play != null && onCard.value,
  },
  {
    id: 'add',
    icon: 'playlist',
    label: t('add_to_playlist'),
    enabled: Boolean(connection.mediaServer ? menu.value?.track.path : menu.value?.track.title) && onCard.value,
  },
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
          label: t('cover_restore_find'),
          enabled: true,
        },
        {
          id: 'upload-cover',
          icon: 'image' as const,
          label: t('cover_restore_upload'),
          enabled: true,
        },
        ...(coverRemoveItem.value ? [coverRemoveItem.value] : []),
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
    const current = menu.value
    if (current) position.value = { x: current.x, y: current.y }
    element.showModal()
    trackOpen(element, true)
    attachViewport()
    await nextTick()
    // Re-anchor with the real width and height, as the reference does after showModal.
    place()
    element.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')?.focus()
  } else if (open && element.open) {
    attachViewport()
    await nextTick()
    place()
  } else if (!open) {
    detachViewport()
    if (element.open) {
      element.close()
      trackOpen(element, false)
    }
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
    clearCoverRemoved(target.path)
    clearTrackCoverFailure(target.path)
    toast('cover_lookup_found')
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

function requestCoverRemoval(current: TrackMenu): void {
  const path = current.track.path
  const plan = coverPlan.value
  if (!path || !plan || coverPlanPath.value !== path || removeTarget.value || removeBusy.value) return
  removeTarget.value = {
    track: {
      path,
      title: current.track.title,
      artist: current.track.artist,
      album: current.track.album,
    },
    plan: { ...plan },
  }
  editingMeta.value = false
  closeTrackMenu()
}

function closeCoverConfirm(): void {
  if (removeBusy.value) return
  removeTarget.value = null
}

async function confirmCoverRemoval(): Promise<void> {
  const target = removeTarget.value
  if (!target || removeBusy.value) return
  removeBusy.value = true
  try {
    const result = await removeTrackCover(
      { path: target.track.path, album: target.track.album, artist: target.track.artist },
      { expected: target.plan },
    )
    if (result.outcome === 'deleted' || result.outcome === 'hidden' || result.outcome === 'forgotten') {
      clearTrackCoverFailure(target.track.path)
      toast('cover_removed')
    } else if (result.outcome === 'failed' || result.outcome === 'embedded' || result.outcome === 'unavailable') {
      toast('cover_remove_failed', true)
    }
    removeTarget.value = null
  } catch {
    toast('cover_remove_failed', true)
    removeTarget.value = null
  } finally {
    removeBusy.value = false
  }
}

/** Show the concrete result of a forced lookup; lyrics never hide the cover outcome. */
function notifyForceResult(path: string, res: LookupResult): void {
  if (res.coverFound) {
    clearTrackCoverFailure(path)
    toast(res.coverSaved ? 'cover_lookup_found' : 'cover_cache_only')
    return
  }
  if (isTrackCoverFailureReason(res.coverReason)) {
    toast(trackCoverFailureHintKey(res.coverReason), true)
    return
  }
  if (res.coverReason === 'cached' || res.coverReason === 'local') {
    clearTrackCoverFailure(path)
  }
  if (res.lyricsFound) toast('lyrics_saved')
}

async function choose(id: string): Promise<void> {
  const current = menu.value
  if (id === 'edit-meta' && current?.track.path) {
    editArtist.value = current.track.artist ?? ''
    editAlbum.value = current.track.album ?? ''
    editingMeta.value = true
    return
  }
  if (id === 'cover-remove' && current) {
    requestCoverRemoval(current)
    return
  }
  editingMeta.value = false
  closeTrackMenu()
  if (!current) return
  if (id === 'play' && current.play) await playFrom(current.play)
  if (id === 'dislike') await toggleDislike(current.track)
  if (id === 'host-dislike' && current.track.path) await toggleHostDislike(current.track.path)
  const mediaPath = current.track.path
  if (id === 'find-media' && mediaPath) {
    const track = current.track
    const res = await lookupTrackMedia(
      {
        path: mediaPath,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
      },
      { force: true },
    )
    notifyForceResult(mediaPath, res)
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
    await downloadFromPlayer(current.track.path)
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
    detachViewport()
    trackOpen(element, false)
    if (menu.value) closeTrackMenu()
  })
})
watch(menu, (value, previous) => {
  if (!value) {
    editingMeta.value = false
    resetCoverPlan()
  } else if (!previous || previous.track.path !== value.track.path) {
    void loadCoverPlan(value.track)
  }
  void sync(value !== null)
})
onBeforeUnmount(() => {
  coverPlanRequest++
  detachViewport()
  cleanup()
})
</script>

<template>
  <dialog
    ref="dialog"
    :aria-label="t('track_actions')"
    :style="menuStyle"
    class="track-menu fixed [inset:var(--menu-y)_auto_auto_var(--menu-x)] m-0 w-320 rounded-18 border border-line bg-paper p-8 text-ink backdrop:bg-[#0002] sheet:w-[calc(100%-20px)] sheet:max-w-none sheet:rounded-22 sheet:p-12"
    @keydown="move"
  >
    <template v-if="menu">
      <div class="mb-8 flex shrink-0 items-center gap-12 px-3">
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
      <form
        v-if="editingMeta"
        class="track-menu__scroll grid min-h-0 flex-1 gap-10 px-4 py-6"
        @submit.prevent="saveMetaEdit"
      >
        <label class="grid gap-4 text-caption text-muted">
          <span>Artist</span>
          <input v-model="editArtist" type="text" class="ui-field w-full" />
        </label>
        <label class="grid gap-4 text-caption text-muted">
          <span>Album</span>
          <input v-model="editAlbum" type="text" class="ui-field w-full" />
        </label>
        <div class="mt-4 flex justify-end gap-8">
          <button type="button" class="ui-action" @click="editingMeta = false">Cancel</button>
          <button type="submit" class="ui-pill bg-strong text-strong-ink hover:bg-strong-hover">Save</button>
        </div>
      </form>
      <div v-else role="menu" :aria-label="t('track_actions')" class="track-menu__scroll min-h-0 flex-1">
        <input ref="coverInput" type="file" accept="image/*" class="hidden" @change="onCoverFile" />
        <input ref="lyricsInput" type="file" accept=".lrc,.txt,text/plain" class="hidden" @change="onLyricsFile" />
        <template v-for="item in items" :key="item.id">
          <div v-if="item.id === 'album'" role="separator" class="mx-10 my-7 h-1 bg-line" />
          <button
            type="button"
            role="menuitem"
            :disabled="!item.enabled"
            :title="item.note"
            class="ui-menu-item"
            @click="choose(item.id)"
          >
            <UiIcon :name="item.icon" class="size-18" />
            <span class="min-w-0 flex-1">
              <span class="block">{{ item.label }}</span>
              <span v-if="item.note" class="mt-2 block text-footnote text-muted">{{ item.note }}</span>
            </span>
          </button>
        </template>
      </div>
    </template>
  </dialog>
  <HostConfirmDialog
    v-if="connection.mediaServer"
    :open="removeTarget !== null"
    :title="coverConfirm.title"
    :message="coverConfirm.message"
    :confirm-label="coverConfirm.confirmLabel"
    :busy="removeBusy"
    @confirm="confirmCoverRemoval"
    @close="closeCoverConfirm"
  />
</template>

<style scoped>
.track-menu[open] {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.track-menu__scroll {
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}
@media (max-width: 700px) {
  .track-menu {
    inset: auto 10px calc(12px + env(safe-area-inset-bottom, 0px)) 10px;
  }
}
</style>
