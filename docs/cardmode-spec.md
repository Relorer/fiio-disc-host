# Card-mode web spec (Host app ↔ vendored Disc Player UI)

The Host firmware serves the vendored Disc Player SPA (webapp/dist) at the HTTP
root (with `X-Fio-Disc-Host: 1`) and the classic file browser under /files. The
player itself is a pure media server: the browser builds the library and plays
the audio. No pairing, no control session, no Service Worker.

## Endpoints the firmware provides (C side, app/src/http_server.c)

- `GET /` and `/index.html` → `WEB_ROOT/index.html` (no-store, `X-Fio-Disc-Host: 1`).
- Any other root path that exists under `WEB_ROOT` → that file (no-store).
- `GET /files` / `/files/<vpath>` → classic file browser / file on the TF card,
  with HTTP Range support (206, Accept-Ranges). PUT/DELETE/MKCOL under /files.
- `GET /api/books` / `PUT /api/books/book/<id>` / `POST .../attach|detach` →
  player-owned shared book catalog API (docs/gateway-contract.md §11); reads
  and edits go straight to the firmware, not through the page-local music
  scan. `GET /api/books/files/<id>/download` and `GET /api/books/book/<id>/cover`
  stream existing files/art or 404. OPDS 1.2 lives under `/opds/` on the same
  HTTP server and reuses Basic auth and the selected share; OPDS routes are
  read-only.
- `GET /api/manifest` → recursive JSON listing of the share:
  `{"root":"/","truncated":bool,"entries":[{"name":str,"path":"/abs/vpath",
  "is_dir":0|1,"size":int,"mtime":epoch_secs}, ...]}` — depth-first, dot files
  and "System Volume Information" skipped, max 20000 entries.
- `GET /api/websocket` (RFC6455 upgrade on the same port) → minimal gateway:
  answers `0599`→`a599<identity>`, `0501`→`a501{"soc_version":1,"currentVolume":60}`,
  `0105`→`a102 0000`, `0202`→`a202` empty; ignores `token:`/`request:` frames;
  any number of pages may connect at once (media server: no owner
  slot, no pairing, no second-connection rejection).
- Access password (PIN) gates everything with HTTP Basic, like before.

## Page-local card transport (webapp/src/cardmode/client.ts)

Plain HTTP on a LAN is not a secure context, so browsers refuse Service Worker
registration. Instead `cardmode/register.ts` installs a fetch transport inside
the page (before `App.vue` mounts and probes `/api/health`), reusing the pure
`scan.ts`, `tags.ts` and `library.ts` code:

- `/api/health` → `{"api":1,"controlActive":false,"readOnly":false,"media":true,`
  `"mediaServer":true}`.
- `/api/data/<query>` → DataResult envelope over the scanned library
  (queries and row shapes: docs/gateway-contract.md §2):
  system_settings, library_summary, tracks, favorites, playlists,
  playlist_tracks, recently_played, most_played, queue_state, queue,
  resume_point. Stable order = PATH sort; paging limit<=500, offset>=0.
- `/api/media/info/<path>` → MediaInfo JSON from parsed tags.
- `/api/media/cover/<path>` → embedded cover or sidecar folder cover, else 204.
- `/api/media/lyrics/<path>` → sidecar .lrc or embedded lyrics with
  `x-lyrics-source`, else 204.
- `/api/media/current-lyrics` → 204 (the Host has no current track of its own).
- Everything else under /api/* → 404, except `/api/manifest` and `/files/*`,
  which go straight to the firmware.

Every `/api/data/*` read (except `system_settings`) and the info/cover/lyrics
routes await the current scan inside the transport, so a large card never runs
into the client's 7.3 s busy-retry ceiling. A `/api/data/library_summary` read
kicks off a fresh manifest scan so music added while the page stayed open shows
up on the next refresh.

### Audio and cover URLs

`gateway/address.ts` exposes `installCardTransport({fetch, audioUrl, coverUrl})`;
`gatewayFetch` routes through it and `gateway/media.ts` asks it for URLs:

- `audioUrl(path)` → `/files/<encoded card path>` — the `<audio>` element
  streams straight from the firmware with byte ranges (206/Content-Range).
- `coverUrl(path)` → a `blob:` URL of a cover already read (MediaSession and
  favicon), else a sidecar `/files/...` URL, else `''` (the app's own icon).
  The Host sends no CSP header, so `blob:` is allowed there; the upstream
  hosted build keeps its `img-src 'self'` CSP and never installs card mode.

## Registration gate

main.ts awaits `registerCardMode()` before mounting the app, so the boot's
`/api/health` probe always sees the transport. The C server stamps its SPA shell
(`GET /`, `/index.html`) with `X-Fio-Disc-Host: 1`, and `register.ts` re-fetches
its own `document.baseURI` and looks for it (always 200 — probing a missing route
would log a console error on every foreign backend). A player gateway or the
upstream mock serves the same page without the marker, so their `/api/*` stays
untouched.

## Library scan (client)

1. Fetch `/api/manifest`, keep playable extensions (.mp3 .flac .m4a .aac
   .ogg .oga .opus .wav), sort by path (stable IDs from that order).
2. Per file: Range-fetch the first 256 KiB (plus last 1 KiB when bigger),
   parse tags with `src/cardmode/tags.ts` (`parseAudioTags`).
3. Cache tags+cover in IndexedDB keyed by `path|mtime|size`; rescan only on
   manifest change (signature: entry count + last mtime).
4. Title fallback: parsed TITLE, else the file name stem (untagged WAVs still
   show up in the library).

## Playing on the browser side

`App.vue` sets the output side to `browser` as soon as health reports
`mediaServer`: the player bar appears immediately and tracks, albums and the
queue play straight from `/files/<path>` with byte-range seeking. There is no
control session and no pairing; the disc-side controls are never taken by the
firmware socket.

Not provided, and answered in the page from the scan when it is missing:
`/api/data/card/space` (the C server reads no filesystem statistics). The page
therefore measures the sizes of the files it has fetched tags for. A card's
total capacity is not reported: the Host has no mount to ask.

## Media-server mode (the patched upstream files)

The vendored app keeps its upstream code except for this fork's `src/cardmode/`
layer and a handful of patched upstream files, all keyed by the `mediaServer`
flag this app's client transport reports in `/api/health` (upstream never sends
it):

- `src/gateway/http.ts` — the optional `mediaServer` field on `Health`.
- `src/gateway/address.ts` — `CardTransport`, `installCardTransport`, and the
  `gatewayFetch` hook.
- `src/gateway/media.ts` — `audioUrl`/`coverUrl` from the card transport.
- `src/stores/connection.ts` — `connection.mediaServer`, set in `probeGateway`;
  on a media server the reviewed contract files (`compatibility.json`,
  `commands.json`, `origins.json`) are not fetched: the Host publishes none.
- `src/App.vue` — start on the browser output side on a media server.
- `src/main.ts` — install card mode before mounting the app, and keep the views
  a media server cannot serve out of the address space (the card's files, trash
  and enrichment-state tabs go to the Card page; favorites, playlists and the
  player's automatic lists go to Home).
- `src/router.ts` — `visibleSections()` drops Favorites and Playlists from the
  navigation of a media server, and `MEDIA_SERVER_ROUTES` names the routes the
  guard above redirects.
- `src/layout/ConnectionDialog.vue` — Host-specific title/eyebrow/intro and
  status, hides pairing, the one-owner note, Connect/Disconnect and the
  player diagnostics (the Host has no `/api/about`).
- `src/layout/AppSidebar.vue` — Host status label and green dot, no reconnect
  button, and the sections `visibleSections()` drops.
- `src/layout/ImportDialog.vue` — hides its connect/pairing flow line.
- `src/layout/paletteCommands.ts` — leaves «Add music», «Sound settings» and
  the output switch out, and labels the connection command with the Host status.
- `src/views/CardView.vue` and `src/views/CollectionGate.vue` — the same
  hiding for the two «Add music» buttons they render.
- `src/components/card/CardTabs.vue` and the four card views — only the Space
  tab on a media server: the file manager, the trash and the library state all
  act on the player's card, which this Host does not own.
- `src/views/SettingsView.vue` with the added `src/views/settingsParts.ts` —
  Settings offers Appearance only; the outside sources are kept on the player
  and every lookup saves into its card.
- `src/layout/AppPlayerBar.vue` and `src/layout/ListeningPanel.vue` pass
  `sideSwitch`/`soundSettings` false to `src/components/player/PlayerTools.vue`
  and `src/components/player/NowPlayingDetails.vue`: the switch of which side
  plays and the player's equalizer need a player to answer, so a media server
  only states that the music plays in this browser.
- `src/layout/TrackMenuDialog.vue`, `src/layout/TrackPanel.vue` and
  `src/views/AlbumView.vue` — no favorite or playlist actions: the Host keeps
  neither.
- `src/layout/InfoPanel.vue` — no «allow the outside sources» note, since
  Settings has no such part here.
- `src/i18n/en.ts` and `src/i18n/ru.ts` — paired Host media-server strings.

The unit test `webapp/tests/unit/components/media-server.test.ts` pins what the
media-server interface leaves out; the card transport itself is pinned by
`tests/unit/cardmode-*.test.ts`.

## Narrow-window layout (patched upstream files)

The bottom player bar is fixed to the window and never scrolls sideways, so a
grid column narrower than its controls cuts them off outside the window. The
vendored bar gave its right-hand block 32px in the rail band (541–800px) while
up to five buttons live there:

- `src/layout/AppPlayerBar.vue` — `rail:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_auto]`:
  the tools column takes what its buttons need, the other two shrink to it.
- `src/components/player/PlayerTools.vue` — the visualizer and the mini player
  follow the phone's rule below 600px (`narrow:hidden`), leaving the side
  switch, the lyrics and the queue, which the band still has room for. Both
  stay within reach: `V` opens the visualizer (views/shortcuts.ts) and the
  search palette still carries the Mini player command.

`tests/e2e/narrow.spec.ts` walks the rail band and fails on any control cut
off by the window's edge (and on a window that scrolls sideways).
