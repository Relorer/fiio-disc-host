/**
 * Client-side podcast search, RSS parsing, duplicate detection, and download
 * queue API. Heavy work (search, XML parsing, deduplication) stays in the
 * browser to save FiiO battery; the player only downloads the final media
 * bytes via POST /api/podcasts/download.
 */

export interface PodcastSearchResult {
  description?: string
  feedUrl: string
  title: string
  author: string
  imageUrl: string
}

export interface PodcastEpisodeItem {
  guid?: string
  title: string
  audioUrl: string
  pubDate: string
  durationText: string
  imageUrl: string
}

export interface PodcastFeed {
  description?: string
  feedUrl: string
  title: string
  author: string
  imageUrl: string
  episodes: PodcastEpisodeItem[]
}

export interface PodcastDownloadJob {
  id: number
  state: 'queued' | 'downloading' | 'done' | 'error'
  title: string
  file: string
  downloaded: number
  total: number
  error: string
}

export interface PodcastsAppStatus {
  installed: boolean
  hasLibrary: boolean
  mediaFolder: string
}

function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim())
}

export async function searchPodcasts(query: string): Promise<PodcastSearchResult[]> {
  const q = query.trim()
  if (!q) return []
  if (isWebUrl(q)) {
    return [{ feedUrl: q, title: '', author: '', imageUrl: '' }]
  }
  const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=16&term=${encodeURIComponent(q)}`
  const res = await fetch(url)
  if (!res.ok) return []
  const data = (await res.json()) as {
    results?: Array<{
      feedUrl?: string
      collectionName?: string
      artistName?: string
      artworkUrl600?: string
      artworkUrl100?: string
    }>
  }
  const out: PodcastSearchResult[] = []
  for (const item of data.results ?? []) {
    if (!item.feedUrl || !isWebUrl(item.feedUrl)) continue
    out.push({
      feedUrl: item.feedUrl,
      title: item.collectionName || item.feedUrl,
      author: item.artistName || '',
      imageUrl: item.artworkUrl600 || item.artworkUrl100 || '',
    })
  }
  return out
}

function textOf(parent: Element, selectors: string[]): string {
  for (const sel of selectors) {
    const el = parent.getElementsByTagName(sel)[0]
    if (el?.textContent.trim()) return el.textContent.trim()
  }
  return ''
}

function parseRssXml(xml: string, feedUrl: string): PodcastFeed {
  const doc = new DOMParser().parseFromString(xml, 'text/xml')
  const channel = doc.getElementsByTagName('channel')[0]
  if (!channel) throw new Error('Invalid RSS feed')

  const title = textOf(channel, ['title']) || feedUrl
  const author = textOf(channel, ['itunes:author', 'author'])
  const itunesImg = channel.getElementsByTagName('itunes:image')[0]?.getAttribute('href') ?? ''
  const rssImg = channel.getElementsByTagName('image')[0]?.getElementsByTagName('url')[0]?.textContent.trim() ?? ''
  const imageUrl = itunesImg || rssImg

  const episodes: PodcastEpisodeItem[] = []
  const items = channel.getElementsByTagName('item')
  for (let i = 0; i < items.length && episodes.length < 100; ++i) {
    const item = items[i]
    if (!item) continue
    const enc = item.getElementsByTagName('enclosure')[0]
    const audioUrl = enc?.getAttribute('url')?.trim() ?? ''
    if (!audioUrl || !isWebUrl(audioUrl)) continue
    const epTitle = textOf(item, ['title']) || `Episode ${i + 1}`
    const pubDate = textOf(item, ['pubDate'])
    const durationText = textOf(item, ['itunes:duration'])
    const epImg = item.getElementsByTagName('itunes:image')[0]?.getAttribute('href') ?? imageUrl
    episodes.push({ guid: textOf(item, ['guid']), title: epTitle, audioUrl, pubDate, durationText, imageUrl: epImg })
  }

  const description = Array.from(channel.children)
    .find((el) => el.tagName === 'description')
    ?.textContent.replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return { feedUrl, title, author, imageUrl, episodes, description }
}

const feedCache = new Map<string, { feed: PodcastFeed; at: number }>()
const FEED_CACHE_MS = 5 * 60 * 1000

export function getCachedPodcastFeed(feedUrl: string, allowStale = false): PodcastFeed | null {
  const hit = feedCache.get(feedUrl)
  return hit && (allowStale || Date.now() - hit.at < FEED_CACHE_MS) ? hit.feed : null
}

export class PodcastFeedError extends Error {
  constructor(readonly status: number) {
    super('RSS proxy failed (HTTP ' + String(status) + ')')
  }
}

export async function fetchPodcastFeed(feedUrl: string, force = false): Promise<PodcastFeed> {
  if (!force) {
    const cached = getCachedPodcastFeed(feedUrl)
    if (cached) return cached
  }
  // Many publishers serve valid RSS without CORS headers. Prefer same-origin,
  // then try the browser if the player is offline or running older firmware.
  const proxy = '/api/podcasts/proxy?url=' + encodeURIComponent(feedUrl)
  let status = 0
  for (const url of [proxy, feedUrl]) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), url === proxy ? 32000 : 10000)
    try {
      const response = await fetch(url, { signal: controller.signal, cache: 'no-store' })
      if (url === proxy) status = response.status
      if (!response.ok) continue
      const feed = parseRssXml(await response.text(), feedUrl)
      feedCache.set(feedUrl, { feed, at: Date.now() })
      return feed
    } catch {
      if (url === proxy && controller.signal.aborted) status = 504
    } finally {
      clearTimeout(timer)
    }
  }
  throw new PodcastFeedError(status)
}

export function safeFilePart(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return cleaned || 'podcast'
}

function extensionFromUrl(url: string): string {
  try {
    const path = new URL(url).pathname.toLowerCase()
    for (const ext of ['.mp3', '.m4a', '.ogg', '.opus', '.flac', '.aac', '.wav']) {
      if (path.endsWith(ext)) return ext
    }
  } catch {
    // Ignore malformed URL.
  }
  return '.mp3'
}

export function buildEpisodeDest(
  baseFolder: string,
  showTitle: string,
  episodeTitle: string,
  audioUrl: string,
): string {
  const base = (baseFolder || '/Podcasts').replace(/\/+$/, '')
  const showDir = safeFilePart(showTitle)
  const fileName = `${safeFilePart(episodeTitle)}${extensionFromUrl(audioUrl)}`
  return `${base}/${showDir}/${fileName}`
}

export function normKey(s: string): string {
  return s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * Checks ALL tracks across ALL folders on the TF card so we never download a
 * duplicate even if the episode already lives in another folder.
 */
export function isEpisodeDownloaded(
  allTracks: readonly { title: string; album?: string | null; path?: string | null }[],
  showTitle: string,
  episodeTitle: string,
): boolean {
  const wantTitle = normKey(episodeTitle)
  const wantShow = normKey(showTitle)
  if (!wantTitle) return false
  for (const tr of allTracks) {
    const trTitle = normKey(tr.title)
    const trAlbum = normKey(tr.album ?? '')
    const fileStem = tr.path ? normKey(tr.path.slice(tr.path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')) : ''
    if (trTitle === wantTitle && (!wantShow || !trAlbum || trAlbum === wantShow)) return true
    if (fileStem && fileStem === wantTitle) return true
  }
  return false
}

export async function detectPodcastsApp(): Promise<PodcastsAppStatus> {
  try {
    const res = await fetch('/api/podcasts/detect', { cache: 'no-store' })
    if (!res.ok) return { installed: false, hasLibrary: false, mediaFolder: '/Podcasts' }
    return (await res.json()) as PodcastsAppStatus
  } catch {
    return { installed: false, hasLibrary: false, mediaFolder: '/Podcasts' }
  }
}

export async function queuePodcastDownload(payload: {
  url: string
  dest: string
  title: string
  coverUrl?: string
}): Promise<{ ok: boolean; alreadyExists?: boolean; error?: string }> {
  try {
    const res = await fetch('/api/podcasts/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return (await res.json()) as { ok: boolean; alreadyExists?: boolean; error?: string }
  } catch {
    return { ok: false, error: 'Network error' }
  }
}

export async function fetchPodcastDownloads(): Promise<PodcastDownloadJob[] | null> {
  try {
    const res = await fetch('/api/podcasts/downloads', { cache: 'no-store' })
    if (!res.ok) return null
    const data = (await res.json()) as { jobs?: PodcastDownloadJob[] }
    return Array.isArray(data.jobs) ? data.jobs : []
  } catch {
    return null
  }
}

function readCString(bytes: Uint8Array, offset: number, maxLen: number): string {
  let end = offset
  const limit = Math.min(bytes.length, offset + maxLen)
  while (end < limit && bytes[end] !== 0) ++end
  return new TextDecoder('utf-8').decode(bytes.subarray(offset, end)).trim()
}

/**
 * Read subscribed feeds directly from fiio-disc-podcasts' binary library-v1
 * (32-bit little-endian MIPS layout):
 *   Header (16 bytes): uint32 version, int32 feeds, int32 episodes, uint8 reserved + 3 pad
 *   podcast_t (1704 bytes):
 *     0: id(4), 4: title(96), 100: author(64), 164: description(220),
 *     384: keywords(96), 480: feed_url(1024), 1504: image_url(192),
 *     1696: color(4), 1700: subscribed(1) + 3 pad
 *   Feed (v6): podcast_t + 3 * time_t(4) = 1716 bytes
 *   LegacyFeed (v1..5): podcast_t + 2 * time_t(4) = 1712 bytes
 */
export async function importPodcastsAppSubscriptions(): Promise<PodcastSearchResult[]> {
  try {
    const res = await fetch('/files/apps/fiio-disc-podcasts/data/library-v1', { cache: 'no-store' })
    if (!res.ok) return []
    const buf = await res.arrayBuffer()
    if (buf.byteLength < 16) return []
    const dv = new DataView(buf)
    const bytes = new Uint8Array(buf)
    const version = dv.getUint32(0, true)
    const feedCount = dv.getInt32(4, true)
    if (version < 1 || version > 10 || feedCount <= 0 || feedCount > 128) return []

    const stride = version >= 6 ? 1716 : 1712
    const out: PodcastSearchResult[] = []
    for (let i = 0; i < feedCount; ++i) {
      const base = 16 + i * stride
      if (base + 1704 > bytes.length) break
      const subscribed = bytes[base + 1700] !== 0
      if (!subscribed) continue
      const feedUrl = readCString(bytes, base + 480, 1024)
      if (!isWebUrl(feedUrl)) continue
      const title = readCString(bytes, base + 4, 96) || feedUrl
      const author = readCString(bytes, base + 100, 64)
      const imageUrl = readCString(bytes, base + 1504, 192)
      const description = readCString(bytes, base + 164, 220)
      out.push({ feedUrl, title, author, imageUrl, description })
    }
    return out
  } catch {
    return []
  }
}
