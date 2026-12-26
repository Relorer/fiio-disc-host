/**
 * Client-side podcast search, RSS parsing, duplicate detection, and download
 * queue API. Heavy work (search, XML parsing, deduplication) stays in the
 * browser to save FiiO battery; the player only downloads the final media
 * bytes via POST /api/podcasts/download.
 */

export interface PodcastSearchResult {
  feedUrl: string
  title: string
  author: string
  imageUrl: string
}

export interface PodcastEpisodeItem {
  title: string
  audioUrl: string
  pubDate: string
  durationText: string
  imageUrl: string
}

export interface PodcastFeed {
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
    return [{ feedUrl: q, title: 'Open RSS feed', author: q, imageUrl: '' }]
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
    if (el?.textContent?.trim()) return el.textContent.trim()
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
  const rssImg = channel.getElementsByTagName('image')[0]?.getElementsByTagName('url')[0]?.textContent?.trim() ?? ''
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
    episodes.push({ title: epTitle, audioUrl, pubDate, durationText, imageUrl: epImg })
  }

  return { feedUrl, title, author, imageUrl, episodes }
}

export async function fetchPodcastFeed(feedUrl: string): Promise<PodcastFeed> {
  // Try direct browser fetch first (zero load on FiiO); fall back to player proxy if CORS blocks it.
  let xml = ''
  try {
    const res = await fetch(feedUrl)
    if (res.ok) xml = await res.text()
  } catch {
    // Fall back to player RSS proxy.
  }
  if (!xml) {
    const proxyRes = await fetch(`/api/podcasts/proxy?url=${encodeURIComponent(feedUrl)}`, { cache: 'no-store' })
    if (!proxyRes.ok) throw new Error('Unable to load RSS feed')
    xml = await proxyRes.text()
  }
  return parseRssXml(xml, feedUrl)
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

export function buildEpisodeDest(baseFolder: string, showTitle: string, episodeTitle: string, audioUrl: string): string {
  const base = (baseFolder || '/Podcasts').replace(/\/+$/, '')
  const showDir = safeFilePart(showTitle)
  const fileName = `${safeFilePart(episodeTitle)}${extensionFromUrl(audioUrl)}`
  return `${base}/${showDir}/${fileName}`
}

function normKey(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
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

export async function fetchPodcastDownloads(): Promise<PodcastDownloadJob[]> {
  try {
    const res = await fetch('/api/podcasts/downloads', { cache: 'no-store' })
    if (!res.ok) return []
    const data = (await res.json()) as { jobs?: PodcastDownloadJob[] }
    return Array.isArray(data.jobs) ? data.jobs : []
  } catch {
    return []
  }
}
