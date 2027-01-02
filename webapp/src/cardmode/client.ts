/**
 * Card-mode transport running inside the page (no Service Worker).
 *
 * Implements stale-while-revalidate startup, progressive non-blocking library
 * updates, lazy on-demand embedded cover extraction, and bounded ObjectURL
 * caching.
 */
import { cacheGet } from '../lib/idb'
import { isCoverRemoved } from '../lib/mediaLookup'
import { readUSB } from '../stores/usb'
import { CARD_HEALTH, CardLibrary } from './library'
import { loadLibrarySnapshot, saveLibrarySnapshot, SNAPSHOT_SCHEMA_VERSION, type LibrarySnapshot } from './snapshot'
import {
  basename,
  cardPathFromUrl,
  decodeLyricsBytes,
  encodeCardPath,
  fileKey,
  lyricsSidecarPath,
  normalizeCardPath,
  pickCoverSidecar,
  probeEmbeddedCover,
  reconcileLibraryChanges,
  scanLibrary,
  type CoverDirEntry,
  type Manifest,
  type ScannedFile,
} from './scan'
import { readHostFolder, type HostListing } from '../lib/hostFolderRead'

export interface CardScanState {
  phase: 'idle' | 'cached' | 'scanning' | 'ready' | 'error'
  done: number
  total: number
  deviceId: string
  cardId: string
  revision: string
}

const library = new CardLibrary()
/** Every manifest path: sidecar covers and lyrics exist only when listed. */
let cardPaths = new Set<string>()
let scanPromise: Promise<void> | null = null
const pendingAudio = new Set<string>()
let hydrated = false
let scanning = false
let lastScanCompletedAt = 0
/** Avoid re-walking the card on every page transition; explicit rescan overrides this. */
const RESCAN_COOLDOWN_MS = 120_000
let scanController: AbortController | null = null
let currentSnapshot: LibrarySnapshot | null = null
/** Bumped whenever a full scan or incremental update replaces the live library. */
let indexVersion = 0
let scanState: CardScanState = {
  phase: 'idle',
  done: 0,
  total: 0,
  deviceId: '',
  cardId: '',
  revision: '',
}
const scanListeners = new Set<(state: CardScanState) => void>()
const indexAppliedListeners = new Set<() => void>()

function updateScanState(patch: Partial<CardScanState>): void {
  scanState = { ...scanState, ...patch }
  for (const listener of scanListeners) listener(scanState)
}

export function getCardScanState(): CardScanState {
  return scanState
}

export function onCardScanState(listener: (state: CardScanState) => void): () => void {
  scanListeners.add(listener)
  listener(scanState)
  return () => scanListeners.delete(listener)
}

/**
 * Notified after an incremental batch has changed the live card library's
 * tracks (added, removed, moved or retagged), not on sidecar-only edits.
 * Full scans keep announcing completion through onCardScanState
 * (scanning -> ready with a new revision).
 */
export function onCardIndexApplied(listener: () => void): () => void {
  indexAppliedListeners.add(listener)
  return () => indexAppliedListeners.delete(listener)
}

function notifyIndexApplied(): void {
  for (const listener of indexAppliedListeners) listener()
}

/** Bounded LRU-ish Object URL cache for covers (prevents unbounded RAM growth). */
const MAX_COVER_URLS = 256
const coverUrls = new Map<string, string>()

/** Drops one track's cached cover Object URL after its cover was removed. */
export function forgetCardCover(path: string): void {
  const url = coverUrls.get(path)
  if (!url) return
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
  coverUrls.delete(path)
}

function coverObjectUrl(path: string, blob: Blob): string {
  const existing = coverUrls.get(path)
  if (existing) {
    // Refresh insertion order.
    coverUrls.delete(path)
    coverUrls.set(path, existing)
    return existing
  }
  if (typeof URL.createObjectURL !== 'function') return ''
  if (coverUrls.size >= MAX_COVER_URLS) {
    const oldest = coverUrls.keys().next().value
    if (oldest !== undefined) {
      const oldUrl = coverUrls.get(oldest)
      if (oldUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(oldUrl)
      coverUrls.delete(oldest)
    }
  }
  const url = URL.createObjectURL(blob)
  coverUrls.set(path, url)
  return url
}

/** Load cached snapshot immediately if present (zero network wait). */
async function hydrateFromSnapshot(): Promise<boolean> {
  if (hydrated) return library.isReady
  hydrated = true
  try {
    const snap = await loadLibrarySnapshot()
    if (!library.isReady && snap && snap.tracks.length > 0) {
      library.setTracks(snap.tracks)
      currentSnapshot = snap
      cardPaths = new Set(snap.paths)
      updateScanState({
        phase: 'cached',
        done: snap.tracks.length,
        total: snap.tracks.length,
        deviceId: snap.deviceId,
        cardId: snap.cardId,
        revision: snap.revision,
      })
      return true
    }
  } catch {
    // Ignore storage errors and fall back to network scan.
  }
  return false
}

/**
 * Ensure a scan has been started. If a cached snapshot is available, it is
 * loaded immediately while revalidation runs in the background.
 */
function startFullScan(forceRefresh = false, manifest?: Manifest, changedAudio?: ReadonlySet<string>): Promise<void> {
  if (!scanPromise || forceRefresh) {
    if (forceRefresh && scanController) scanController.abort()
    if (changedAudio) for (const path of changedAudio) pendingAudio.add(path)
    const changes = pendingAudio.size ? new Set(pendingAudio) : undefined
    const controller = new AbortController()
    scanController = controller
    scanning = true
    updateScanState({ phase: 'scanning' })
    scanPromise = (async () => {
      if (!forceRefresh) await hydrateFromSnapshot()
      if (scanController !== controller) return
      try {
        const scanned = await scanLibrary({
          signal: controller.signal,
          forceRefresh,
          manifest,
          changedAudio: changes,
          onProgress: (progress) => {
            if (controller.signal.aborted || progress.done === progress.total) return
            if (!library.isReady && progress.tracks) library.setTracks(progress.tracks)
            cardPaths = progress.paths
            updateScanState({
              phase: 'scanning',
              done: progress.done,
              total: progress.total,
            })
          },
        })
        if (!controller.signal.aborted) {
          library.setTracks(scanned.tracks)
          cardPaths = scanned.paths
          currentSnapshot = {
            schemaVersion: SNAPSHOT_SCHEMA_VERSION,
            deviceId: scanned.deviceId ?? scanState.deviceId,
            cardId: scanned.cardId ?? scanState.cardId,
            revision: scanned.revision ?? scanState.revision,
            etag: scanned.etag ?? currentSnapshot?.etag ?? null,
            signature: scanned.signature ?? currentSnapshot?.signature ?? '',
            updatedAt: Date.now(),
            tracks: scanned.tracks,
            paths: [...scanned.paths],
            ...(scanned.entries
              ? { entries: scanned.entries }
              : currentSnapshot?.entries
                ? { entries: currentSnapshot.entries }
                : {}),
          }
          indexVersion++
          pendingAudio.clear()
          lastScanCompletedAt = Date.now()
          updateScanState({
            phase: 'ready',
            done: scanned.tracks.length,
            total: scanned.tracks.length,
            deviceId: currentSnapshot.deviceId,
            cardId: currentSnapshot.cardId,
            revision: currentSnapshot.revision,
          })
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          scanPromise = null
          updateScanState({ phase: library.isReady ? 'ready' : 'error' })
          console.warn('card-mode scan failed', error)
        }
      } finally {
        if (scanController === controller) {
          scanning = false
          scanController = null
        }
      }
    })()
  }
  return scanPromise
}

interface PendingIndexBatch {
  changed: Set<string>
  moves: Map<string, string>
  usb: boolean
  manifest?: Promise<Manifest | null>
  waiters: Array<{ resolve: () => void }>
}

let pendingIndex: PendingIndexBatch | null = null
let indexWorkerRunning = false
let indexWorkerScheduled = false
let indexIdleWaiters: Array<() => void> = []

function hasActiveIndexWork(): boolean {
  return pendingIndex !== null || indexWorkerRunning || indexWorkerScheduled
}

/** Resolves once all queued and running incremental index batches settle. */
export function whenCardIndexIdle(): Promise<void> {
  if (!hasActiveIndexWork()) return Promise.resolve()
  return new Promise((resolve) => {
    indexIdleWaiters.push(resolve)
  })
}

function notifyIndexIdle(): void {
  if (hasActiveIndexWork() || !indexIdleWaiters.length) return
  const waiters = indexIdleWaiters
  indexIdleWaiters = []
  for (const resolve of waiters) resolve()
}

function remapCoverUrls(moves: ReadonlyMap<string, string>): void {
  if (!moves.size || !coverUrls.size) return
  const next = new Map<string, string>()
  for (const [path, url] of coverUrls) {
    let mapped = path
    for (const [oldPath, newPath] of moves) {
      if (path === oldPath || path.startsWith(`${oldPath}/`)) {
        mapped = newPath + path.slice(oldPath.length)
        break
      }
    }
    next.set(mapped, url)
  }
  coverUrls.clear()
  for (const [path, url] of next) coverUrls.set(path, url)
}

function makePendingBatch(): PendingIndexBatch {
  return { changed: new Set(), moves: new Map(), usb: false, waiters: [] }
}

function mergeBatchIntoPending(batch: PendingIndexBatch): void {
  if (!pendingIndex) pendingIndex = makePendingBatch()
  const pending = pendingIndex
  if (!pending.manifest) pending.manifest = batch.manifest
  for (const path of batch.changed) pending.changed.add(path)
  // This batch happened before the changes already waiting in pending, so
  // its move entries stay first; a later move of the same source wins.
  const mergedMoves = new Map(batch.moves)
  for (const [oldPath, newPath] of pending.moves) mergedMoves.set(oldPath, newPath)
  pending.moves = mergedMoves
  pending.usb ||= batch.usb
  pending.waiters.unshift(...batch.waiters)
}

async function processIndexBatch(batch: PendingIndexBatch): Promise<'done' | 'requeued'> {
  while (scanning && scanPromise) {
    await scanPromise.catch(() => undefined)
  }
  await hydrateFromSnapshot()
  if (!library.isReady || !currentSnapshot) {
    // Cold cache: reuse the queued manifest revalidation when one is already
    // running (USB), otherwise start one normal manifest scan. USB changes
    // must force it because the Host manifest cache was not invalidated.
    const manifest = batch.manifest ? await batch.manifest.catch(() => null) : null
    scanPromise = null
    await startFullScan(manifest ? false : batch.usb, manifest ?? undefined)
    remapCoverUrls(batch.moves)
    return 'done'
  }

  const version = indexVersion
  const base = currentSnapshot
  const result = await reconcileLibraryChanges({
    changed: batch.changed,
    moves: batch.moves,
    tracks: base.tracks,
    paths: base.paths,
    entries: base.entries,
  })

  if (scanning || indexVersion !== version || currentSnapshot !== base) {
    mergeBatchIntoPending(batch)
    return 'requeued'
  }

  if (result.fallback) {
    const manifest = batch.usb && batch.manifest ? await batch.manifest.catch(() => null) : null
    scanPromise = null
    await startFullScan(manifest ? false : batch.usb, manifest ?? undefined)
    remapCoverUrls(batch.moves)
    return 'done'
  }

  const tracksChanged =
    result.tracks.length !== base.tracks.length || result.tracks.some((track, i) => track !== base.tracks[i])
  if (tracksChanged) library.setTracks(result.tracks)
  cardPaths = result.paths
  // The old manifest revision and ETag no longer describe this snapshot;
  // clear them so the next scan revalidates against /api/library/status.
  const nextSnapshot: LibrarySnapshot = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    deviceId: base.deviceId,
    cardId: base.cardId,
    revision: '',
    etag: null,
    signature: result.signature,
    updatedAt: Date.now(),
    tracks: result.tracks,
    paths: [...result.paths],
    ...(result.entries ? { entries: result.entries } : base.entries ? { entries: base.entries } : {}),
  }
  currentSnapshot = nextSnapshot
  indexVersion++
  updateScanState({
    phase: 'ready',
    done: result.tracks.length,
    total: result.tracks.length,
    deviceId: nextSnapshot.deviceId,
    cardId: nextSnapshot.cardId,
    revision: scanState.revision || base.revision,
  })
  remapCoverUrls(batch.moves)
  // Cover, lyrics and sidecar-only writes update card paths and covers, not
  // the track list: only an actual library change asks views to reload.
  if (tracksChanged) notifyIndexApplied()
  await saveLibrarySnapshot(nextSnapshot)
  return 'done'
}

async function runIndexWorker(): Promise<void> {
  if (indexWorkerRunning) return
  indexWorkerRunning = true
  try {
    while (pendingIndex) {
      const batch = pendingIndex
      pendingIndex = null
      let outcome: 'done' | 'requeued' = 'done'
      try {
        outcome = await processIndexBatch(batch)
      } catch (error: unknown) {
        console.warn('card index refresh failed', error)
      }
      if (outcome === 'requeued') continue
      for (const waiter of batch.waiters) waiter.resolve()
    }
  } finally {
    indexWorkerRunning = false
    if (pendingIndex) {
      indexWorkerScheduled = true
      queueMicrotask(() => {
        indexWorkerScheduled = false
        void runIndexWorker()
      })
    } else {
      notifyIndexIdle()
    }
  }
}

/**
 * Apply changed paths to the warm browser library without a recursive card
 * walk. Calls made while the worker is busy coalesce into one next batch.
 * Folder invalidation happens synchronously in hostState before this starts.
 */
export function refreshCardIndex(
  changed: ReadonlySet<string>,
  moves?: ReadonlyMap<string, string>,
  options?: { usb?: boolean; manifest?: Promise<Manifest | null> },
): Promise<void> {
  const normalizedChanged = new Set<string>()
  for (const raw of changed) {
    const path = normalizeCardPath(raw)
    if (path) normalizedChanged.add(path)
  }
  const normalizedMoves = new Map<string, string>()
  if (moves) {
    for (const [rawOld, rawNew] of moves) {
      const oldPath = normalizeCardPath(rawOld)
      const newPath = normalizeCardPath(rawNew)
      if (!oldPath || !newPath || oldPath === newPath) continue
      normalizedMoves.set(oldPath, newPath)
      normalizedChanged.add(oldPath)
      normalizedChanged.add(newPath)
    }
  }
  if (!normalizedChanged.size && !normalizedMoves.size) return Promise.resolve()

  if (!pendingIndex) pendingIndex = makePendingBatch()
  const pending = pendingIndex
  for (const path of normalizedChanged) pending.changed.add(path)
  for (const [oldPath, newPath] of normalizedMoves) pending.moves.set(oldPath, newPath)
  if (options?.usb) pending.usb = true
  if (options?.manifest && !pending.manifest) pending.manifest = options.manifest
  const promise = new Promise<void>((resolve) => {
    pending.waiters.push({ resolve })
  })
  if (!indexWorkerRunning && !indexWorkerScheduled) {
    indexWorkerScheduled = true
    queueMicrotask(() => {
      indexWorkerScheduled = false
      void runIndexWorker()
    })
  }
  return promise
}

/**
 * Ensure a scan has been started. If a background index refresh is already
 * running (for example after an upload), wait for it instead of racing it
 * with a second full scan. Explicit force scans still start immediately.
 */
export function ensureScan(
  forceRefresh = false,
  manifest?: Manifest,
  changedAudio?: ReadonlySet<string>,
): Promise<void> {
  if (!forceRefresh && !scanPromise && hasActiveIndexWork()) {
    return whenCardIndexIdle().then(() => ensureScan(false, manifest, changedAudio))
  }
  return startFullScan(forceRefresh, manifest, changedAudio)
}

/** Re-check /api/library/status and manifest in the background. */
function rescan(): Promise<void> {
  if (scanning) return scanPromise ?? Promise.resolve()
  if (lastScanCompletedAt > 0 && Date.now() - lastScanCompletedAt < RESCAN_COOLDOWN_MS) {
    return Promise.resolve()
  }
  scanPromise = null
  return ensureScan(false)
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function textResponse(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function noContent(): Response {
  return new Response(null, { status: 204 })
}

/** The file bytes from USB when connected, else from the Host's file browser, Range header kept. */
async function fileFetch(path: string, range: string | null, fetchImpl: typeof fetch): Promise<Response> {
  try {
    const viaUsb = await readUSB(path, range)
    if (viaUsb) return viaUsb
  } catch {
    // Fall back to HTTP/HTTPS if USB read fails.
  }
  const headers: Record<string, string> = {}
  if (range !== null) headers.Range = range
  try {
    return await fetchImpl(`/files${encodeCardPath(path)}`, { headers, cache: 'no-cache' })
  } catch {
    return textResponse(404, 'No such file\n')
  }
}

async function dataResponse(query: string, params: URLSearchParams): Promise<Response> {
  if (query !== 'system_settings') {
    // Hydrate cached snapshot immediately without blocking if already available.
    await hydrateFromSnapshot()
    if (query === 'library_summary') {
      if (library.isReady) {
        // Stale-while-revalidate: serve immediately and check updates in background.
        void rescan()
      } else {
        await ensureScan()
      }
    } else if (!library.isReady) {
      await ensureScan()
    }
  }
  const answer = library.answer(query, params)
  if ('text' in answer) return textResponse(answer.status, answer.text)
  return jsonResponse(answer.status, answer.envelope)
}

/** The audio bytes: a passthrough that keeps 200/206, Content-Range and streaming. */
function audioResponse(path: string, request: Request, fetchImpl: typeof fetch): Promise<Response> {
  return fileFetch(path, request.headers.get('Range'), fetchImpl)
}

function coverFolder(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

/** Directory children of the indexed card, built lazily from the path set. */
let coverIndexSource: Set<string> | null = null
let coverIndexFolders = new Map<string, CoverDirEntry[]>()
function cardFolderEntries(): Map<string, CoverDirEntry[]> {
  if (coverIndexSource === cardPaths) return coverIndexFolders
  const folders = new Map<string, CoverDirEntry[]>()
  for (const path of cardPaths) {
    const folder = coverFolder(path).toLowerCase()
    let entries = folders.get(folder)
    if (!entries) {
      entries = []
      folders.set(folder, entries)
    }
    entries.push({ name: basename(path), path, is_dir: 0 })
  }
  coverIndexSource = cardPaths
  coverIndexFolders = folders
  return folders
}

async function infoResponse(path: string): Promise<Response> {
  await hydrateFromSnapshot()
  if (!library.isReady) await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  const sidecarCover = pickCoverSidecar(path, cardFolderEntries().get(coverFolder(path).toLowerCase()) ?? []) !== null
  const sidecarLyrics = cardPaths.has(lyricsSidecarPath(path))
  return jsonResponse(200, {
    path,
    format: track.format,
    bytes: track.size,
    durationMs: track.durationMs,
    sampleRate: track.sampleRate,
    bitDepth: track.bitDepth,
    channels: track.channels,
    bitRate: track.bitRate,
    cover: track.hasCover ? 'embedded' : sidecarCover ? 'folder' : null,
    lyrics: sidecarLyrics ? 'sidecar' : track.hasEmbeddedLyrics ? 'embedded' : null,
    year: track.year,
    tags: {
      title: track.title,
      artist: track.artist,
      album: track.album,
      genre: track.genre,
      date: track.year !== null ? String(track.year) : null,
    },
  })
}

/**
 * The real cover source of a track: embedded first, then the first sidecar in
 * coverSidecars order. `absent` is returned only when the embedded probe and
 * the sidecar lookup both confirmed there is none; read errors stay `unknown`
 * so a failed lookup never allows a write or an online search.
 *
 * `fresh` reads the track's folder listing instead of the cached index (used
 * for mutations, so a stale card snapshot cannot hide a file). Matching is
 * case-insensitive and returns the listing's exact path; `shared` reports
 * whether another track or the folder relies on that sidecar.
 */
export interface ResolveCardCoverOptions {
  fetchImpl?: typeof fetch
  fresh?: boolean
  readFolder?: (path: string) => Promise<HostListing>
  signal?: AbortSignal
}

export type CardCoverResolution =
  | { source: 'embedded'; blob: Blob }
  | { source: 'sidecar'; path: string; shared: boolean }
  | { source: 'absent' }
  | { source: 'unknown' }

async function ensureCoverIndexReady(): Promise<void> {
  await hydrateFromSnapshot()
  if (!library.isReady) await ensureScan()
  await whenCardIndexIdle()
}

export async function resolveCardCover(
  path: string,
  options: ResolveCardCoverOptions = {},
): Promise<CardCoverResolution> {
  await ensureCoverIndexReady()
  if (!library.isReady) return { source: 'unknown' }
  const track = library.trackByPath(path)
  if (!track) return { source: 'unknown' }
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  let embeddedUnknown = false
  const canProbeEmbedded = track.hasCover || track.format === 'mp3' || track.format === 'flac' || track.format === 'mp4'
  if (canProbeEmbedded) {
    const embedded = await probeEmbeddedCover(track, fetchImpl, options.signal)
    if (embedded.state === 'present') {
      track.hasCover = true
      return { source: 'embedded', blob: embedded.blob }
    }
    if (embedded.state === 'unknown') embeddedUnknown = true
  }
  let entries: readonly CoverDirEntry[]
  if (options.fresh) {
    const readFolder = options.readFolder ?? ((folder: string) => readHostFolder(folder))
    try {
      const listing = await readFolder(coverFolder(path))
      if (listing.legacy) return { source: 'unknown' }
      entries = listing.entries
    } catch {
      return { source: 'unknown' }
    }
  } else {
    entries = cardFolderEntries().get(coverFolder(path).toLowerCase()) ?? []
  }
  const sidecar = pickCoverSidecar(path, entries)
  if (sidecar) return { source: 'sidecar', path: sidecar.path, shared: sidecar.shared }
  return embeddedUnknown ? { source: 'unknown' } : { source: 'absent' }
}

export interface CardCoverBlob {
  blob: Blob
  /** The picture is this track's solo stem sidecar, not the folder/album's. */
  trackOnly: boolean
}

/**
 * Reads a card cover for an explicit restore, ignoring the browser's removed
 * flag so the caller can clear it only after an image was actually obtained.
 * The result reports a solo track sidecar so callers never treat it as an
 * album picture.
 */
export async function restoreCardCover(
  path: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<CardCoverBlob | null> {
  await ensureCoverIndexReady()
  const track = library.trackByPath(path)
  if (!track) return null
  const resolved = await resolveCardCover(path, { fetchImpl, fresh: true })
  if (resolved.source === 'embedded') return { blob: resolved.blob, trackOnly: false }
  if (resolved.source !== 'sidecar') return null
  const response = await fileFetch(resolved.path, null, fetchImpl)
  if (!response.ok) return null
  const blob = await response.blob()
  if (!blob.size) return null
  coverObjectUrl(path, blob)
  return { blob, trackOnly: !resolved.shared }
}

async function coverResponse(path: string, fetchImpl: typeof fetch): Promise<Response> {
  await ensureCoverIndexReady()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  if (isCoverRemoved(path)) return noContent()
  const resolved = await resolveCardCover(path, { fetchImpl })
  if (resolved.source === 'embedded') {
    coverObjectUrl(path, resolved.blob)
    return new Response(resolved.blob, {
      headers: {
        'Content-Type': resolved.blob.type === '' ? 'image/jpeg' : resolved.blob.type,
        'Cache-Control': 'private, max-age=604800',
      },
    })
  }
  if (resolved.source === 'sidecar') {
    const response = await fileFetch(resolved.path, null, fetchImpl)
    if (response.ok) {
      const blob = await response.clone().blob()
      coverObjectUrl(path, blob)
      if (resolved.shared) return response
      const headers = new Headers(response.headers)
      headers.set('X-Cover-Scope', 'track')
      return new Response(blob, { status: response.status, statusText: response.statusText, headers })
    }
  }
  return noContent()
}

async function lyricsResponse(path: string, fetchImpl: typeof fetch): Promise<Response> {
  await hydrateFromSnapshot()
  if (!library.isReady) await ensureScan()
  const track = library.trackByPath(path)
  if (!track) return textResponse(404, 'No such music file\n')
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  const sidecar = lyricsSidecarPath(path)
  if (cardPaths.has(sidecar)) {
    let response: Response
    try {
      response = await fileFetch(sidecar, null, fetchImpl)
    } catch {
      return textResponse(500, 'Could not read the lyrics sidecar\n')
    }
    if (response.ok) {
      const raw = new Uint8Array(await response.arrayBuffer())
      const text = decodeLyricsBytes(raw)
      const etag = response.headers.get('etag')
      const metadata: Record<string, string> = {
        ...headers,
        'X-Lyrics-Source': 'sidecar',
        'X-Lyrics-Size': String(raw.length),
      }
      if (etag) metadata['X-Lyrics-Etag'] = etag
      return new Response(text, { status: 200, headers: metadata })
    }
    // The index still listed the sidecar: a failed read is an error, not absence.
    return textResponse(500, 'Could not read the lyrics sidecar\n')
  }
  const file = await cacheGet<ScannedFile>(fileKey(path, track.mtime, track.size))
  if (file && file.lyrics !== null && file.lyrics.trim() !== '') {
    return new Response(file.lyrics, {
      status: 200,
      headers: {
        ...headers,
        'X-Lyrics-Source': 'embedded',
        'X-Lyrics-Size': String(new TextEncoder().encode(file.lyrics).length),
      },
    })
  }
  return noContent()
}

async function handleApi(url: URL, request: Request, fetchImpl: typeof fetch): Promise<Response> {
  const { pathname } = url
  if (pathname === '/api/health') {
    return jsonResponse(200, CARD_HEALTH)
  }
  if (pathname.startsWith('/api/data/')) {
    const query = decodeURIComponent(pathname.slice('/api/data/'.length))
    return dataResponse(query, url.searchParams)
  }
  if (pathname === '/api/media/current-lyrics') return noContent()
  const media = /^\/api\/media\/(audio|info|cover|lyrics)(\/.+)$/.exec(pathname)
  if (!media) return textResponse(404, 'Unknown route\n')
  const path = cardPathFromUrl(media[2] ?? '')
  if (path === null) return textResponse(403, 'Refused path\n')
  switch (media[1]) {
    case 'audio':
      return audioResponse(path, request, fetchImpl)
    case 'info':
      return infoResponse(path)
    case 'cover':
      return coverResponse(path, fetchImpl)
    default:
      return lyricsResponse(path, fetchImpl)
  }
}

/** Audio streams straight from /files: the Host answers byte ranges. */
export function cardAudioUrl(path: string): string {
  return `/files${encodeCardPath(path)}`
}

/** Cover URL for a read cover (or its sidecar file), else the browser's own icon. */
export function cardCoverUrl(path: string): string {
  if (isCoverRemoved(path)) return ''
  const cached = coverUrls.get(path)
  if (cached) return cached
  const sidecar = pickCoverSidecar(path, cardFolderEntries().get(coverFolder(path).toLowerCase()) ?? [])
  if (sidecar) return `/files${encodeCardPath(sidecar.path)}`
  return ''
}

/** The fetch implementation installed into gatewayFetch in card mode. */
export function cardFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const fetchImpl: typeof fetch = (input, init) => fetch(input, init)
  const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : input
  const url = new URL(raw, 'http://card.local')
  if (!url.pathname.startsWith('/api/')) return fetchImpl(input, init)
  // The player-owned Books API and OPDS live in the Host firmware, not in the
  // page-local music scan: reads and edits go straight to the server.
  if (url.pathname === '/api/books' || url.pathname.startsWith('/api/books/')) return fetchImpl(input, init)
  // The playback keep-alive is the Host's own POST route; only this exact
  // pathname passes through, with the original request untouched.
  if (url.pathname === '/api/playback/ping') return fetchImpl(input, init)
  const request = input instanceof Request ? input : new Request(url.href, init)
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Promise.resolve(textResponse(404, 'Unknown route\n'))
  }
  return handleApi(url, request, fetchImpl)
}
