<script lang="ts">
interface PhotoMeta {
  title?: string
  description?: string
  takenAt?: number
  favorited?: boolean
  archived?: boolean
  trashed?: boolean
  lat?: number
  lng?: number
}

interface PhotoItem {
  path: string
  name: string
  album: string
  isVideo: boolean
  size: number
  mtime: number
  takenAt: number
  metaPath: string | null
  metaLoaded: boolean
  description: string
  favorited: boolean
  archived: boolean
  trashed: boolean
  lat: number
  lng: number
  thumbKey: string
  thumbUrl?: string
  aspect?: number
}

const META_STORAGE_KEY = 'fiio-disc-host.photoMeta.v1'
const metaCache = new Map<string, PhotoMeta>()
let metaSaveTimer: ReturnType<typeof setTimeout> | null = null

function loadMetaCache(): void {
  if (metaCache.size || typeof localStorage === 'undefined') return
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, PhotoMeta | null>
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === 'object') metaCache.set(k, v)
    }
  } catch {
    // Ignore corrupt cache.
  }
}

function scheduleSaveMetaCache(): void {
  if (metaSaveTimer || typeof localStorage === 'undefined') return
  metaSaveTimer = setTimeout(() => {
    metaSaveTimer = null
    try {
      const obj: Record<string, PhotoMeta> = {}
      let count = 0
      for (const [k, v] of metaCache.entries()) {
        if (count++ >= 5000) break
        obj[k] = v
      }
      localStorage.setItem(META_STORAGE_KEY, JSON.stringify(obj))
    } catch {
      // Ignore quota errors.
    }
  }, 800)
}

loadMetaCache()
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|heic|heif|avif)$/i
const VIDEO_EXT = /\.(mp4|mov|m4v|webm)$/i
const SKIP_ALBUMS = new Set(['bin', 'trash', 'failed videos', 'locked folder'])

function guessTakenAt(name: string, album: string, mtime: number): number {
  const dt = /(?:^|\D)(20\d{2}|19\d{2})[-_]?([01]\d)[-_]?([0-3]\d)(?:[-_T]([0-2]\d)([0-5]\d)([0-5]\d))?/.exec(name)
  if (dt) {
    const y = Number(dt[1])
    const m = Number(dt[2]) - 1
    const d = Number(dt[3])
    const hh = dt[4] ? Number(dt[4]) : 12
    const mm = dt[5] ? Number(dt[5]) : 0
    const ss = dt[6] ? Number(dt[6]) : 0
    const ts = new Date(y, m, d, hh, mm, ss).getTime()
    if (Number.isFinite(ts) && ts > 0) return ts
  }
  const unixMs = /^(\d{13})\D/.exec(name)
  if (unixMs) {
    const ts = Number(unixMs[1])
    if (ts > 946684800000 && ts < 4102444800000) return ts
  }
  const yr = /photos from (\d{4})/i.exec(album)
  if (yr) return new Date(Number(yr[1]), 0, 1, 12, 0, 0).getTime()
  return mtime > 0 ? mtime * 1000 : Date.now()
}
</script>

<script setup lang="ts">
/**
 * Google Photos-style gallery supporting Google Photos Takeout exports
 * (album folders + `.supplemental-metadata.json` / `.json` sidecars) as well
 * as ordinary photo folders on the player's TF card.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { encodeCardPath, type Manifest } from '../cardmode/scan'
import ViewHeading from '../components/common/ViewHeading.vue'
import { locale, t } from '../i18n'
import { deleteCardFile, hostState, normalizeFolder } from '../stores/hostState'
import { getManifest, manifestSnapshot } from '../stores/manifestStore'
import UiIcon from '../ui/UiIcon.vue'
import { isUsbConnected, usbWebReady } from '../stores/usb'
import MediaImportButton from './MediaImportButton.vue'
import {
  getCachedAspect,
  getCachedThumbUrl,
  loadPhoto,
  resolvePhotoThumb,
  resolveVideoThumb,
  setCachedAspect,
  thumbKey as makeThumbKey,
} from './photoThumbs'

const PAGE_STEP = 60
const renderStart = ref(0)
const renderLimit = ref(PAGE_STEP)
const sentinel = ref<HTMLElement | null>(null)
let sentinelObserver: IntersectionObserver | null = null
let thumbObserver: IntersectionObserver | null = null
// Keep only nearby cells queued. Vue calls function refs again on every
// render, so observing an in-flight cell again would multiply its callbacks.
const cells = new WeakMap<Element, PhotoItem>()
const mountedCells = new Map<string, Element>()
const nearby = new Set<Element>()
const running = new Set<string>()
let disposed = false

function pumpThumbs(): void {
  if (disposed || activeItem.value) return
  const limit = isUsbConnected() ? 1 : 2
  for (const el of nearby) {
    if (running.size >= limit) break
    const item = cells.get(el)
    if (!item || !el.isConnected || item.thumbUrl) {
      nearby.delete(el)
      continue
    }
    const key = item.thumbKey
    if (running.has(key)) continue
    nearby.delete(el)
    running.add(key)
    const resolve = item.isVideo ? resolveVideoThumb : resolvePhotoThumb
    void resolve(key, fileUrl(item.path), (aspect) => {
      if (!disposed) item.aspect = aspect
    })
      .then((url) => {
        if (!disposed && url) item.thumbUrl = url
      })
      .finally(() => {
        running.delete(key)
        if (!disposed) requestAnimationFrame(pumpThumbs)
      })
  }
}

function observeThumb(el: Element | null, item: PhotoItem): void {
  if (!el) {
    const old = mountedCells.get(item.thumbKey)
    if (old) {
      nearby.delete(old)
      thumbObserver?.unobserve(old)
      mountedCells.delete(item.thumbKey)
      cells.delete(old)
    }
    return
  }
  if (cells.get(el) === item) return
  mountedCells.set(item.thumbKey, el)
  cells.set(el, item)
  if (item.thumbUrl) return
  if (typeof IntersectionObserver === 'undefined') {
    nearby.add(el)
    pumpThumbs()
    return
  }
  thumbObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) nearby.add(entry.target)
        else nearby.delete(entry.target)
      }
      pumpThumbs()
    },
    { rootMargin: '180px 0px' },
  )
  thumbObserver.observe(el)
}

type Tab = 'timeline' | 'albums' | 'favorites' | 'trash'

const tab = ref<Tab>('timeline')
const selectedAlbum = ref<string | null>(null)
const items = ref<PhotoItem[]>([])
const loading = ref(false)
const activePath = ref<string | null>(null)
const showInfo = ref(false)
let hydrationTimer: number | undefined

const folders = computed(() => hostState.settings.photoFolders)
const importFolder = computed(() => hostState.settings.photoImportFolder)

function fileUrl(path: string): string {
  return `/files${encodeCardPath(path)}`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function underFolder(filePath: string, folder: string): string | null {
  const normBase = normalizeFolder(folder)
  const lower = filePath.toLowerCase()
  const baseLower = normBase.toLowerCase()
  if (normBase === '/') return filePath.slice(1)
  if (!lower.startsWith(`${baseLower}/`)) return null
  return filePath.slice(normBase.length + 1)
}

async function fetchMeta(metaPath: string): Promise<PhotoMeta> {
  const cached = metaCache.get(metaPath)
  if (cached) return cached
  try {
    const res = await fetch(fileUrl(metaPath), { cache: 'force-cache', signal: AbortSignal.timeout(15000) })
    if (!res.ok) return {}
    const raw = (await res.json()) as {
      title?: string
      description?: string
      favorited?: boolean
      archived?: boolean
      trashed?: boolean
      photoTakenTime?: { timestamp?: string | number }
      creationTime?: { timestamp?: string | number }
      geoData?: { latitude?: number; longitude?: number }
      geoDataExif?: { latitude?: number; longitude?: number }
    }
    const tsRaw = raw.photoTakenTime?.timestamp ?? raw.creationTime?.timestamp
    const tsNum = tsRaw !== undefined ? Number(tsRaw) : NaN
    const geo = raw.geoData && (raw.geoData.latitude || raw.geoData.longitude) ? raw.geoData : raw.geoDataExif
    const parsed: PhotoMeta = {
      title: typeof raw.title === 'string' ? raw.title : undefined,
      description: typeof raw.description === 'string' ? raw.description : '',
      takenAt: Number.isFinite(tsNum) && tsNum > 0 ? tsNum * 1000 : undefined,
      favorited: Boolean(raw.favorited),
      archived: Boolean(raw.archived),
      trashed: Boolean(raw.trashed),
      lat: geo?.latitude || 0,
      lng: geo?.longitude || 0,
    }
    metaCache.set(metaPath, parsed)
    scheduleSaveMetaCache()
    return parsed
  } catch {
    return {}
  }
}

let hydrationRun = 0

async function hydrateMetadataBatch(list: PhotoItem[]): Promise<void> {
  const run = ++hydrationRun
  const cancelled = () => disposed || activePath.value !== null || items.value !== list || run !== hydrationRun
  if (cancelled()) return
  const queue = list.filter((it) => it.metaPath && !it.metaLoaded).slice(0, 120)
  const batch = isUsbConnected() ? 1 : 3
  const results = new Map<PhotoItem, PhotoMeta>()
  for (let i = 0; i < queue.length; i += batch) {
    await Promise.all(
      queue.slice(i, i + batch).map(async (item) => {
        if (item.metaPath) results.set(item, await fetchMeta(item.metaPath))
      }),
    )
    if (cancelled()) return
    // Each date change invalidates the entire timeline. Commit groups of
    // dates together instead of sorting the library after every USB read.
    if (results.size < 12 && i + batch < queue.length) continue
    for (const [it, meta] of results) {
      it.metaLoaded = true
      if (meta.takenAt) it.takenAt = meta.takenAt
      if (meta.description) it.description = meta.description
      if (meta.favorited) it.favorited = true
      if (meta.archived) it.archived = true
      if (meta.trashed) it.trashed = true
      if (meta.lat) it.lat = meta.lat
      if (meta.lng) it.lng = meta.lng
    }
    results.clear()
  }
}

function applyManifest(manifest: Manifest): void {
  if (disposed) return
  const prevByPath = new Map(items.value.map((it) => [it.path, it]))
  const pathSet = new Set(manifest.entries.map((e) => e.path.toLowerCase()))
  const sidecarByLower = new Map<string, string>()
  for (const e of manifest.entries) {
    if (!e.is_dir && /\.json$/i.test(e.name)) {
      sidecarByLower.set(e.path.toLowerCase(), e.path)
    }
  }

  const found: PhotoItem[] = []
  for (const entry of manifest.entries) {
    if (entry.is_dir) continue
    const isImg = IMAGE_EXT.test(entry.name)
    const isVid = !isImg && VIDEO_EXT.test(entry.name)
    if (!isImg && !isVid) continue
    let rel: string | null = null
    for (const f of folders.value) {
      rel = underFolder(entry.path, f)
      if (rel !== null) break
    }
    if (rel === null) continue
    const prev = prevByPath.get(entry.path)
    if (prev && prev.size === entry.size && prev.mtime === entry.mtime) {
      found.push(prev)
      continue
    }
    const album = rel.includes('/') ? (rel.split('/')[0] ?? 'Unsorted') : 'Photos'
    const low = entry.path.toLowerCase()
    const supKey = `${low}.supplemental-metadata.json`
    const jsonKey = `${low}.json`
    const metaPath =
      sidecarByLower.get(supKey) ??
      sidecarByLower.get(jsonKey) ??
      (pathSet.has(supKey) ? `${entry.path}.supplemental-metadata.json` : null)
    const cached = metaPath ? metaCache.get(metaPath) : undefined
    const albumLow = album.toLowerCase()
    const key = makeThumbKey(entry.path, entry.size, entry.mtime)
    found.push({
      path: entry.path,
      name: entry.name,
      album,
      isVideo: isVid,
      size: entry.size,
      mtime: entry.mtime,
      takenAt: cached?.takenAt ?? guessTakenAt(entry.name, album, entry.mtime),
      metaPath,
      metaLoaded: Boolean(cached),
      description: cached?.description ?? '',
      favorited: Boolean(cached?.favorited),
      archived: Boolean(cached?.archived),
      trashed: Boolean(cached?.trashed) || SKIP_ALBUMS.has(albumLow),
      lat: cached?.lat ?? 0,
      lng: cached?.lng ?? 0,
      thumbKey: key,
      thumbUrl: getCachedThumbUrl(key),
      aspect: getCachedAspect(key),
    })
  }
  found.sort((a, b) => b.takenAt - a.takenAt)
  if (renderStart.value >= found.length) {
    renderStart.value = 0
    renderLimit.value = PAGE_STEP
  }
  items.value = found
  // Defer JSON sidecar hydration slightly so visible thumbnails win the network first.
  clearTimeout(hydrationTimer)
  hydrationTimer = window.setTimeout(() => void hydrateMetadataBatch(items.value), 300)
}

async function load(force = false): Promise<void> {
  if (!items.value.length && manifestSnapshot.value) {
    applyManifest(manifestSnapshot.value)
  }
  loading.value = !items.value.length
  try {
    const manifest = await getManifest(force)
    if (!manifest || (manifest === manifestSnapshot.value && items.value.length && !force)) return
    applyManifest(manifest)
  } finally {
    loading.value = false
  }
}

watch(manifestSnapshot, (next) => {
  if (next?.entries) applyManifest(next)
})

const visibleItems = computed(() => {
  if (tab.value === 'trash') return items.value.filter((i) => i.trashed)
  if (tab.value === 'favorites') return items.value.filter((i) => !i.trashed && i.favorited)
  if (selectedAlbum.value) return items.value.filter((i) => i.album === selectedAlbum.value)
  return items.value.filter((i) => !i.trashed && !i.archived)
})

const orderedItems = computed(() => [...visibleItems.value].sort((a, b) => b.takenAt - a.takenAt))
const pagedVisibleItems = computed(() => orderedItems.value.slice(renderStart.value, renderLimit.value))

const groupedTimeline = computed(() => {
  const curYear = new Date().getFullYear()
  const dayFmtThisYear = new Intl.DateTimeFormat(locale.value, { weekday: 'short', day: 'numeric', month: 'short' })
  const dayFmtOtherYear = new Intl.DateTimeFormat(locale.value, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
  const shortFmt = new Intl.DateTimeFormat(locale.value, { month: 'short', year: 'numeric' })
  const groups = new Map<string, { key: string; year: number; label: string; shortLabel: string; items: PhotoItem[] }>()
  for (const item of pagedVisibleItems.value) {
    const d = new Date(item.takenAt)
    const year = d.getFullYear()
    const key = `${year}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    let g = groups.get(key)
    if (!g) {
      g = {
        key,
        year,
        label: (year === curYear ? dayFmtThisYear : dayFmtOtherYear).format(d),
        shortLabel: shortFmt.format(d),
        items: [],
      }
      groups.set(key, g)
    }
    g.items.push(item)
  }
  return Array.from(groups.values()).sort((a, b) => b.key.localeCompare(a.key))
})

const scrubberRail = ref<HTMLElement | null>(null)
const scrubberHover = ref(false)
const scrubberDragging = ref(false)
const scrubberScrolling = ref(false)
const scrubberVisible = computed(() => scrubberHover.value || scrubberDragging.value || scrubberScrolling.value)
const hoverRatio = ref(0)
const hoverLabel = ref('')
let scrollHideTimer: ReturnType<typeof setTimeout> | null = null
let ignoreScrollUntil = 0

function findMonthAtRatio(ratio: number) {
  const list = timelineMonths.value
  if (!list.length) return null
  for (const m of list) {
    if (ratio >= m.startRatio && ratio <= m.endRatio) return m
  }
  return (ratio <= 0 ? list[0] : list[list.length - 1]) ?? null
}

function onWindowScroll(): void {
  const list = timelineMonths.value
  if (list.length <= 1 || (tab.value === 'albums' && !selectedAlbum.value) || activeItem.value) return
  if (scrubberDragging.value || scrubberHover.value || Date.now() < ignoreScrollUntil) return
  const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight)
  const rawRatio = Math.max(0, Math.min(1, window.scrollY / maxScroll))
  const total = Math.max(1, visibleItems.value.length)
  const ratio = (renderStart.value + rawRatio * pagedVisibleItems.value.length) / total
  hoverRatio.value = ratio
  hoverLabel.value = findMonthAtRatio(ratio)?.label ?? ''
  scrubberScrolling.value = true
  if (scrollHideTimer) clearTimeout(scrollHideTimer)
  scrollHideTimer = setTimeout(() => {
    scrubberScrolling.value = false
  }, 1200)
}

/**
 * Unique (year, month) entries for the timeline rail, positioned proportionally
 * to the number of photos in each month so the rail matches actual scroll position.
 */
const timelineMonths = computed(() => {
  const shortFmt = new Intl.DateTimeFormat(locale.value, { month: 'short', year: 'numeric' })
  const months = new Map<
    string,
    {
      key: string
      year: number
      month: number
      label: string
      targetGroupKey: string
      startIndex: number
      endIndex: number
      startRatio: number
      endRatio: number
    }
  >()
  const sorted = orderedItems.value
  const total = Math.max(1, sorted.length)
  for (const [i, item] of sorted.entries()) {
    const d = new Date(item.takenAt)
    const year = d.getFullYear()
    const month = d.getMonth() + 1
    const mKey = `${year}-${String(month).padStart(2, '0')}`
    const dayKey = `${mKey}-${String(d.getDate()).padStart(2, '0')}`
    let m = months.get(mKey)
    if (!m) {
      m = {
        key: mKey,
        year,
        month,
        label: shortFmt.format(d),
        targetGroupKey: dayKey,
        startIndex: i,
        endIndex: i + 1,
        startRatio: i / total,
        endRatio: (i + 1) / total,
      }
      months.set(mKey, m)
    }
    m.endIndex = Math.max(m.endIndex, i + 1)
    m.endRatio = m.endIndex / total
  }
  return Array.from(months.values()).sort((a, b) => b.key.localeCompare(a.key))
})

const timelineTicks = computed(() => {
  const list = timelineMonths.value
  if (list.length <= 1) return []
  const seenYears = new Set<number>()
  let lastDotPct = -10
  let lastYearPct = -10
  const ticks: Array<{ key: string; year: number; label: string; showYear: boolean; topPct: number }> = []
  for (const m of list) {
    const topPct = Math.max(0, Math.min(100, m.startRatio * 100))
    const showYear = !seenYears.has(m.year)
    if (showYear) {
      seenYears.add(m.year)
      // Keep year pills readable without piling directly on top of each other.
      if (topPct - lastYearPct < 2.6) continue
      lastYearPct = topPct
      lastDotPct = topPct
      ticks.push({ key: m.key, year: m.year, label: m.label, showYear: true, topPct })
    } else {
      if (topPct - lastDotPct < 1.2 || topPct - lastYearPct < 2.0) continue
      lastDotPct = topPct
      ticks.push({ key: m.key, year: m.year, label: m.label, showYear: false, topPct })
    }
  }
  return ticks
})

function scrubToClientY(clientY: number, scroll: boolean): void {
  const rail = scrubberRail.value
  const list = timelineMonths.value
  if (!rail || !list.length) return
  const rect = rail.getBoundingClientRect()
  const trackTop = rect.top + 24
  const trackHeight = Math.max(1, rect.height - 48)
  const ratio = Math.max(0, Math.min(1, (clientY - trackTop) / trackHeight))
  hoverRatio.value = ratio
  const target = findMonthAtRatio(ratio)
  if (!target) return
  hoverLabel.value = target.label
  if (scroll) {
    ignoreScrollUntil = Date.now() + 250
    if (target.startIndex < renderStart.value || target.startIndex >= renderLimit.value) {
      // Jump directly to this month instead of mounting the entire preceding library.
      renderStart.value = Math.max(0, target.startIndex - PAGE_STEP)
      renderLimit.value = Math.min(visibleItems.value.length, target.startIndex + PAGE_STEP)
      void nextTick(() => {
        document
          .getElementById(`photo-month-${target.targetGroupKey}`)
          ?.scrollIntoView({ behavior: 'auto', block: 'start' })
      })
    } else {
      document
        .getElementById(`photo-month-${target.targetGroupKey}`)
        ?.scrollIntoView({ behavior: 'auto', block: 'start' })
    }
  }
}

function onScrubPointerDown(event: PointerEvent): void {
  scrubberDragging.value = true
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.setPointerCapture(event.pointerId)
  scrubToClientY(event.clientY, true)
}
function onScrubPointerMove(event: PointerEvent): void {
  scrubToClientY(event.clientY, scrubberDragging.value)
}
function onScrubPointerUp(event: PointerEvent): void {
  if (!scrubberDragging.value) return
  scrubberDragging.value = false
  if (event.currentTarget instanceof HTMLElement && event.currentTarget.hasPointerCapture(event.pointerId))
    event.currentTarget.releasePointerCapture(event.pointerId)
}

const albums = computed(() => {
  const map = new Map<string, [PhotoItem, ...PhotoItem[]]>()
  for (const item of items.value) {
    if (SKIP_ALBUMS.has(item.album.toLowerCase()) && tab.value !== 'trash') continue
    const list = map.get(item.album)
    if (list) list.push(item)
    else map.set(item.album, [item])
  }
  return Array.from(map.entries())
    .map(([name, list]) => ({
      name,
      count: list.length,
      cover: list.find((i) => !i.isVideo) ?? list[0],
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
})

const activeList = computed(() => (selectedAlbum.value || tab.value !== 'albums' ? orderedItems.value : []))
const activeIndex = computed(() =>
  activePath.value === null ? -1 : activeList.value.findIndex((i) => i.path === activePath.value),
)
const activeItem = computed(() => activeList.value[activeIndex.value] ?? null)
const viewerUrl = ref('')
const viewerFailed = ref(false)
const retry = ref(0)

watch([activeItem, retry], ([item], _, cleanup) => {
  viewerUrl.value = ''
  viewerFailed.value = false
  if (!item) {
    pumpThumbs()
    clearTimeout(hydrationTimer)
    hydrationTimer = window.setTimeout(() => void hydrateMetadataBatch(items.value), 300)
    return
  }
  hydrationRun++
  if (item.isVideo) return
  const request = new AbortController()
  let url = ''
  cleanup(() => {
    request.abort()
    if (url) URL.revokeObjectURL(url)
  })
  void loadPhoto(fileUrl(item.path), request.signal)
    .then((blob) => {
      if (request.signal.aborted) return
      url = URL.createObjectURL(blob)
      viewerUrl.value = url
    })
    .catch(() => {
      if (!request.signal.aborted) viewerFailed.value = true
    })
})
watch(usbWebReady, (ready) => {
  if (!ready) return
  if (viewerFailed.value) retry.value++
  // Revisit cells that were waiting on the interrupted transfer.
  for (const el of mountedCells.values()) {
    if (cells.get(el)?.thumbUrl) continue
    thumbObserver?.unobserve(el)
    thumbObserver?.observe(el)
  }
})

function onImgLoad(item: PhotoItem, event: Event): void {
  const img = event.target as HTMLImageElement | null
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    const aspect = img.naturalWidth / img.naturalHeight
    item.aspect = aspect
    setCachedAspect(item.thumbKey, aspect)
  }
}

function selectTab(id: Tab): void {
  tab.value = id
  selectedAlbum.value = null
}

function openPhoto(item: PhotoItem): void {
  activePath.value = item.path
}

function closeViewer(): void {
  resetZoom()
  activePath.value = null
  showInfo.value = false
}

const zoom = ref(1)
const panX = ref(0)
const panY = ref(0)
const isPanning = ref(false)
let panStartX = 0
let panStartY = 0
let panOrigX = 0
let panOrigY = 0

function resetZoom(): void {
  zoom.value = 1
  panX.value = 0
  panY.value = 0
  isPanning.value = false
}

function toggleZoom(): void {
  if (zoom.value > 1) resetZoom()
  else zoom.value = 2.2
}

function onViewerWheel(event: WheelEvent): void {
  if (activeItem.value?.isVideo) return
  event.preventDefault()
  const next = Math.max(1, Math.min(5, zoom.value * (event.deltaY < 0 ? 1.18 : 0.85)))
  zoom.value = Number(next.toFixed(2))
  if (zoom.value <= 1.01) resetZoom()
}

function onViewerPointerDown(event: PointerEvent): void {
  if (zoom.value <= 1 || activeItem.value?.isVideo) return
  isPanning.value = true
  panStartX = event.clientX
  panStartY = event.clientY
  panOrigX = panX.value
  panOrigY = panY.value
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.setPointerCapture(event.pointerId)
}

function onViewerPointerMove(event: PointerEvent): void {
  if (!isPanning.value) return
  panX.value = panOrigX + (event.clientX - panStartX)
  panY.value = panOrigY + (event.clientY - panStartY)
}

function onViewerPointerUp(event: PointerEvent): void {
  if (!isPanning.value) return
  isPanning.value = false
  if (event.currentTarget instanceof HTMLElement && event.currentTarget.hasPointerCapture(event.pointerId))
    event.currentTarget.releasePointerCapture(event.pointerId)
}

function stepViewer(delta: number): void {
  if (activeIndex.value < 0 || !activeList.value.length) return
  resetZoom()
  const len = activeList.value.length
  activePath.value = activeList.value[(activeIndex.value + delta + len) % len]?.path ?? null
}

function onKeydown(e: KeyboardEvent): void {
  if (activeIndex.value < 0) return
  if (e.key === 'Escape') closeViewer()
  else if (e.key === 'ArrowRight') stepViewer(1)
  else if (e.key === 'ArrowLeft') stepViewer(-1)
  else if (e.key === 'i' || e.key === 'I') showInfo.value = !showInfo.value
}

async function removeActive(): Promise<void> {
  const item = activeItem.value
  if (!item) return
  if (!confirm(`Delete "${item.name}" from the card?`)) return
  if (await deleteCardFile(item.path)) {
    const index = activeIndex.value
    items.value = items.value.filter((i) => i.path !== item.path)
    if (!activeList.value.length) closeViewer()
    else activePath.value = activeList.value[Math.min(index, activeList.value.length - 1)]?.path ?? null
  }
}

watch(folders, () => {
  if (manifestSnapshot.value) applyManifest(manifestSnapshot.value)
  else void load(false)
})
watch([tab, selectedAlbum], () => {
  renderStart.value = 0
  renderLimit.value = PAGE_STEP
})
watch(sentinel, (el) => {
  sentinelObserver?.disconnect()
  if (!el || typeof IntersectionObserver === 'undefined') return
  sentinelObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting) && renderLimit.value < visibleItems.value.length) {
        renderLimit.value += PAGE_STEP
      }
    },
    { rootMargin: '600px 0px' },
  )
  sentinelObserver.observe(el)
})
onMounted(() => {
  document.documentElement.classList.add('photos-hide-scrollbar')
  void load(false)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('scroll', onWindowScroll, { passive: true })
})
onBeforeUnmount(() => {
  disposed = true
  nearby.clear()
  mountedCells.clear()
  clearTimeout(hydrationTimer)
  document.documentElement.classList.remove('photos-hide-scrollbar')
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('scroll', onWindowScroll)
  if (scrollHideTimer) clearTimeout(scrollHideTimer)
  sentinelObserver?.disconnect()
  thumbObserver?.disconnect()
})
</script>

<template>
  <ViewHeading
    eyebrow="GOOGLE PHOTOS"
    :title="selectedAlbum ?? t('photos')"
    :meta="`${items.length} items`"
  >
    <div class="flex flex-wrap items-center gap-10 self-end">
      <nav class="flex flex-wrap gap-4 rounded-24 bg-soft p-4">
        <button
          v-for="id in (['timeline', 'albums', 'favorites', 'trash'] as Tab[])"
          :key="id"
          type="button"
          class="rounded-20 px-12 py-6 text-footnote font-medium capitalize transition-colors"
          :class="
            tab === id && !selectedAlbum
              ? 'bg-selected text-ink'
              : 'text-muted hover:bg-hover hover:text-ink'
          "
          @click="selectTab(id)"
        >
          {{ id === 'timeline' ? 'Photos' : id === 'albums' ? 'Albums' : id === 'favorites' ? 'Favorites' : 'Archive / Bin' }}
        </button>
      </nav>
      <MediaImportButton
        :target-folder="importFolder"
        accept="image/*,video/*,.json"
        label="Import photos"
      />
    </div>
  </ViewHeading>

  <button
    v-if="selectedAlbum"
    type="button"
    class="mb-14 inline-flex items-center gap-6 rounded-full border border-line bg-raised px-12 py-5 text-footnote text-secondary hover:bg-hover hover:text-ink"
    @click="selectedAlbum = null"
  >
    <UiIcon name="back" class="size-14" />
    <span>All albums</span>
  </button>

  <p v-if="loading" class="text-body text-muted">Loading photos…</p>
  <div
    v-else-if="!items.length"
    class="max-w-680 rounded-14 border border-line bg-raised p-24 text-body text-muted"
  >
    No photos found in <code>{{ folders.join(', ') }}</code>. Copy your <strong>Google Photos</strong> Takeout folder
    to the card or use <strong>Import photos</strong>. Folder paths can be changed in <strong>Settings → Media</strong>.
  </div>

  <!-- Albums grid -->
  <div
    v-else-if="tab === 'albums' && !selectedAlbum"
    class="grid grid-cols-5 gap-16 wide:grid-cols-6 compact:grid-cols-3 phone:grid-cols-2"
  >
    <button
      v-for="album in albums"
      :key="album.name"
      type="button"
      class="group flex flex-col text-left"
      @click="selectedAlbum = album.name"
    >
      <div class="relative aspect-square w-full overflow-hidden rounded-12 bg-soft">
        <img
          v-if="!album.cover.isVideo"
          :ref="(el) => observeThumb(el as Element | null, album.cover)"
          :data-thumb-key="album.cover.thumbKey"
          :src="album.cover.thumbUrl || undefined"
          :alt="album.name"
          loading="lazy"
          decoding="async"
          class="size-full object-cover transition-transform duration-200 group-hover:scale-105"
        />
        <div v-else class="grid size-full place-items-center text-muted">
          <UiIcon name="film" class="size-36" />
        </div>
      </div>
      <strong class="mt-8 truncate text-body font-semibold text-ink">{{ album.name }}</strong>
      <small class="text-caption text-muted">{{ album.count }} items</small>
    </button>
  </div>

  <!-- Timeline / Filtered dense grid -->
  <div v-else class="grid gap-26 pr-20 phone:pr-0">
    <button
      v-if="renderStart"
      type="button"
      class="py-10 text-accent"
      @click="renderStart = Math.max(0, renderStart - PAGE_STEP)"
    >
      {{ t('photo_previous') }}
    </button>
    <section v-for="group in groupedTimeline" :id="`photo-month-${group.key}`" :key="group.key">
      <h2 class="sticky top-0 z-10 m-0 mb-10 bg-paper/90 py-6 text-callout font-semibold capitalize text-ink backdrop-blur-sm">
        {{ group.label }}
      </h2>
      <div class="flex flex-wrap gap-4 after:grow-[999999999] after:content-['']">
        <button
          v-for="item in group.items"
          :key="item.path"
          :ref="(el) => observeThumb(el as Element | null, item)"
          :data-thumb-key="item.thumbKey"
          :aria-label="item.name"
          type="button"
          class="group relative h-210 min-w-90 grow overflow-hidden rounded-2 bg-soft compact:h-160 phone:h-120"
          :style="
            item.aspect
              ? { flexGrow: item.aspect, flexBasis: `${Math.round(item.aspect * 190)}px` }
              : { flexGrow: 1.33, flexBasis: '240px' }
          "
          @click="openPhoto(item)"
        >
          <img
            v-if="item.thumbUrl"
            :src="item.thumbUrl"
            :alt="item.name"
            decoding="async"
            class="h-full w-full object-cover transition-transform duration-150 group-hover:scale-[1.02]"
            @load="onImgLoad(item, $event)"
          />
          <div v-else-if="item.isVideo" class="grid h-full w-full place-items-center bg-black/80 text-white/80">
            <UiIcon name="play" class="size-24" />
          </div>
          <span
            v-if="item.isVideo"
            class="absolute top-6 right-6 inline-flex items-center gap-4 rounded-full bg-black/65 px-7 py-2 text-[10px] font-semibold text-white"
          >
            <UiIcon name="play" filled class="size-9" />
            <span>VIDEO</span>
          </span>
        </button>
      </div>
    </section>
    <div v-if="renderLimit < visibleItems.length" ref="sentinel" class="h-40" aria-hidden="true" />
    <p v-if="!groupedTimeline.length" class="text-body text-muted">Nothing here yet.</p>
  </div>

  <!-- Google Photos-style right hover timeline scrubber (fixed, smooth fade, theme-aware) -->
  <div
    v-if="timelineTicks.length > 1 && (tab !== 'albums' || selectedAlbum) && !activeItem"
    ref="scrubberRail"
    class="fixed top-96 right-8 bottom-[calc(var(--player)+8px)] z-30 w-56 cursor-row-resize select-none touch-none transition-opacity duration-300 ease-in-out phone:hidden"
    :class="scrubberVisible ? 'opacity-100' : 'opacity-0'"
    aria-label="Timeline scrubber"
    @pointerenter="scrubberHover = true"
    @pointerleave="scrubberHover = false"
    @pointerdown="onScrubPointerDown"
    @pointermove="onScrubPointerMove"
    @pointerup="onScrubPointerUp"
    @pointercancel="onScrubPointerUp"
  >
    <div class="relative h-full w-full">
      <div class="absolute inset-x-0 top-24 bottom-24 right-10">
        <div
          v-for="tick in timelineTicks"
          :key="tick.key"
          class="pointer-events-none absolute right-0 -translate-y-1/2"
          :style="{ top: `${tick.topPct}%` }"
        >
          <span
            v-if="tick.showYear"
            class="block translate-x-8 rounded-[10px] border border-neutral-200/90 bg-white/85 px-8 text-[12px] leading-[16px] font-medium whitespace-nowrap tracking-[0.008em] text-neutral-800 shadow-xs dark:border-white/10 dark:bg-[#131314]/70 dark:text-[#e3e3e3]"
          >
            {{ tick.year }}
          </span>
          <span
            v-else
            class="block translate-x-2 rounded-[3px] bg-white/60 p-[1px] dark:bg-[#131314]/45"
          >
            <span class="block size-4 rounded-full bg-neutral-400/90 dark:bg-neutral-400/80" />
          </span>
        </div>
        <Transition
          enter-active-class="transition-opacity duration-200 ease-out"
          enter-from-class="opacity-0"
          enter-to-class="opacity-100"
          leave-active-class="transition-opacity duration-200 ease-in"
          leave-from-class="opacity-100"
          leave-to-class="opacity-0"
        >
          <div
            v-if="scrubberVisible && hoverLabel"
            class="pointer-events-none absolute -right-10 flex h-48 -translate-y-1/2 items-start"
            :style="{ top: `${hoverRatio * 100}%` }"
          >
            <div
              class="box-border h-26 min-w-72 rounded-tl-[4px] border-b-2 border-[#1a73e8] bg-white/95 px-8 py-2 text-center text-[14px] leading-[20px] font-medium whitespace-nowrap text-neutral-900 ring-1 ring-neutral-200/90 shadow-[0_1px_2px_rgba(0,0,0,0.12),0_2px_6px_2px_rgba(0,0,0,0.08)] dark:border-[#a8c7fa] dark:bg-[#131314]/90 dark:text-[#e3e3e3] dark:ring-white/10 dark:shadow-[0_1px_2px_rgba(0,0,0,0.3),0_2px_6px_2px_rgba(0,0,0,0.15)]"
            >
              {{ hoverLabel }}
            </div>
            <span class="pointer-events-none absolute top-24 right-0 h-[1px] w-40 bg-[#1a73e8] dark:bg-[#a8c7fa]" />
          </div>
        </Transition>
      </div>
    </div>
  </div>

  <!-- Fullscreen Lightbox teleported to body so sidebar/transforms never clip arrows or panel -->
  <Teleport to="body">
    <div
      v-if="activeItem"
      class="fixed inset-0 z-[999] flex overflow-hidden bg-black text-white"
      role="dialog"
      aria-modal="true"
    >
      <div
        class="relative flex min-w-0 flex-1 items-center justify-center overflow-hidden bg-black"
        :class="zoom > 1 ? (isPanning ? 'cursor-grabbing' : 'cursor-grab') : ''"
        @wheel="onViewerWheel"
        @pointerdown="onViewerPointerDown"
        @pointermove="onViewerPointerMove"
        @pointerup="onViewerPointerUp"
        @pointercancel="onViewerPointerUp"
      >
        <!-- Top scrim toolbar (64px) -->
        <div
          class="pointer-events-none absolute inset-x-0 top-0 z-30 flex h-64 items-center justify-between px-8"
          style="background: linear-gradient(to bottom, rgba(0, 0, 0, 0.65), 60%, transparent)"
        >
          <button
            type="button"
            class="pointer-events-auto grid size-48 place-items-center rounded-full text-white transition-colors duration-100 hover:bg-white/15"
            aria-label="Back"
            title="Back (Esc)"
            @click="closeViewer"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-24">
              <path d="M19 12H5" />
              <path d="m12 19-7-7 7-7" />
            </svg>
          </button>
          <div class="pointer-events-auto flex items-center gap-4">
            <button
              v-if="!activeItem.isVideo"
              type="button"
              class="grid size-40 place-items-center rounded-full text-white transition-colors duration-100 hover:bg-white/15"
              aria-label="Zoom"
              title="Zoom (scroll / double-click)"
              @click="toggleZoom"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-20">
                <circle cx="11" cy="11" r="7" />
                <path d="m21 21-4.3-4.3" />
                <path d="M8 11h6" />
                <path v-if="zoom <= 1" d="M11 8v6" />
              </svg>
            </button>
            <button
              type="button"
              class="grid size-40 place-items-center rounded-full text-white transition-colors duration-100 hover:bg-white/15"
              :class="{ 'bg-white/20': showInfo }"
              aria-label="Info"
              title="Info (I)"
              @click.stop="showInfo = !showInfo"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-20">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 16v-4" />
                <path d="M12 8h.01" />
              </svg>
            </button>
            <button
              type="button"
              class="grid size-40 place-items-center rounded-full text-white transition-colors duration-100 hover:bg-white/15"
              aria-label="Delete"
              title="Delete"
              @click="removeActive"
            >
              <UiIcon name="trash" class="size-20" />
            </button>
          </div>
        </div>

        <!-- Hover navigation zone: Previous (56x56 at left:28px) -->
        <div
          v-if="activeList.length > 1 && zoom <= 1"
          class="group/nav absolute inset-y-0 left-0 z-20 flex w-[18%] items-center justify-start pl-28"
          @click.stop="stepViewer(-1)"
        >
          <button
            type="button"
            class="grid size-56 place-items-center rounded-full bg-black/55 text-white opacity-0 transition-opacity duration-200 group-hover/nav:opacity-100 hover:bg-black/75"
            aria-label="Previous"
            title="Previous (←)"
            @click.stop="stepViewer(-1)"
          >
            <UiIcon name="chevron" class="size-32 rotate-90" />
          </button>
        </div>

        <video
          v-if="activeItem.isVideo"
          :key="activeItem.path"
          :src="fileUrl(activeItem.path)"
          controls
          autoplay
          class="h-full w-full object-contain"
        />
        <button v-else-if="viewerFailed" type="button" class="rounded-12 bg-white/10 p-16" @click="retry++">
          {{ t('photo_failed') }} · {{ t('offline_retry') }}
        </button>
        <span v-else-if="!viewerUrl" role="status">{{ t('photo_loading') }}</span>
        <img
          v-else
          :key="viewerUrl"
          :src="viewerUrl"
          decoding="async"
          :alt="activeItem.name"
          draggable="false"
          class="h-full w-full object-contain transition-transform duration-75 select-none"
          :style="{ transform: `translate(${panX}px, ${panY}px) scale(${zoom})` }"
          @error="viewerFailed = true"
          @dblclick="toggleZoom"
        />

        <!-- Hover navigation zone: Next (56x56 at right:28px) -->
        <div
          v-if="activeList.length > 1 && zoom <= 1"
          class="group/nav absolute inset-y-0 right-0 z-20 flex w-[18%] items-center justify-end pr-28"
          @click.stop="stepViewer(1)"
        >
          <button
            type="button"
            class="grid size-56 place-items-center rounded-full bg-black/55 text-white opacity-0 transition-opacity duration-200 group-hover/nav:opacity-100 hover:bg-black/75"
            aria-label="Next"
            title="Next (→)"
            @click.stop="stepViewer(1)"
          >
            <UiIcon name="chevron" class="size-32 -rotate-90" />
          </button>
        </div>
      </div>

      <!-- Google Photos GM3 Info panel (360px, #131314) -->
      <Transition
        enter-active-class="transition-transform duration-200 ease-out"
        enter-from-class="translate-x-full"
        enter-to-class="translate-x-0"
        leave-active-class="transition-transform duration-150 ease-in"
        leave-from-class="translate-x-0"
        leave-to-class="translate-x-full"
      >
        <aside
          v-if="showInfo"
          class="z-40 w-360 shrink-0 overflow-y-auto border-l border-white/10 bg-[#131314] text-[#e3e3e3] phone:fixed phone:inset-0 phone:w-full"
        >
          <div class="flex items-center gap-8 p-8">
            <button
              type="button"
              class="grid size-40 place-items-center rounded-full text-[#e3e3e3] hover:bg-white/10"
              aria-label="Close info"
              @click="showInfo = false"
            >
              <UiIcon name="close" class="size-20" />
            </button>
            <h3 class="m-0 pl-4 text-[22px] leading-[28px] font-normal">Info</h3>
          </div>
          <div class="px-24 py-14 text-[12px] leading-[16px] font-medium text-[#c4c7c5]">Details</div>
          <div class="grid">
            <div class="flex gap-16 px-24 py-14">
              <UiIcon name="clock" class="mt-2 size-24 shrink-0 text-[#c4c7c5]" />
              <div class="min-w-0">
                <div class="text-[16px] leading-[24px] text-[#e3e3e3]">
                  {{ new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' }).format(activeItem.takenAt) }}
                </div>
                <div class="text-[14px] leading-[20px] text-[#c4c7c5]">
                  {{ new Intl.DateTimeFormat(locale, { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(activeItem.takenAt) }}
                </div>
              </div>
            </div>
            <div class="flex gap-16 px-24 py-14">
              <UiIcon name="image" class="mt-2 size-24 shrink-0 text-[#c4c7c5]" />
              <div class="min-w-0">
                <div class="break-all text-[16px] leading-[24px] text-[#e3e3e3]">{{ activeItem.name }}</div>
                <div class="text-[14px] leading-[20px] text-[#c4c7c5]">{{ formatBytes(activeItem.size) }}</div>
              </div>
            </div>
            <div class="flex gap-16 px-24 py-14">
              <UiIcon name="folder" class="mt-2 size-24 shrink-0 text-[#c4c7c5]" />
              <div class="min-w-0">
                <div class="text-[16px] leading-[24px] text-[#e3e3e3]">{{ activeItem.album }}</div>
                <div v-if="activeItem.metaPath" class="text-[14px] leading-[20px] text-[#c4c7c5]">Google Photos JSON</div>
              </div>
            </div>
            <div v-if="activeItem.description" class="px-24 py-14 text-[14px] leading-[20px] whitespace-pre-wrap text-[#e3e3e3]">
              {{ activeItem.description }}
            </div>
            <div v-if="activeItem.lat || activeItem.lng" class="flex gap-16 px-24 py-14">
              <UiIcon name="pin" class="mt-2 size-24 shrink-0 text-[#c4c7c5]" />
              <div class="text-[14px] leading-[20px] text-[#c4c7c5]">
                {{ activeItem.lat.toFixed(5) }}, {{ activeItem.lng.toFixed(5) }}
              </div>
            </div>
          </div>
        </aside>
      </Transition>
    </div>
  </Teleport>
</template>

<style>
html.photos-hide-scrollbar,
html.photos-hide-scrollbar body {
  scrollbar-width: none;
}
html.photos-hide-scrollbar::-webkit-scrollbar,
html.photos-hide-scrollbar body::-webkit-scrollbar {
  display: none;
}
</style>
