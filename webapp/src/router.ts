/**
 * Hash routing: the gateway serves only / and release files, so navigation
 * state lives in the hash (#/albums). As in the reference, a real navigation
 * clears the search and scrolls to the top (see App.vue).
 */
import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router'
import type { MessageKey } from './i18n'
import type { IconName } from './ui/icons'
import { isBoardId, newBoardId } from './lib/boardAddress'

export const SECTIONS = [
  { name: 'home', path: '/', icon: 'home', title: 'home' },
  { name: 'wave', path: '/wave', icon: 'visualizer', title: 'my_wave' },
  { name: 'albums', path: '/albums', icon: 'album', title: 'albums' },
  { name: 'artists', path: '/artists', icon: 'artist', title: 'artists' },
  { name: 'genres', path: '/genres', icon: 'genre', title: 'genres', phone: false },
  { name: 'tracks', path: '/tracks', icon: 'music', title: 'tracks' },
  { name: 'movies', path: '/movies', icon: 'film', title: 'movies', phone: false },
  { name: 'series', path: '/series', icon: 'tv', title: 'series', phone: false },
  { name: 'photos', path: '/photos', icon: 'image', title: 'photos', phone: false },
  { name: 'podcasts', path: '/podcasts', icon: 'karaoke', title: 'podcasts' },
  { name: 'books', path: '/books', icon: 'book', title: 'books' },
  { name: 'transfers', path: '/transfers', icon: 'download', title: 'transfers' },
  { name: 'torrents', path: '/torrents', icon: 'download', title: 'torrents' },
  { name: 'youtube', path: '/youtube', icon: 'youtube', title: 'youtube', phone: false },
  { name: 'soundcloud', path: '/soundcloud', icon: 'soundcloud', title: 'soundcloud', phone: false },
  { name: 'favorites', path: '/favorites', icon: 'heart', title: 'favorites' },
  { name: 'playlists', path: '/playlists', icon: 'playlist', title: 'playlists' },
  { name: 'stats', path: '/stats', icon: 'clock', title: 'stats', phone: false },
  { name: 'board', path: '/board', icon: 'board', title: 'board' },
  // Settings (owner, 2026-10-01: a page under Your player); on phones the top bar's gear opens it.
  { name: 'settings', path: '/settings', icon: 'settings', title: 'settings', phone: false },
  { name: 'uploads', path: '/uploads', icon: 'upload', title: 'uploads', phone: false },
  // The player's own card (round 16); on phones it opens from the connection dialog.
  { name: 'card', path: '/card', icon: 'card', title: 'card_section', phone: false },
] as const satisfies readonly { name: string; path: string; icon: IconName; title: MessageKey; phone?: false }[]

export type SectionName = (typeof SECTIONS)[number]['name']

const musicNames: readonly SectionName[] = [
  'albums',
  'artists',
  'genres',
  'tracks',
  'playlists',
  'youtube',
  'soundcloud',
]
export const musicSections = SECTIONS.filter(({ name }) => musicNames.includes(name))
const mediaNames: readonly SectionName[] = ['movies', 'series', 'photos', 'podcasts', 'books']
export const mediaSections = SECTIONS.filter(({ name }) => mediaNames.includes(name))

export function navigationSection(name: unknown) {
  const section = sectionOf(name)
  if (section === 'uploads' || section === 'torrents') return 'transfers'
  if (section && mediaNames.includes(section)) return 'media'
  return section && musicNames.includes(section) ? 'music' : section
}

/** Routes available only on a paired stock player; Host mode now supports Favorites & Playlists directly. */
export function visibleSections(mediaServer?: boolean): (typeof SECTIONS)[number][] {
  return mediaServer ? [...SECTIONS] : [...SECTIONS]
}

/** Routes that redirect to Home in Host mode (none — Host implements Likes & Playlists directly). */
export const MEDIA_SERVER_ROUTES: readonly string[] = []

/** The section a route belongs to (detail pages highlight their list); the search page belongs to none. */
export function sectionOf(name: unknown): SectionName | null {
  if (name === 'podcastDownloads') return 'transfers'
  if (name === 'search') return null
  if (name === 'album') return 'albums'
  if (name === 'artist') return 'artists'
  if (name === 'hostPlaylist' || name === 'playlist' || name === 'list' || name === 'mix') return 'playlists'
  if (name === 'genre') return 'genres'
  if (name === 'book') return 'books'
  if (name === 'cardFiles' || name === 'cardTrash' || name === 'cardState') return 'card'
  if (name === 'disliked' || name === 'favorites') return 'tracks'
  if (name === 'clap') return 'wave'
  return SECTIONS.find((section) => section.name === name)?.name ?? 'home'
}

const transfersView = () => import('./views/TransfersView.vue')
const routes: RouteRecordRaw[] = [
  { path: '/', name: 'home', component: () => import('./views/HomeView.vue') },
  { path: '/wave', name: 'wave', component: () => import('./views/WaveView.vue') },
  { path: '/clap', name: 'clap', component: () => import('./views/ClapView.vue') },
  { path: '/new', redirect: '/albums' },
  { path: '/albums', name: 'albums', component: () => import('./views/AlbumsView.vue') },
  { path: '/artists', name: 'artists', component: () => import('./views/ArtistsView.vue') },
  { path: '/genres', name: 'genres', component: () => import('./views/GenresView.vue') },
  { path: '/genre/:name', name: 'genre', component: () => import('./views/GenreView.vue') },
  { path: '/tracks', name: 'tracks', component: () => import('./views/TracksView.vue') },
  { path: '/podcast-downloads', name: 'podcastDownloads', component: transfersView, props: { tab: 'podcasts' } },
  { path: '/transfers', name: 'transfers', redirect: '/torrents' },
  { path: '/torrents', name: 'torrents', component: transfersView, props: { tab: 'torrents' } },
  { path: '/podcasts', name: 'podcasts', component: () => import('./views/PodcastsView.vue') },
  { path: '/youtube', name: 'youtube', component: () => import('./views/YouTubeView.vue') },
  { path: '/soundcloud', name: 'soundcloud', component: () => import('./views/SoundCloudView.vue') },
  { path: '/movies', name: 'movies', component: () => import('./views/MoviesView.vue') },
  { path: '/series', name: 'series', component: () => import('./views/SeriesView.vue') },
  { path: '/photos', name: 'photos', component: () => import('./views/PhotosView.vue') },
  { path: '/books', name: 'books', component: () => import('./views/BooksView.vue') },
  { path: '/books/:id', name: 'book', component: () => import('./views/BooksView.vue') },
  { path: '/favorites', redirect: { path: '/tracks', query: { favorites: '1' } } },
  { path: '/disliked', name: 'disliked', component: () => import('./views/DislikedView.vue') },
  {
    path: '/playlists/:id',
    name: 'hostPlaylist',
    props: true,
    component: () => import('./views/HostPlaylistView.vue'),
  },
  { path: '/playlists', name: 'playlists', component: () => import('./views/PlaylistsView.vue') },
  { path: '/stats', name: 'stats', component: () => import('./views/StatsView.vue') },
  // The global search's page (owner, 2026-09-30): #/search?q=…&from=albums.
  { path: '/search', name: 'search', component: () => import('./views/SearchView.vue') },
  {
    path: '/board/:room([a-f0-9]{32})?',
    name: 'board',
    component: () => import('./views/BoardView.vue'),
    props: (route) => ({
      room: isBoardId(route.params.room) ? route.params.room : 'local',
      offer: isBoardId(route.query.invite) ? route.query.invite : undefined,
    }),
  },
  { path: '/settings', name: 'settings', component: () => import('./views/SettingsView.vue') },
  { path: '/uploads', name: 'uploads', component: transfersView, props: { tab: 'uploads' } },
  { path: '/card', name: 'card', component: () => import('./views/CardView.vue') },
  { path: '/card/files', name: 'cardFiles', component: () => import('./views/CardFilesView.vue') },
  { path: '/card/trash', name: 'cardTrash', component: () => import('./views/CardTrashView.vue') },
  { path: '/card/state', name: 'cardState', component: () => import('./views/CardStateView.vue') },
  // The optional artist narrows a title group to one release (reference scope).
  { path: '/album/:name/:artist?', name: 'album', component: () => import('./views/AlbumView.vue') },
  { path: '/artist/:name', name: 'artist', component: () => import('./views/ArtistView.vue') },
  { path: '/playlist/:id(\\d+)', name: 'playlist', component: () => import('./views/PlaylistView.vue') },
  // An automatic playlist (an M3U list of the page's, combined-009), by its name.
  { path: '/list/:name', name: 'list', component: () => import('./views/ListView.vue') },
  { path: '/mix/:id', name: 'mix', component: () => import('./views/MixView.vue') },
  { path: '/:pathMatch(.*)*', redirect: '/' },
]

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
  // Every view opens at its top (Settings' parts are tabs since 2026-10-02, `?part=` naming one).
  scrollBehavior: () => ({ top: 0 }),
})

let pendingBoardInvite: { room: string; offer: string } | undefined
router.beforeEach((to) => {
  const offer = to.query.invite
  if (to.name !== 'board' || !isBoardId(offer)) {
    pendingBoardInvite = undefined
    return
  }
  if (pendingBoardInvite?.offer === offer && pendingBoardInvite.room === to.params.room) return

  // Joining must use fresh storage even if the invitation URL names an existing room.
  const room = newBoardId()
  pendingBoardInvite = { room, offer }
  return { name: 'board', params: { room }, query: { invite: offer }, replace: true }
})

/**
 * vue-router follows address changes only once its first navigation is done,
 * and that navigation then writes its own address: a hash changed while the
 * first view's chunk still loads (an address typed or Back pressed right after
 * opening the page, 2026-09-29 on the emulator) was lost and the page stayed
 * on the first view. The last such change is applied once the router is ready.
 * popstate comes first, with the new address; hashchange may come only after
 * that navigation rewrote it, so it is read from the event.
 */
export function keepEarlyAddress(): void {
  let early: string | null = null
  const fromHash = (hash: string) => hash.slice(1) || '/'
  const onPop = () => {
    early = fromHash(location.hash)
  }
  const onHash = (event: HashChangeEvent) => {
    early = fromHash(new URL(event.newURL).hash)
  }
  window.addEventListener('popstate', onPop)
  window.addEventListener('hashchange', onHash)
  void router
    .isReady()
    .catch(() => undefined)
    .then(() => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('hashchange', onHash)
      if (early !== null && early !== router.currentRoute.value.fullPath) void router.replace(early)
    })
}
