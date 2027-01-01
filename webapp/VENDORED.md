# Vendored: snowsky-disc-player

Source: https://github.com/eudj1n/snowsky-disc-player @ commit
`b04da5743e63e77be62c3b24e1bc970b0dbb1616` (MIT licensed, see LICENSE).

The Disc Player web UI is vendored here as the web face of the Host app: the
firmware HTTP server serves `webapp/dist` at its root, and the classic file
browser lives under `/files`.

The upstream application code is kept as-is. The card-mode backend (library
scan, tags, cover/lyrics extraction, gateway API emulation) is a page-local
transport (`src/cardmode/`), installed before the app mounts by
`src/main.ts` via `src/cardmode/register.ts`; it answers `/api/*` from the TF
card so the player itself only acts as a media server and the browser plays the
audio. A Service Worker cannot be used: plain HTTP on a LAN is not a secure
context, so browsers refuse to register one.

## Local patches

- `src/main.ts` — awaits `registerCardMode()` before mounting the app, so the
  boot's `/api/health` probe sees the card transport, and keeps the Host's
  unsupported views (card files, trash and state, favorites, playlists) out of
  the address space.
- `src/router.ts` — `visibleSections()` and `MEDIA_SERVER_ROUTES`: a media
  server lists no favorites or playlists and redirects those routes to Home.
- `src/cardmode/` — added, not upstream: `library.ts` (pure DataResult
  envelopes over the scanned table), `scan.ts` (manifest scan, Range-fetch
  tag parsing, IndexedDB cache), `client.ts` (the fetch transport and media
  URLs), `register.ts` (Host marker gate), next to the pre-existing `tags.ts`
  parser.
- `src/gateway/address.ts`, `src/gateway/media.ts` — install and consult the
  card transport for `/api/*` fetches and for audio/cover URLs (`/files/...`).
- `src/gateway/http.ts`, `src/stores/connection.ts`, `src/App.vue` — optional
  `mediaServer` health flag, browser-side output default, no control-session
  resume, and no contract files (`compatibility.json`, `commands.json`,
  `origins.json`) fetched from a media server, which has none.
- `src/views/PlayerSettings.vue`, `src/layout/AppSidebar.vue`,
  `src/layout/ImportDialog.vue`, `src/layout/paletteCommands.ts`,
  `src/views/CardView.vue`, `src/views/CollectionGate.vue`,
  `src/components/card/CardTabs.vue`, `src/views/CardFilesView.vue`,
  `src/views/CardTrashView.vue`, `src/views/CardStateView.vue`,
  `src/i18n/en.ts`, `src/i18n/ru.ts` — Host media-server wording and hiding of
  pairing, connect/owner, card management and player-import controls.
- `src/layout/AppPlayerBar.vue`, `src/layout/ListeningPanel.vue`,
  `src/components/player/PlayerTools.vue`,
  `src/components/player/NowPlayingDetails.vue` — narrow-window player bar
  fixes (see `../docs/cardmode-spec.md`), and the player-only controls (the
  switch of which side plays, the player's sound settings) left out of a media
  server, which controls no player.
- `src/views/SettingsView.vue`, `src/views/settingsParts.ts` — the last is
  added, not upstream: Settings' parts as data, so a media server offers
  Appearance without the outside sources it cannot keep.
- Media → Books (issue #1): `src/domain/book.ts`, `src/gateway/books.ts`,
  `src/stores/books.ts`, `src/components/books/` and `src/views/BooksView.vue`
  are added, not upstream. The view lists the Host's shared book catalog with
  covers, formats, sizes and search, edits metadata and variants through the
  Host `/api/books` API, and shows a copyable OPDS address built from the
  current origin and port. `src/cardmode/client.ts` passes `/api/books`
  through to the Host firmware instead of answering it from the music scan;
  `src/router.ts`, `src/ui/icons.ts`, `src/i18n/en.ts`, `src/i18n/ru.ts`,
  `src/stores/hostState.ts` and `src/views/HostMediaSettings.vue` add the
  Media tab, book/copy icons, paired strings, the persisted `bookFolders`
  setting and its folder list in Settings → Media & folders.
- `src/layout/TrackMenuDialog.vue`, `src/layout/TrackPanel.vue`,
  `src/views/AlbumView.vue`, `src/layout/InfoPanel.vue` — favorites, playlists,
  cover choice and lyrics lookup left out of a media server, which stores
  nothing on the card.
- Unit tests: `tests/unit/cardmode-library.test.ts`,
  `tests/unit/cardmode-scan.test.ts`, `tests/unit/cardmode-client.test.ts`,
  `tests/unit/cardmode-register.test.ts` (plus the existing
  `cardmode-tags.test.ts`), and `tests/unit/components/media-server.test.ts`
  for what a media server's interface leaves out.
