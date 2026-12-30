<script setup lang="ts">
import { boardFolders } from '../lib/boardFolder'
import { pickedFiles, droppedFiles } from '../lib/dropFiles'
import { computed, ref, reactive, onActivated, onDeactivated, watch } from 'vue'
import { useRouter } from 'vue-router'
import { paintThumbnail, videoName } from '../lib/boardPreview'
import BoardChat, { type Message } from '../components/BoardChat.vue'
import BoardAvatar from '../components/BoardAvatar.vue'
import { t } from '../i18n'
import UiIcon from '../ui/UiIcon.vue'
import { useBoard } from '../stores/board'
import { boardInviteId, newBoardId as newId } from '../lib/boardAddress'
import { chooseAppearance, darkActive as dark } from '../stores/appearance'

const props = defineProps<{ room: string; offer?: string }>()
const router = useRouter()
const viewKey = 'disc-board-view:?board' + (props.room === 'local' ? '' : '=' + props.room)

type Item = {
  id: string
  x: number
  y: number
  color: string
  paper?: string
  w?: number
  h?: number
  file?: boolean
  text?: string
  points?: number[]
}
const colors = ['#343951', '#ca4560', '#24856f', '#486ad9']
const papers = ['#fff0a5', '#b9efda', '#bedfff', '#e3ceff', '#ffc9d5', '#ffd3ac']
const messages = reactive(new Map<string, Message>())
const chatOpen = ref(false)
const unread = ref(0)
function toggleChat() {
  chatOpen.value = !chatOpen.value
  unread.value = 0
}
function sendChat(text: string) {
  submit(JSON.stringify({ id: newId(), chat: true, name, text }))
}
const items = reactive(new Map<string, Item>())
function nextPaper() {
  const counts = new Map(papers.map((paper) => [paper, 0]))
  for (const i of items.values()) {
    if (!i.text && !i.file) continue
    const paper = i.paper ?? '#fff0a5'
    counts.set(paper, (counts.get(paper) ?? 0) + 1)
  }
  const least = Math.min(...counts.values())
  return papers.find((p) => counts.get(p) === least)
}
const canvas = ref<SVGSVGElement>()
const tools = ['board_move', 'board_pen', 'board_erase'] as const
const tool = ref<(typeof tools)[number]>('board_move')
const color = ref(colors[0] ?? '#343951')
const zoom = ref(1),
  ox = ref(0),
  oy = ref(0)
// Viewport changes stay local to the tab.
function rememberView() {
  try {
    sessionStorage.setItem(viewKey, JSON.stringify([ox.value, oy.value, zoom.value]))
  } catch {
    return
  }
}
function restoreView() {
  try {
    const [x, y, scale] = JSON.parse(sessionStorage.getItem(viewKey) ?? '[]') as number[]
    if (typeof x === 'number' && typeof y === 'number' && typeof scale === 'number' && scale >= 0.25 && scale <= 4) {
      ox.value = x
      oy.value = y
      zoom.value = scale
    }
  } catch {
    return
  }
}
restoreView()
const draft = ref<Item>()
type Area = { x: number; y: number; width: number; height: number }
const selection = ref<Area>()
const canvasSelection = computed(() => {
  const area = selection.value
  const rect = canvas.value?.getBoundingClientRect()
  if (area && rect) return { ...area, x: area.x - rect.left, y: area.y - rect.top }
})
let drag:
  { erase?: boolean; x: number; y: number; id: number; resize?: { w: number; h: number }; item?: Item } | undefined

function receive(raw: string, time: number, by: string) {
  let item: Item | null
  try {
    item = JSON.parse(raw) as Item | null
  } catch {
    return false
  }
  if (!item || typeof item.id !== 'string' || !/^[a-f0-9]{32}$/.test(item.id)) return false
  if ('remove' in item) {
    if (items.get(item.id)?.file) attachments.remove(item.id)
    items.delete(item.id)
    messages.delete(item.id)
    return true
  }
  if ('chat' in item) {
    if (
      item.chat !== true ||
      !('name' in item) ||
      typeof item.name !== 'string' ||
      item.name.length > 40 ||
      typeof item.text !== 'string' ||
      !item.text.trim() ||
      items.has(item.id)
    )
      return false
    messages.set(item.id, { id: item.id, time, by, name: item.name, text: item.text })
    if (!chatOpen.value && ready.value && by !== self) unread.value++
    return true
  }
  if (messages.has(item.id) || (item.paper !== undefined && !papers.includes(item.paper))) return false
  const coord = (v: number) => Number.isFinite(v) && Math.abs(v) < 1e7
  if (!coord(item.x) || !coord(item.y) || !colors.includes(item.color)) return false
  const { w, h } = item
  if (
    (w !== undefined || h !== undefined) &&
    (!Number.isFinite(w) || !Number.isFinite(h) || !w || !h || w < 146 || w > 1800 || h < 100 || h > 1800)
  )
    return false
  if (item.file === true) {
    items.set(item.id, { w, h, paper: item.paper, id: item.id, x: item.x, y: item.y, color: item.color, file: true })
    return true
  }
  if (item.text !== undefined) {
    if (typeof item.text !== 'string' || !item.text.trim() || item.points !== undefined) return false
  } else if (
    !Array.isArray(item.points) ||
    item.points.length > 2000 ||
    item.points.length % 2 ||
    !item.points.every(coord)
  )
    return false
  items.set(item.id, {
    w,
    h,
    id: item.id,
    x: item.x,
    y: item.y,
    color: item.color,
    paper: item.paper,
    text: item.text,
    points: item.points,
  })
  return true
}
const {
  ready,
  storageFailed,
  join,
  invite,
  connect,
  disconnect,
  count,
  busy,
  submit,
  attachments,
  name,
  self,
  people,
  presence,
} = useBoard(props.room, props.offer, receive)
watch(ready, (loaded) => {
  const route = router.currentRoute.value
  if (loaded && props.offer && route.name === 'board' && route.params.room === props.room && route.query.invite) {
    void router.replace({ name: 'board', params: route.params })
  }
})
const { files, previews, active, progress, error } = attachments
const folder = ref<HTMLInputElement>()
const folderError = ref(false)
const clearing = ref<HTMLDialogElement>()
function clearAll() {
  for (const id of [...items.keys()]) submit(JSON.stringify({ id, remove: true }))
  reset()
  clearing.value?.close()
}
function chooseFolder() {
  const input = folder.value
  if (!input?.files?.length) return
  try {
    place(boardFolders(pickedFiles(input.files)))
  } catch {
    folderError.value = true
  }
  input.value = ''
}
const picker = ref<HTMLInputElement>()
const visible = computed(() => Array.from(items.values()).filter((i) => !i.file || files.has(i.id)))
const vThumbnail = {
  mounted(canvas: HTMLCanvasElement, { value }: { value: string }) {
    void paintThumbnail(canvas, value)
  },
}
function place(
  list: FileList | File[],
  point?: { x: number; y: number },
  handles?: Array<FileSystemFileHandle | undefined>,
) {
  const rect = canvas.value?.getBoundingClientRect()
  if (!rect) return
  tool.value = 'board_move'
  const columns = Math.max(1, Math.min(list.length, Math.floor(rect.width / (248 * zoom.value))))
  const rows = Math.ceil(list.length / columns)
  const center = point === undefined
  const cx = point ? point.x - rect.left : rect.width / 2
  const top = point
    ? point.y - rect.top - 95 * zoom.value
    : Math.max(76, (rect.height - (rows * 240 - 12) * zoom.value) / 2)
  Array.from(list).forEach((file, n) => {
    const id = attachments.attach(file, undefined, handles?.[n])
    let x = Math.round((cx - ox.value) / zoom.value - 116 + ((n % columns) - (columns - 1) / 2) * 248)
    let y = Math.round((top - oy.value) / zoom.value + Math.floor(n / columns) * 240)
    if (center) {
      while (visible.value.some((i) => (i.file || i.text) && Math.abs(i.x - x) < 239 && Math.abs(i.y - y) < 234)) {
        if ((x + 480) * zoom.value + ox.value < rect.width) x += 248
        else if ((y - 240) * zoom.value + oy.value > 70) y -= 240
        else {
          while (visible.value.some((i) => (i.file || i.text) && Math.abs(i.x - x) < 239 && Math.abs(i.y - y) < 234))
            y += 240
          break
        }
      }
    }
    submit(JSON.stringify({ id, x, y, color: color.value, paper: nextPaper(), file: true }))
  })
}
function unshare(id: string) {
  submit(JSON.stringify({ id, remove: true }))
}
function attachFiles() {
  const input = picker.value
  if (input?.files) {
    place(input.files)
    input.value = ''
  }
}
function fileSize(bytes: number) {
  if (bytes < 1024) return String(bytes) + ' B'
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / 1048576).toFixed(1) + ' MiB'
}
function start(e: PointerEvent) {
  if (drag || !e.isPrimary || e.button !== 0) return
  const svg = canvas.value
  if (!svg) return
  const rect = svg.getBoundingClientRect()
  const x = Math.round((e.clientX - rect.left - ox.value) / zoom.value)
  const y = Math.round((e.clientY - rect.top - oy.value) / zoom.value)
  const hit = items.get((e.target as Element).closest('[data-id]')?.getAttribute('data-id') ?? '')
  svg.setPointerCapture(e.pointerId)
  drag = { x: e.clientX, y: e.clientY, id: e.pointerId, item: hit }
  if (tool.value === 'board_erase') {
    drag.erase = true
    return
  }
  if (hit && tool.value === 'board_move' && (e.target as Element).closest('.resize')) {
    const card = (e.target as Element).closest('.file,.note')?.getBoundingClientRect()
    if (card) drag.resize = { w: card.width / zoom.value, h: card.height / zoom.value }
  }
  if (tool.value === 'board_pen') draft.value = { id: newId(), x, y, color: color.value, points: [0, 0, 0, 0] }
  else if (hit) draft.value = { ...hit }
}
function move(e: PointerEvent) {
  const rect = canvas.value?.getBoundingClientRect()
  if (!rect) return
  presence(
    Math.round((e.clientX - rect.left - ox.value) / zoom.value),
    Math.round((e.clientY - rect.top - oy.value) / zoom.value),
  )
  if (!drag || drag.id !== e.pointerId) return
  const dx = e.clientX - drag.x,
    dy = e.clientY - drag.y
  if (drag.erase) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= 4 || selection.value) {
      selection.value = {
        x: Math.min(drag.x, e.clientX),
        y: Math.min(drag.y, e.clientY),
        width: Math.abs(dx),
        height: Math.abs(dy),
      }
    }
    return
  }
  const d = draft.value
  if (!d) {
    ox.value += dx
    oy.value += dy
    drag.x = e.clientX
    drag.y = e.clientY
  } else if (tool.value === 'board_pen' && d.points) {
    d.points.push(Math.round(dx / zoom.value), Math.round(dy / zoom.value))
    if (d.points.length >= 2000) {
      submit(JSON.stringify(d))
      draft.value = {
        ...d,
        id: newId(),
        x: d.x + (d.points.at(-2) ?? 0),
        y: d.y + (d.points.at(-1) ?? 0),
        points: [0, 0],
      }
      drag.x = e.clientX
      drag.y = e.clientY
    }
  } else if (drag.resize) {
    d.w = Math.round(Math.min(1800, Math.max(d.file ? 220 : 146, drag.resize.w + dx / zoom.value)))
    d.h = Math.round(Math.min(1800, Math.max(d.file ? 142 : 100, drag.resize.h + dy / zoom.value)))
  } else if (drag.item) {
    d.x = drag.item.x + dx / zoom.value
    d.y = drag.item.y + dy / zoom.value
  }
}
// All measurements are in viewport pixels, including transformed SVG strokes.
function eraseSelection(area: Area) {
  if (!canvas.value) return
  for (const el of canvas.value.querySelectorAll('.note,.file,polyline')) {
    const id = el.closest('[data-id]')?.getAttribute('data-id')
    if (!id) continue
    const box = el.getBoundingClientRect()
    if (box.left > area.x + area.width || box.right < area.x || box.top > area.y + area.height || box.bottom < area.y)
      continue
    if (el instanceof SVGPolylineElement && !strokeIntersects(el, area)) continue
    unshare(id)
  }
}
function strokeIntersects(el: SVGPolylineElement, area: Area) {
  const matrix = el.getScreenCTM()
  if (!matrix) return false
  const points = el.points
  for (let i = 1; i < points.numberOfItems; i++) {
    const a = points.getItem(i - 1).matrixTransform(matrix)
    const b = points.getItem(i).matrixTransform(matrix)
    // Clip the segment's parameter interval against both sides of each axis.
    let low = 0,
      high = 1
    for (const [start, end, min, max] of [
      [a.x, b.x, area.x, area.x + area.width],
      [a.y, b.y, area.y, area.y + area.height],
    ] as const) {
      if (start === end) {
        if (start < min || start > max) high = -1
      } else {
        const t1 = (min - start) / (end - start),
          t2 = (max - start) / (end - start)
        low = Math.max(low, Math.min(t1, t2))
        high = Math.min(high, Math.max(t1, t2))
      }
    }
    if (low <= high) return true
  }
  return false
}
function cancelDrag() {
  selection.value = undefined
  draft.value = undefined
  drag = undefined
}
function end(e: PointerEvent) {
  if (drag?.id !== e.pointerId) return
  if (drag.erase) {
    move(e)
    if (selection.value) eraseSelection(selection.value)
    else if (drag.item) unshare(drag.item.id)
    cancelDrag()
    return
  }
  if (draft.value && (tool.value === 'board_pen' || drag.x !== e.clientX || drag.y !== e.clientY)) {
    const d = draft.value
    const latest = items.get(d.id)
    // Keep an edit received while moving or resizing the note.
    if (!latest) submit(JSON.stringify(d))
    else if (drag.resize) submit(JSON.stringify({ ...latest, w: d.w, h: d.h }))
    else submit(JSON.stringify({ ...latest, x: d.x, y: d.y }))
  }
  if (!draft.value) rememberView()
  cancelDrag()
}
function scrollNote(e: WheelEvent) {
  const box = e.currentTarget as HTMLElement
  if (tool.value === 'board_move' && !e.ctrlKey && box.scrollHeight > box.clientHeight) e.stopPropagation()
}
function scale(factor: number) {
  if (!canvas.value) return
  const rect = canvas.value.getBoundingClientRect()
  const next = Math.min(4, Math.max(0.25, zoom.value * factor))
  ox.value = rect.width / 2 + ((ox.value - rect.width / 2) * next) / zoom.value
  oy.value = rect.height / 2 + ((oy.value - rect.height / 2) * next) / zoom.value
  zoom.value = next
  rememberView()
}
const participants = ref<HTMLDialogElement>(),
  editor = ref<HTMLDialogElement>()
const entry = ref(''),
  editing = ref<Item>()
const dropping = ref(false)
const icons = {
  board_move:
    'M8 11V5a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7c-3 0-5-2-7-5l-3-5c-1-2 1-3 3-2l2 2z',
  board_pen: 'M4 16 17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1z M14 6l4 4',
  board_erase: 'M9 21 3 15q-1-1 0-2L14 2l8 8-11 11H9Zm-2-12 8 8m-4 4h11',
  chat: 'M4 4h16v13H9l-5 4z M8 9h8 M8 13h5',
  note: 'M4 3h16v12l-6 6H4z M14 21v-6h6 M8 10h8m-4-4v8',
  folder: 'M2 5h8l2 3h10v12H2z',
  trash: 'M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15m-9 4v7m4-7v7',
  file: 'M20 11 11 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6L9 17a2 2 0 0 1-3-3l8-8',
  image: 'M3 3h18v18H3z M3 17l6-6 4 4 3-3 5 5 M15 8a1 1 0 1 0 2 0 1 1 0 1 0-2 0',
  moon: 'M21 14A9 9 0 1 1 10 3a8 8 0 0 0 11 11Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
}
function openNote(e?: MouseEvent) {
  const rect = canvas.value?.getBoundingClientRect()
  if (!rect) return
  const x = e ? e.clientX - rect.left : rect.width / 2
  const y = e ? e.clientY - rect.top : rect.height / 2
  const hit = e ? items.get((e.target as Element).closest('[data-id]')?.getAttribute('data-id') ?? '') : undefined
  if (hit?.file || (e && tool.value !== 'board_move')) return
  editing.value = hit?.text
    ? { ...hit, paper: hit.paper ?? papers[0] }
    : {
        id: newId(),
        x: Math.round((x - ox.value) / zoom.value - 94),
        y: Math.round((y - oy.value) / zoom.value - 64),
        color: colors[0] ?? '#343951',
        paper: nextPaper(),
      }
  if (!e) {
    // Repeated toolbar clicks should leave earlier notes reachable.
    const note = editing.value
    while (visible.value.some((i) => i.text && Math.abs(i.x - note.x) < 28 && Math.abs(i.y - note.y) < 28)) {
      note.x += 32
      note.y += 32
      if ((note.y + 132) * zoom.value + oy.value > rect.height - 65) {
        note.y = Math.round((80 - oy.value) / zoom.value)
        note.x = Math.round((16 - ox.value) / zoom.value) + visible.value.length * 3
        break
      }
    }
  }
  entry.value = hit?.text ?? ''
  editor.value?.showModal()
}
function saveNote() {
  const note = editing.value
  if (!entry.value.trim() || !note) return
  submit(JSON.stringify({ ...(items.get(note.id) ?? note), paper: note.paper, text: entry.value }))
  editor.value?.close()
  tool.value = 'board_move'
}
async function choose(image: boolean) {
  type PickerWindow = Window & {
    showOpenFilePicker?: (options?: {
      multiple?: boolean
      types?: Array<{ accept: Record<string, string[]> }>
    }) => Promise<FileSystemFileHandle[]>
  }
  const openPicker = (window as PickerWindow).showOpenFilePicker
  if (openPicker) {
    try {
      const picked = await openPicker({
        multiple: true,
        ...(image
          ? {
              types: [
                {
                  accept: {
                    'image/*': ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.svg'],
                    'video/*': ['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi', '.ogv', '.3gp', '.mpeg', '.mpg'],
                  },
                },
              ],
            }
          : {}),
      })
      const files = await Promise.all(picked.map((handle) => handle.getFile()))
      place(files, undefined, picked)
      return
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
    }
  }
  if (!picker.value) return
  picker.value.accept = image ? 'image/*,video/*' : ''
  picker.value.click()
}
async function drop(e: DragEvent) {
  dropping.value = false
  const transfer = e.dataTransfer
  if (!transfer) return
  const fallback = Array.from(transfer.files)
  const empty: string[] = []
  try {
    if (
      !Array.from(transfer.items).some((item) => 'webkitGetAsEntry' in item && item.webkitGetAsEntry()?.isDirectory)
    ) {
      const handleItems = Array.from(transfer.items).filter((item) => item.kind === 'file')
      const handles = await Promise.all(
        handleItems.map(async (item) => {
          if (!('getAsFileSystemHandle' in item)) return undefined
          try {
            const handle = await (
              item as DataTransferItem & { getAsFileSystemHandle: () => Promise<FileSystemHandle | null> }
            ).getAsFileSystemHandle()
            return handle?.kind === 'file' ? (handle as FileSystemFileHandle) : undefined
          } catch {
            return undefined
          }
        }),
      )
      place(fallback, { x: e.clientX, y: e.clientY }, handles.length === fallback.length ? handles : undefined)
      return
    }
    const { files } = await droppedFiles(transfer, empty)
    place(boardFolders(files, empty), { x: e.clientX, y: e.clientY })
  } catch {
    folderError.value = true
  }
}
function paste(e: ClipboardEvent) {
  if (e.target instanceof Element && e.target.closest('textarea, [contenteditable="true"]')) return
  if (e.target instanceof HTMLInputElement && !participants.value?.contains(e.target)) return
  if (participants.value?.open && !busy.value) {
    const id = boardInviteId(e.clipboardData?.getData('text/plain') ?? '')
    if (id) {
      e.preventDefault()
      participants.value.close()
      join(id)
    }
    return
  }
  if (!participants.value?.open && !editor.value?.open && e.clipboardData?.files.length) {
    e.preventDefault()
    place(e.clipboardData.files)
  }
}
function hue(id: string) {
  return 'hsl(' + String(parseInt(id.slice(0, 4), 16) % 360) + ' 59% 46%)'
}
const board = ref<HTMLElement>()
const nativeFullscreen = ref(false)
const expanded = ref(false)
const fullscreen = computed(() => nativeFullscreen.value || expanded.value)
const fullscreenLabel = computed(() => t(fullscreen.value ? 'fullscreen_exit' : 'fullscreen_enter'))

function syncFullscreen() {
  nativeFullscreen.value = !!board.value && document.fullscreenElement === board.value
}
async function toggleFullscreen() {
  const element = board.value
  if (!element) return
  if (expanded.value) {
    expanded.value = false
  } else if (document.fullscreenElement === element) {
    await document.exitFullscreen().catch(() => undefined)
  } else {
    try {
      if (document.fullscreenEnabled && element.requestFullscreen) {
        await element.requestFullscreen()
        return
      }
    } catch {
      // Fullscreen may be denied by the browser or embedding page.
    }
    expanded.value = element.isConnected
  }
}
function exitExpandedOnEscape(event: KeyboardEvent) {
  if (
    event.key === 'Escape' &&
    expanded.value &&
    !event.defaultPrevented &&
    !board.value?.querySelector('dialog[open]')
  ) {
    expanded.value = false
  }
}
onActivated(() => {
  window.addEventListener('paste', paste)
  document.addEventListener('fullscreenchange', syncFullscreen)
  document.addEventListener('keydown', exitExpandedOnEscape)
})
onDeactivated(() => {
  for (const dialog of [clearing.value, participants.value, editor.value]) dialog?.close()
  presence()
  window.removeEventListener('paste', paste)
  document.removeEventListener('fullscreenchange', syncFullscreen)
  document.removeEventListener('keydown', exitExpandedOnEscape)
  if (nativeFullscreen.value) void document.exitFullscreen().catch(() => undefined)
  nativeFullscreen.value = false
  expanded.value = false
})
function dismiss() {
  folderError.value = false
  storageFailed.value = false
  error.value = false
}
function reset() {
  zoom.value = 1
  ox.value = 0
  oy.value = 0
  rememberView()
}
function leave() {
  disconnect()
  participants.value?.close()
}
</script>
<template>
  <section
    v-if="ready"
    ref="board"
    class="whiteboard"
    :aria-label="t('board')"
    :class="{ dark, dropping, 'board-expanded': expanded }"
    @dragover.prevent="dropping = true"
    @dragleave.self="dropping = false"
    @drop.prevent="drop"
  >
    <svg
      ref="canvas"
      class="canvas"
      :class="tool"
      :aria-label="t('board')"
      @dblclick="openNote"
      @pointerleave="presence()"
      @pointerdown="start"
      @pointermove="move"
      @pointerup="end"
      @pointercancel="cancelDrag"
      @lostpointercapture="cancelDrag"
      @wheel.prevent="scale($event.deltaY > 0 ? 0.9 : 1.1)"
    >
      <defs>
        <pattern id="dots" :width="28 * zoom" :height="28 * zoom" patternUnits="userSpaceOnUse" :x="ox" :y="oy">
          <circle cx="3" cy="3" r="1.25" fill="var(--dot)" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill="url(#dots)" />
      <g :transform="'translate(' + ox + ' ' + oy + ') scale(' + zoom + ')'">
        <g
          v-for="i in [...visible, ...(draft ? [draft] : [])]"
          :key="i === draft ? 'draft' : i.id"
          :data-id="i.id"
          :transform="'translate(' + i.x + ' ' + i.y + ')'"
          :opacity="draft?.id === i.id && draft !== i ? 0.25 : 1"
        >
          <foreignObject v-if="i.file" :width="i.w ?? 232" :height="i.h ?? 260">
            <template v-for="file in [files.get(i.id)]" :key="file?.id">
              <div
                v-if="file"
                class="float file"
                :style="{ borderTopColor: i.paper, height: i.h ? i.h + 'px' : undefined }"
                @dblclick.stop
              >
                <template v-for="preview in [previews.get(i.id)]" :key="preview">
                  <pre v-if="preview?.startsWith('text:')">{{ preview.slice(5) }}</pre>
                  <canvas v-else-if="preview" v-thumbnail="preview" :aria-label="file.name" />
                  <div v-else class="extension">
                    <svg viewBox="0 0 24 24"><path :d="file.name.endsWith('.tar') ? icons.folder : icons.file" /></svg
                    >{{
                      file.name.includes('.') ? file.name.split('.').pop()?.slice(0, 8).toUpperCase() : t('board_file')
                    }}
                  </div>
                </template>
                <bdi :title="file.name"
                  ><span v-if="videoName(file.name)" aria-hidden="true">▶ </span>{{ file.name }}</bdi
                >
                <div class="row" @pointerdown.stop>
                  <small>{{ fileSize(file.size) }}</small>
                  <button v-if="file.offline && file.needsPermission" @click="attachments.restoreAccess(file.id)">
                    {{ t('board_restore') }}
                  </button>
                  <small v-else-if="file.offline">{{ t('board_unavailable') }}</small>
                  <button v-else-if="!file.source" @click="unshare(file.id)">{{ t('board_unshare') }}</button>
                  <button v-else-if="active === file.id" @click="attachments.cancel()">
                    {{ progress }}% · {{ t('board_cancel') }}
                  </button>
                  <button v-else :disabled="!!active" @click="attachments.download(file)">
                    ↓ {{ t('board_download') }}
                  </button>
                </div>
                <span v-if="tool === 'board_move'" class="resize" :title="t('board_resize')"></span>
              </div>
            </template>
          </foreignObject>
          <foreignObject v-else-if="i.text" :width="i.w ?? 172" :height="i.h ?? 132">
            <div class="note" :style="{ background: i.paper, color: i.color }">
              <div class="note-text" @wheel="scrollNote">{{ i.text }}</div>
              <template v-if="tool === 'board_move'">
                <button
                  class="edit-note"
                  :aria-label="t('board_edit')"
                  :title="t('board_edit')"
                  @pointerdown.stop
                  @click.stop="openNote($event)"
                >
                  <svg viewBox="0 0 24 24"><path :d="icons.board_pen" /></svg>
                </button>
                <span class="resize" :title="t('board_resize')" @dblclick.stop></span>
              </template>
            </div>
          </foreignObject>
          <polyline
            v-else
            :points="i.points?.join(' ')"
            fill="none"
            :stroke="i.color"
            stroke-width="4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </g>
      </g>
      <rect v-if="canvasSelection" class="erase-area" v-bind="canvasSelection" />
    </svg>

    <div v-if="!visible.length && !draft" class="welcome">
      <div class="radar"></div>
      <h2>{{ t('board_title') }}</h2>
      <p>{{ t('board_hint') }}</p>
      <small>{{ t('board_transfer') }}</small>
    </div>
    <template v-for="[id, p] in people" :key="id">
      <div
        v-if="p.x !== undefined && p.y !== undefined"
        class="cursor"
        :style="{ left: p.x * zoom + ox + 'px', top: p.y * zoom + oy + 'px', background: hue(id) }"
      >
        {{ p.name }}
      </div>
    </template>
    <dialog ref="clearing" aria-labelledby="clear-title">
      <h2 id="clear-title">{{ t('board_clear') }}</h2>
      <p>{{ t('board_confirm') }}</p>
      <div class="row">
        <button autofocus @click="clearing?.close()">{{ t('board_cancel') }}</button
        ><button class="danger" @click="clearAll">{{ t('board_clear') }}</button>
      </div>
    </dialog>
    <section class="float peers">
      <button class="members" @click="participants?.showModal()">
        <BoardAvatar :id="self" :name="name" />
        <BoardAvatar v-for="[id, p] in [...people].slice(0, 3)" :id="id" :key="id" :name="p.name" />
        <span>{{ count + 1 }} {{ t('board_here') }}</span>
      </button>
      <button
        class="chat-toggle"
        :title="t('board_chat')"
        :aria-label="t('board_chat')"
        :aria-expanded="chatOpen"
        @click="toggleChat"
      >
        <svg viewBox="0 0 24 24"><path :d="icons.chat" /></svg>
        <span v-if="unread">{{ unread }}</span>
      </button>
      <button
        :title="t('board_theme')"
        :aria-label="t('board_theme')"
        @click="chooseAppearance(dark ? 'light' : 'dark')"
      >
        <svg viewBox="0 0 24 24"><path :d="dark ? icons.sun : icons.moon" /></svg>
      </button>
      <button
        class="trash"
        :disabled="!items.size"
        :title="t('board_clear')"
        :aria-label="t('board_clear')"
        @click="clearing?.showModal()"
      >
        <svg viewBox="0 0 24 24"><path :d="icons.trash" /></svg>
      </button>
      <button :title="fullscreenLabel" :aria-label="fullscreenLabel" @click="toggleFullscreen">
        <UiIcon :name="fullscreen ? 'fullscreen-exit' : 'fullscreen'" />
      </button>
    </section>
    <BoardChat :open="chatOpen" :messages="messages" :self="self" @close="toggleChat" @send="sendChat" />
    <div v-if="error || folderError || storageFailed" class="float warning" role="alert">
      {{ t(folderError ? 'board_folder_error' : storageFailed ? 'board_storage_error' : 'board_file_error')
      }}<button @click="dismiss">×</button>
    </div>
    <input ref="folder" hidden type="file" webkitdirectory multiple @change="chooseFolder" />
    <input ref="picker" hidden type="file" multiple @change="attachFiles" />
    <nav class="float">
      <div v-if="tool === 'board_pen'" class="float palette">
        <button v-for="c in colors" :key="c" :aria-label="c" :aria-pressed="color === c" @click="color = c">
          <i :style="{ background: c }"></i>
        </button>
      </div>
      <button class="primary" :aria-label="t('board_note')" @click="openNote()">
        <svg viewBox="0 0 24 24"><path :d="icons.note" /></svg><span>{{ t('board_note') }}</span>
      </button>
      <button
        v-for="kind in ['image', 'file'] as const"
        :key="kind"
        :aria-label="t(kind === 'image' ? 'board_image' : 'board_attach')"
        :title="t(kind === 'image' ? 'board_image' : 'board_attach')"
        @click="choose(kind === 'image')"
      >
        <svg viewBox="0 0 24 24"><path :d="icons[kind]" /></svg
        ><span>{{ t(kind === 'image' ? 'board_image' : 'board_file') }}</span>
      </button>
      <button :title="t('board_folder')" :aria-label="t('board_folder')" @click="folder?.click()">
        <svg viewBox="0 0 24 24"><path :d="icons.folder" /></svg><span>{{ t('board_folder') }}</span>
      </button>
      <hr />
      <button
        v-for="key in tools"
        :key="key"
        :title="key === 'board_erase' ? t('board_erase_area') : t(key)"
        :aria-label="t(key)"
        :aria-pressed="tool === key"
        @click="tool = key"
      >
        <svg viewBox="0 0 24 24"><path :d="icons[key]" /></svg>
      </button>
      <hr />
      <div class="zoom" :aria-label="t('board_zoom')">
        <button @click="scale(0.8)">−</button
        ><button :title="t('board_reset')" @click="reset">{{ Math.round(zoom * 100) }}%</button
        ><button @click="scale(1.25)">+</button>
      </div>
    </nav>
    <dialog ref="participants">
      <div class="row">
        <h2>{{ t('board_room') }}</h2>
        <button :aria-label="t('close')" @click="participants?.close()">×</button>
      </div>
      <div class="names">
        <div class="row"><BoardAvatar :id="self" :name="name" />{{ name }} · {{ t('board_you') }}</div>
        <div v-for="[id, p] in people" :key="id" class="row"><BoardAvatar :id="id" :name="p.name" />{{ p.name }}</div>
      </div>
      <details @toggle="($event.target as HTMLDetailsElement).open && !busy && connect()">
        <summary>{{ t('board_link') }}</summary>
        <input
          v-if="invite"
          readonly
          :value="invite"
          :aria-label="t('board_link')"
          @focus="($event.target as HTMLInputElement).select()"
        />
      </details>
      <button v-if="count || busy" class="chip" @click="leave">{{ t('board_offline') }}</button>
    </dialog>
    <dialog ref="editor" class="paper" :style="{ background: editing?.paper }">
      <form @submit.prevent="saveNote">
        <textarea
          v-model="entry"
          autofocus
          :placeholder="t('board_text')"
          @keydown.ctrl.enter.prevent="saveNote"
        ></textarea>
        <div v-if="editing" class="row swatches" role="group" :aria-label="t('board_color')">
          <button
            v-for="c in papers"
            :key="c"
            type="button"
            :aria-label="c"
            :style="{ background: c }"
            :aria-pressed="editing.paper === c"
            @click="editing.paper = c"
          ></button>
        </div>
        <div class="row">
          <button type="button" class="cancel" @click="editor?.close()">{{ t('board_cancel') }}</button
          ><button class="primary" :disabled="!entry.trim()">{{ t('save') }}</button>
        </div>
      </form>
    </dialog>
    <div v-if="dropping" class="drop">{{ t('board_attach') }}</div>
  </section>
</template>
<style scoped>
.whiteboard {
  --bg: var(--paper);
  --dot: color-mix(in srgb, var(--muted) 32%, transparent);
  --panel: var(--surface);
  --shadow: 0 4px 16px #0001;
  container: whiteboard / inline-size;
  position: relative;
  height: max(360px, calc(100dvh - var(--ui-topbar) - var(--player) - 48px));
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--bg);
  color: var(--ink);
  line-height: 1.45;
  user-select: none;
}
.whiteboard:fullscreen,
.whiteboard.board-expanded {
  width: 100%;
  height: 100%;
  border: 0;
  border-radius: 0;
}
.whiteboard.board-expanded {
  position: fixed;
  inset: 0;
  z-index: 40;
}
:global(#workspace:has(.whiteboard.board-expanded)) {
  z-index: 40;
}

* {
  box-sizing: border-box;
}
.canvas {
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: grab;
}
.canvas:active {
  cursor: grabbing;
}
.board_pen,
.board_erase {
  cursor: crosshair;
}
.dark polyline {
  filter: brightness(2.4);
}
.note {
  position: relative;
  width: 100%;
  height: 100%;
  padding: 14px 32px 16px 14px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.28;
  background: #fff0a5;
  border-radius: 5px;
  box-shadow: 0 4px 8px #1112;
}
.note-text {
  height: 100%;
  overflow: auto;
  scrollbar-width: thin;
}
.edit-note {
  position: absolute;
  right: 2px;
  top: 3px;
  min-width: 28px;
  padding: 4px;
  height: 30px;
}
.swatches {
  margin: 10px 0 18px;
}
.swatches button {
  min-width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid #34395155;
}
.swatches button[aria-pressed='true'] {
  outline: 2px solid #343951;
  outline-offset: 2px;
}
.chat-toggle {
  position: relative;
}
.chat-toggle span {
  position: absolute;
  top: -5px;
  right: -4px;
  padding: 2px 5px;
  border-radius: 12px;
  font-size: 11px;
  background: var(--accent);
  color: white;
}
.erase-area {
  fill: #ef444422;
  stroke: #ef4444;
  stroke-dasharray: 6 3;
  pointer-events: none;
}
.board_erase .file .row {
  pointer-events: none;
}
foreignObject {
  pointer-events: none;
  overflow: visible;
}
.note {
  pointer-events: auto;
}
.float,
.welcome,
dialog {
  background: var(--panel);
  color: inherit;
  border: 1px solid var(--line);
  border-radius: 15px;
  box-shadow: var(--shadow);
  backdrop-filter: blur(14px);
}
.float,
.row,
.zoom,
button {
  display: flex;
  align-items: center;
  gap: 7px;
}
.float {
  position: absolute;
  padding: 6px;
  gap: 4px;
}
.peers {
  top: max(14px, env(safe-area-inset-top));
  right: 14px;
}
i {
  width: 9px;
  height: 9px;
  background: #94a3b8;
  border-radius: 50%;
}
button {
  font: 600 13px var(--font-sans);
  color: inherit;
  background: transparent;
  border: 0;
  border-radius: 9px;
  justify-content: center;
  min-width: 34px;
  height: 35px;
  padding: 0 9px;
  cursor: pointer;
  white-space: nowrap;
}
button:disabled {
  opacity: 0.55;
  cursor: default;
}
button:hover,
.chip,
button[aria-pressed='true'] {
  background: var(--soft);
}
button[aria-pressed='true'],
.file button {
  color: var(--accent);
}
.primary {
  color: white;
  background: var(--accent);
  padding: 0 14px;
}
.primary:hover,
.chip:hover {
  background: var(--accent);
  filter: brightness(0.9);
  color: white;
}
svg:not(.canvas, .avatar) {
  height: 18px;
  width: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex: none;
}
.members {
  color: var(--muted);
  gap: 0;
}
.members span {
  margin-left: 7px;
}
.avatar {
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 50%;
  border: 2px solid var(--panel);
}
.members .avatar {
  margin-left: -6px;
}
.names .row {
  justify-content: flex-start;
  margin: 5px 0;
}
.names {
  max-height: 30vh;
  overflow: auto;
}
details {
  margin: 16px 0;
}
summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 10px;
}
header.float {
  height: 48px;
}
.welcome {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  width: min(420px, 90vw);
  border-radius: 20px;
  text-align: center;
  padding: 29px 25px;
  box-shadow: none;
  pointer-events: none;
  background: color-mix(in srgb, var(--panel) 86%, transparent);
}
.radar {
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  background: #6366f11e;
  border-radius: 50%;
  margin: auto;
}
.radar:before,
.radar:after {
  content: '';
  position: absolute;
  border-radius: 50%;
  width: 16px;
  height: 16px;
  background: var(--accent);
}
.radar:after {
  width: 44px;
  height: 44px;
  background: none;
  border: 2px solid #6366f165;
  animation: pulse 2.3s ease-out infinite;
}
@keyframes pulse {
  from {
    transform: scale(0.45);
  }
  to {
    opacity: 0;
    transform: scale(1.35);
  }
}
@media (prefers-reduced-motion: reduce) {
  .radar:after {
    animation: none;
  }
}
.welcome h2,
dialog h2 {
  font-size: 20px;
  margin: 12px 0 7px;
  letter-spacing: -0.02em;
}
p,
small {
  color: var(--muted);
}
.welcome p {
  margin: 0 0 9px;
  font-size: 14.5px;
}
small {
  display: block;
  font-size: 13px;
}
nav {
  bottom: max(16px, env(safe-area-inset-bottom));
  left: 50%;
  transform: translateX(-50%);
}
hr {
  margin: 0 3px;
  height: 22px;
  border: 0;
  border-left: 1px solid var(--line);
}
.zoom {
  gap: 0;
  color: var(--muted);
}
.zoom button {
  min-width: 30px;
  padding: 0 6px;
}
.zoom button:not(:nth-child(2)) {
  font-size: 18px;
}
.palette {
  bottom: calc(100% + 10px);
  left: 50%;
  transform: translateX(-50%);
}
.palette i {
  height: 18px;
  width: 18px;
}
.cursor {
  position: absolute;
  border-radius: 0 9px 9px 9px;
  padding: 4px 9px;
  color: white;
  pointer-events: none;
  font-size: 12px;
  transform: translate(8px, 12px);
}
.cursor:before {
  content: '';
  position: absolute;
  left: -9px;
  top: -13px;
  background: inherit;
  width: 15px;
  height: 19px;
  clip-path: polygon(0 0, 100% 65%, 52% 68%, 24% 100%);
}
.file {
  border-top-width: 5px;
  pointer-events: auto;
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: 100%;
  padding: 10px;
  cursor: grab;
}
.file canvas,
.file pre,
.extension {
  display: block;
  width: 100%;
  height: 140px;
  object-fit: contain;
  background: var(--soft);
  border-radius: 8px;
  margin: 0 0 8px;
  pointer-events: none;
}
.file canvas,
.file pre,
.extension {
  flex: 1 1 auto;
  min-height: 0;
}
.file pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow: hidden;
  padding: 10px;
  font: 12px/1.45 monospace;
}
.extension {
  height: 74px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 700;
  color: var(--muted);
}
.file .row {
  margin-right: 12px;
  justify-content: space-between;
}
.file button {
  font-size: 12px;
  padding: 0 5px;
}
.file small {
  font-size: 12px;
}

.row input {
  flex: 1;
  min-width: 0;
}
bdi {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.warning {
  left: 14px;
  top: 76px;
  padding: 14px;
  width: min(365px, 92vw);
  z-index: 2;
}
.share {
  display: block;
}
.share small {
  margin-bottom: 8px;
}
dialog {
  padding: 22px;
  width: min(400px, 94vw);
  margin: auto;
}
dialog::backdrop {
  background: #0f172a44;
  backdrop-filter: blur(3px);
}
dialog .row {
  justify-content: space-between;
}
.names {
  flex-wrap: wrap;
  overflow-wrap: anywhere;
  color: var(--muted);
}
h2 {
  margin: 0;
}

input,
textarea {
  width: 100%;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--bg);
  font: inherit;
  color: inherit;
}
.paper,
.paper textarea {
  background: #ffffff66;
  color: #343951;
  border: 0;
}
.paper .cancel {
  padding: 0 14px;
  color: #493a18;
  background: #fff8d5;
  border: 1px solid #d9bf60;
}
.paper .cancel:hover {
  background: #fffdf2;
  border-color: #b69a40;
}
.paper .cancel:active {
  background: #f6e18b;
}
.paper .cancel:focus-visible {
  outline: 2px solid #4338ca;
  outline-offset: 2px;
}
textarea {
  resize: none;
  height: min(42dvh, 360px);
  user-select: text;
  outline: none;
  font-size: 18px;
}
.drop {
  position: absolute;
  inset: 0;
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  box-shadow: inset 0 0 0 4px var(--accent);
  display: grid;
  place-items: center;
  font-size: 24px;
  pointer-events: none;
}
@container whiteboard (max-width: 640px) {
  nav span,
  .members .avatar:nth-of-type(n + 4) {
    display: none;
  }
  nav.float {
    gap: 1px;
  }
  nav button,
  .primary {
    min-width: 32px;
    padding: 0 7px;
  }
  hr {
    margin: 0 1px;
  }
  .peers {
    right: 6px;
    gap: 0;
    padding: 4px;
  }
  .members {
    padding: 0 5px;
  }
  .members span {
    margin-left: 3px;
  }
  .peers button {
    min-width: 30px;
    padding: 0 5px;
    font-size: 12px;
  }
}
@container whiteboard (max-width: 390px) {
  .members .avatar:nth-of-type(n + 3) {
    display: none;
  }
  .zoom button {
    min-width: 24px;
    padding: 0 3px;
  }
  nav button,
  .primary {
    min-width: 29px;
    padding: 0 5px;
  }
}
@media (max-height: 440px) {
  .welcome {
    padding: 12px;
  }
  .radar,
  .welcome small {
    display: none;
  }
}
.resize {
  position: absolute;
  bottom: 0;
  right: 0;
  width: 24px;
  height: 24px;
  cursor: nwse-resize;
  touch-action: none;
}
.resize::after {
  content: '';
  position: absolute;
  inset: 6px;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  border-radius: 0 0 4px;
  opacity: 0.5;
}
.resize:hover::after {
  opacity: 1;
}
.trash:hover {
  color: #d63748;
}
.danger,
.danger:hover {
  background: #c33242;
  color: white;
}
@container whiteboard (max-width: 365px) {
  .members .avatar:not(:first-child) {
    display: none;
  }
  nav hr {
    display: none;
  }
  nav button,
  .primary {
    min-width: 26px;
    padding: 0 4px;
  }
}
</style>
