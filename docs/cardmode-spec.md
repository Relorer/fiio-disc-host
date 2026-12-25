# Card-mode web spec (Host app ↔ vendored Disc Player UI)

The Host firmware serves the vendored Disc Player SPA (webapp/dist) at the HTTP
root and the classic file browser under /files. The player itself is a pure
media server: the browser builds the library and plays the audio.

## Endpoints the firmware provides (C side, app/src/http_server.c)

- `GET /` and `/index.html` → `WEB_ROOT/index.html` (no-store).
- Any other root path that exists under `WEB_ROOT` → that file (no-store).
- `GET /files` / `/files/<vpath>` → classic file browser / file on the TF card,
  with HTTP Range support (206, Accept-Ranges). PUT/DELETE/MKCOL under /files.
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

## What the Service Worker (webapp/src/cardmode/sw.ts) provides

Intercepts same-origin fetches the SPA makes and answers them from the card:

- `/api/health` → `{"api":1,"controlActive":false,"readOnly":false,"media":true,`
  `"mediaServer":true}`. `mediaServer` is this fork's flag: the SPA then hides
  the pairing form and the one-owner note (the Host has no control to pair
  for and serves any number of pages).
- `/api/data/<query>` → DataResult envelope over the scanned library
  (queries and row shapes: docs/gateway-contract.md §2):
  system_settings, library_summary, tracks, favorites, playlists,
  playlist_tracks, recently_played, most_played, queue_state, queue,
  resume_point. Stable order = PATH sort; paging limit<=500, offset>=0.
- `/api/media/audio/<card path>` → passthrough to `/files/<path>` keeping the
  Range header (byte-range streaming is what the <audio> element needs).
- `/api/media/info/<path>` → MediaInfo JSON from parsed tags.
- `/api/media/cover/<path>` → embedded cover or sidecar folder cover, else 204.
- `/api/media/lyrics/<path>` → sidecar .lrc or embedded lyrics with
  `x-lyrics-source`, else 204.
- `/api/data/<query>` and the info/cover/lyrics routes wait for the scan when
  the worker cold-started (a data read answers 503 "Scanning library", which
  the client retries; the media meta routes await instead, since the client
  does not retry those).
- Everything else under /api/* → 404.

## Registration gate

main.ts registers the worker only when this origin is the Host app: the C
server stamps its SPA shell (`GET /`, `/index.html`) with `X-Fio-Disc-Host: 1`,
and register.ts re-fetches its own address and looks for it (always 200 — a
probe of a missing route would log a console error on every foreign backend).
A player gateway or the upstream mock serves the same page without the marker,
so their `/api/*` stays untouched.

## Library scan (SW)

1. Fetch `/api/manifest`, keep playable extensions (.mp3 .flac .m4a .aac
   .ogg .oga .opus .wav), sort by path (stable IDs from that order).
2. Per file: Range-fetch the first 256 KiB (plus last 1 KiB when bigger),
   parse tags with `src/cardmode/tags.ts` (`parseAudioTags`).
3. Cache tags+cover in IndexedDB keyed by `path|mtime|size`; rescan only on
   manifest change (signature: entry count + last mtime).
4. Title fallback: parsed TITLE, else the file name stem (untagged WAVs still
   show up in the library).

## Playing on the browser side

The SPA plays on the disc side until the side switch says otherwise, and the
switch lives in the player bar — which only shows once a track is known. In
card mode the firmware never reports one (`a202` is empty), so the entry
point is the search-palette command «Play in this browser» (Ctrl+K / the
Search button); the command list always offers it. After the switch the bar
appears, and tracks, albums and the queue play through
`/api/media/audio/<path>` with byte-range seeking. The disc-side controls
(pause/next/volume writes) are simply never taken by the firmware socket.

## Media-server mode (the patched upstream files)

The vendored app keeps its upstream code except for this fork's `src/cardmode/`
layer and a handful of patched upstream files, all keyed by the `mediaServer`
flag this app's Service Worker reports in `/api/health` (upstream never sends
it):

- `src/gateway/http.ts` — the optional `mediaServer` field on `Health`.
- `src/stores/connection.ts` — `connection.mediaServer`, set in `probeGateway`.
- `src/layout/ConnectionDialog.vue` — hides the pairing form and the
  one-owner note when `mediaServer` is set: there is nothing to pair for and
  any number of pages connect, so offering them only confuses.
- `src/layout/ImportDialog.vue` — hides its connect/pairing flow line
  likewise.
- `src/layout/paletteCommands.ts` — leaves the «Add music» command out on a
  media server: the import flow needs the player's stock import routes.
- `src/views/CardView.vue` and `src/views/CollectionGate.vue` — the same
  hiding for the two «Add music» buttons they render.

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
