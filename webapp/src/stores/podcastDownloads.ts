import { computed, ref, reactive, shallowReactive, toRaw } from 'vue'
import {
  buildEpisodeDest,
  fetchPodcastDownloads,
  fetchPodcastFeed,
  isEpisodeDownloaded,
  queuePodcastDownload,
  type PodcastDownloadJob,
  type PodcastEpisodeItem,
  type PodcastFeed,
} from '../cardmode/podcasts'
import { cacheGet, cacheSet } from '../lib/idb'
import { ensureScan } from '../cardmode/client'
import {
  hostState,
  isPodcastSubscribed,
  updatePodcastState,
  loadHostState,
  setTrackMetaOverride,
  type PodcastSubscription,
} from './hostState'
import { allTracks, library } from './library'
import { toast } from './ui'

export const jobsUnavailable = ref(false)
export const podcastJobs = ref<PodcastDownloadJob[]>([])
export const pendingFiles = reactive(new Set<string>())
export const activePodcastCount = computed(
  () => podcastJobs.value.filter((j) => ['queued', 'downloading'].includes(j.state)).length,
)
const done = new Set<string>()
let refreshing = false
let poll: ReturnType<typeof setTimeout> | undefined
export async function refreshJobs() {
  if (refreshing) return
  refreshing = true
  try {
    const jobs = await fetchPodcastDownloads()
    jobsUnavailable.value = jobs === null
    if (!jobs) return
    podcastJobs.value = jobs
    let changed = false
    for (const job of jobs) {
      const id = String(job.id) + job.file
      if (job.state === 'done' && !done.has(id)) {
        done.add(id)
        if (!allTracks.value.some((tr) => tr.path === job.file)) changed = true
      }
    }
    if (changed) void ensureScan(true)
  } finally {
    refreshing = false
    clearTimeout(poll)
    if (activePodcastCount.value) poll = setTimeout(() => void refreshJobs(), jobsUnavailable.value ? 15000 : 3000)
  }
}
export function destination(show: string, ep: PodcastEpisodeItem) {
  return buildEpisodeDest(hostState.settings.podcastImportFolder, show, ep.title, ep.audioUrl)
}
export function downloading(file: string) {
  return (
    pendingFiles.has(file) ||
    podcastJobs.value.some((j) => j.file === file && (j.state === 'queued' || j.state === 'downloading'))
  )
}
export async function downloadEpisode(feed: PodcastFeed, ep: PodcastEpisodeItem) {
  const dest = destination(feed.title, ep)
  if (downloading(dest)) return
  if (isEpisodeDownloaded(allTracks.value, feed.title, ep.title)) {
    toast('pc_on_card')
    return
  }
  pendingFiles.add(dest)
  try {
    const res = await queuePodcastDownload({
      url: ep.audioUrl,
      dest,
      title: ep.title,
      coverUrl: ep.imageUrl || feed.imageUrl,
    })
    if (res.alreadyExists) {
      toast('pc_on_card')
      return
    }
    if (!res.ok) {
      toast('pc_failed', true)
      return
    }
    toast('pc_queued')
    const coverUrl = ep.imageUrl || feed.imageUrl
    await setTrackMetaOverride(dest, {
      title: ep.title,
      artist: feed.title,
      album: feed.title,
      ...(coverUrl ? { coverUrl } : {}),
    })
    await refreshJobs()
  } finally {
    pendingFiles.delete(dest)
  }
}

// Only feeds explicitly enabled in this browser download audio. Never backfill the archive.
const autoKey = 'disc.podcast.auto.v1'
export const autoFeeds = reactive(new Map<string, string[]>())
try {
  const entries = JSON.parse(localStorage.getItem(autoKey) ?? '[]') as [string, string[]][]
  for (const [url, ids] of entries) if (Array.isArray(ids)) autoFeeds.set(url, ids)
} catch {
  /* Session only. */
}
function persist() {
  try {
    localStorage.setItem(autoKey, JSON.stringify([...autoFeeds]))
  } catch {
    /* Session only. */
  }
}
export function disableAuto(url: string) {
  autoFeeds.delete(url)
  persist()
}
export function enableAuto(feed: PodcastFeed) {
  autoFeeds.set(
    feed.feedUrl,
    feed.episodes.map((ep) => ep.audioUrl),
  )
  persist()
}
async function checkNewEpisodes(feed: PodcastFeed) {
  const old = autoFeeds.get(feed.feedUrl)
  if (!old || !isPodcastSubscribed(feed.feedUrl) || library.status !== 'ready' || !feed.episodes.length) return
  const boundary = feed.episodes.findIndex((ep) => old.includes(ep.audioUrl))
  // A completely changed feed cannot reliably identify new episodes.
  const fresh = boundary < 0 ? (old.length ? [] : feed.episodes.slice(0, 1)) : feed.episodes.slice(0, boundary)
  if (boundary === 0) return
  for (const ep of fresh.reverse()) {
    if (autoFeeds.get(feed.feedUrl) !== old || !isPodcastSubscribed(feed.feedUrl)) return
    if (!isEpisodeDownloaded(allTracks.value, feed.title, ep.title)) await downloadEpisode(feed, ep)
  }
  if (autoFeeds.get(feed.feedUrl) === old && isPodcastSubscribed(feed.feedUrl)) enableAuto(feed)
}

const checkInterval = 6 * 60 * 60 * 1000
const inflight = new Map<string, Promise<PodcastFeed | null>>()
export const subscriptionFeeds = shallowReactive(new Map<string, PodcastFeed>())
const cacheKey = (url: string) => 'podcast.feed.v1:' + url
export function subscriptionFor(url: string) {
  return hostState.podcastSubscriptions.find((s) => s.feedUrl === url)
}
function episodeId(ep: PodcastEpisodeItem) {
  return ep.guid || ep.audioUrl
}
function feedSnapshot(feed: PodcastFeed, checkedAt: number, sub?: PodcastSubscription) {
  const latestPublishedAt = feed.episodes.reduce((latest, ep) => {
    const date = Date.parse(ep.pubDate)
    return date <= checkedAt && date > latest ? date : latest
  }, sub?.latestPublishedAt || 0)
  const first = feed.episodes[0]
  const latestEpisodeId = first ? episodeId(first) : (sub?.latestEpisodeId ?? '')
  // The initial snapshot is a baseline. Never flag the existing archive.
  const baseline = sub?.latestEpisodeId !== undefined
  const since = Math.max(sub?.lastOpenedAt || sub?.lastCheckedAt || 0, sub?.latestPublishedAt || 0)
  const undated =
    first &&
    !Number.isFinite(Date.parse(first.pubDate)) &&
    latestEpisodeId !== sub?.latestEpisodeId &&
    (!sub?.latestEpisodeId || feed.episodes.some((ep) => episodeId(ep) === sub.latestEpisodeId))
  return {
    lastCheckedAt: checkedAt,
    latestPublishedAt,
    latestEpisodeId,
    hasNewEpisodes: !!(sub?.hasNewEpisodes || (baseline && (latestPublishedAt > since || undated))),
    description: feed.description || sub?.description,
  }
}
export function rememberSubscription(feed: PodcastFeed) {
  const raw = toRaw(feed)
  subscriptionFeeds.set(feed.feedUrl, raw)
  void cacheSet(cacheKey(feed.feedUrl), raw)
  return { ...feedSnapshot(feed, Date.now()), lastOpenedAt: Date.now() }
}
export async function markShowOpened(url: string) {
  const sub = subscriptionFor(url)
  if (!sub) return
  await updatePodcastState(url, { lastOpenedAt: Date.now(), hasNewEpisodes: false })
}
export function nextPodcastCheck(url: string) {
  const at = subscriptionFor(url)?.lastCheckedAt
  return at && at <= Date.now() ? at + checkInterval : 0
}
async function requestSubscription(url: string, force: boolean) {
  await loadHostState()
  const sub = subscriptionFor(url)
  if (!sub) return fetchPodcastFeed(url, force)
  if (nextPodcastCheck(url) > Date.now()) {
    const cached = subscriptionFeeds.get(url) ?? (await cacheGet<PodcastFeed>(cacheKey(url)))
    if (cached?.feedUrl === url) {
      if (cached.episodes[0] && episodeId(cached.episodes[0]) === sub.latestEpisodeId) await checkNewEpisodes(cached)
      subscriptionFeeds.set(url, cached)
      return cached
    }
    return null
  }
  let feed: PodcastFeed
  try {
    feed = await fetchPodcastFeed(url, true)
  } catch (error) {
    await updatePodcastState(url, { lastCheckedAt: Date.now() })
    throw error
  }
  const current = subscriptionFor(url)
  if (current) {
    await checkNewEpisodes(feed)
    await Promise.all([cacheSet(cacheKey(url), feed), updatePodcastState(url, feedSnapshot(feed, Date.now(), current))])
    subscriptionFeeds.set(url, feed)
  }
  return feed
}
export function loadPodcast(url: string, force = false) {
  const pending = inflight.get(url)
  if (pending) return pending
  const task = requestSubscription(url, force).finally(() => inflight.delete(url))
  inflight.set(url, task)
  return task
}
let checking = false
export async function checkSubscriptions() {
  if (checking || library.status !== 'ready' || !hostState.loaded) return
  checking = true
  try {
    for (const sub of hostState.podcastSubscriptions) {
      if (document.hidden) break
      if (!isPodcastSubscribed(sub.feedUrl)) continue
      if (nextPodcastCheck(sub.feedUrl) > Date.now()) {
        if (!autoFeeds.has(sub.feedUrl)) continue
      }
      try {
        await loadPodcast(sub.feedUrl)
      } catch {
        /* A failed attempt is also throttled. */
      }
    }
  } finally {
    checking = false
  }
}
