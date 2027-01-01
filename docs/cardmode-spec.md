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
- `POST /api/playback/ping` → `204 No Content` with no body (a non-empty body
  → `400`, any other method → `405` without activity). Standard Basic/USB
  authorization applies; a rejected request changes nothing. A successful ping
  counts once as user network activity for the idle timers; the route does not
  change the physical-input timestamp. Only this exact path is the ping route.
- `GET /models/<path>` → read-only files of the same-origin Wave classifier
  model package under `<root>/apps/fiio-disc-host/models` (outside `web/` so
  an in-app web update never wipes the weights). Only GET/HEAD, resolved
  inside the models root with the usual traversal checks; `.wasm` is
  `application/wasm`, `.mjs`/`.js` JavaScript, `.json` JSON, `.onnx` binary,
  immutable cache. The Host release ships the `full` package (AST + MMS-LID as
  default LID + VoxLingua107); the hosted Pages site ships the `lite` package
  (AST + VoxLingua107) with its own same-origin `/models/` path.
- `GET /api/manifest` → recursive JSON listing of the share:
  `{"root":"/","truncated":bool,"entries":[{"name":str,"path":"/abs/vpath",
"is_dir":0|1,"size":int,"mtime":epoch_secs}, ...]}` — depth-first, dot files
  and "System Volume Information" skipped, max 20000 entries.
- `GET`/`HEAD`/`PUT /api/clap/index` → shared CLAP index file on the TF card
  (`.fiio-disc-host/clap-index.json`), see [Shared CLAP index](#shared-clap-index-apiclapindex).
- `GET`/`HEAD`/`PUT /api/wave/index` → shared Wave classification index file on
  the TF card (`.fiio-disc-host/wave-index.json`), see
  [Shared Wave index](#shared-wave-index-apiwaveindex).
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

## Shared CLAP index (`/api/clap/index`)

CLAP audio embeddings live on the player at the fixed hidden path
`<root>/.fiio-disc-host/clap-index.json`, not in the browser alone. The
firmware serves the whole file through one endpoint in `http_server.c`:

- `GET /api/clap/index` and `HEAD` return `204 No Content` (empty body,
  `Cache-Control: no-cache`) while the directory or file is absent and create
  nothing. An existing regular file returns `200` with its exact bytes
  (`Content-Type: application/json`), a strong quoted `ETag`,
  `Cache-Control: no-cache`, `Accept-Ranges: bytes`, single byte-range support
  and never gzip encoding. `If-None-Match` with the current ETag returns `304`
  (same ETag, empty body); a stale ETag returns `200` with the current bytes.
- `PUT /api/clap/index` replaces or creates the same path. The C side stores
  the body bytes verbatim (it does not parse JSON) and accepts at most
  `16 * 1024 * 1024` bytes (16 MiB). `Content-Length` is required: missing →
  `411`, empty/invalid/zero → `400`, above 16 MiB → `413`. Exactly one
  precondition is required: `If-None-Match: *` creates (creates the hidden
  directory if missing, returns `201 Created` with the new ETag; `412` if the
  file already exists) or one concrete strong tag `If-Match: "<hex>"`
  replaces (returns `204 No Content` with the new ETag; wrong/stale ETag or a
  missing file → `412`). No condition → `428`; both condition headers, a weak
  `W/` tag, `*` or a list in `If-Match`, or an overlong value → `400`.
- Writes stream into a hidden sibling `.fiio-put-XXXXXX` temporary file and
  are published by an atomic rename under `publish_lock`. The precondition is
  checked before streaming and again immediately before publication, so two
  racing PUTs with the same old ETag produce exactly one `204` and one `412`.
  A rejected, failed or interrupted upload deletes its temporary file and
  leaves the previous bytes and ETag unchanged.
- The endpoint never follows symlinks in `.fiio-disc-host` or its leaf:
  symlinks and non-regular files → `403`, a directory where the file is
  expected (or a non-directory `.fiio-disc-host`) → `409`, permission or
  read-only errors → `403`, other I/O errors → `500`. The hidden index is
  invisible to `/api/manifest` and `/files`: the root listing hides
  `.fiio-disc-host`, `/files/.fiio-disc-host/clap-index.json` (including
  encoded variants and PUT) is refused, and writing the index does not change
  the manifest ETag/body. Other methods on the endpoint return `405`; rejected
  requests with an unread body close the connection (`Connection: close`).

### Map format

The bytes are UTF-8 JSON, validated strictly by `stores/clapStorage.ts`:

```json
{
  "format": "clap-index",
  "version": 1,
  "dim": 512,
  "activeProfileKey": "Xenova/clap-htsat-unfused::q8::3x10s",
  "profiles": {
    "Xenova/clap-htsat-unfused::q8::3x10s": {
      "profile": {
        "model": "Xenova/clap-htsat-unfused",
        "dtype": "q8",
        "windows": 3
      },
      "generation": "0",
      "updatedAt": 1700000000000,
      "entries": {
        "/Music/Artist/Track.flac": {
          "sig": "240000:1690000000000",
          "at": 1700000000000,
          "f32le": "<base64 of 2048 bytes>"
        }
      }
    }
  }
}
```

- `profileKey` is `<model>::<dtype>::<windows>x10s` with model
  `Xenova/clap-htsat-unfused` only, `dtype` `q8` or `fp32`, and `windows`
  1, 3, 5 or 9. The key must match its `profile` object.
- Entry paths are absolute card paths without traversal segments or control
  characters; `sig` is the file signature `durationMs:addedAt`; `at` and
  `updatedAt` are non-negative millisecond timestamps. `f32le` is base64 of
  exactly 2048 bytes: 512 little-endian Float32 values, all finite.
- `activeProfileKey` is the shared selection: every browser sees the same
  active profile, and a browser with no local data adopts it from the map.
- `generation` is the Clear label. `"0"` means a profile that was never
  cleared; Clear installs a fresh unique `clear-<base36-ms>-<16 hex>` label
  (from `crypto.getRandomValues`, no `crypto.subtle` needed), drops the
  profile's entries, pending writes and failed paths in that browser, and
  keeps the cleared profile (with empty `entries`) in the map so the clear
  reaches every client. Profiles with no entries and generation `"0"` are
  omitted. A browser holding an older generation cannot restore stale entries:
  the card's newer generation wins, and any local operations from the old
  generation are discarded and reported as a conflict; repeating Clear with
  the same accepted label is a no-op and never deletes entries added after
  it. Clear affects only the selected profile, other profiles stay intact.
- Decoders reject corrupt, unknown-format or mismatched snapshots as a whole;
  callers keep local data and never overwrite the previous bytes with a
  rejected snapshot.

### Direct fetch and local store

`stores/clapSync.ts` talks to this endpoint with a plain same-origin
`fetch('/api/clap/index')` — never the emulator's `cardFetch`/`gatewayFetch` —
and only when `cardTransport()` is installed (the page was served by Host).
Without Host it sends no requests and reports `local-only`.

- Every pass starts with a GET; `If-None-Match` is sent only when a confirmed
  snapshot and its ETag exist. `304` reuses that snapshot, `204` is an empty
  map. PUT uses `If-Match` with the confirmed ETag or `If-None-Match: *` when
  there is no confirmed file, sends `Content-Type: application/json`, and
  requires a strong ETag in a `200`/`201`/`204` response. A `412` re-reads the
  map unconditionally, merges and retries at most twice. A lost PUT response
  re-reads before retrying so an applied write is confirmed instead of resent.
  Requests time out after 15 s, transient failures retry twice (1 s, 3 s), and
  bodies over 16 MiB are refused locally before sending. Permanent failures
  (`401`, `403`, `404`, `405`, `413`, invalid/missing ETag or snapshot,
  conflict) keep local state pending and stop without a request loop.
- Local state is the single IndexedDB record `clap-index-v3` (confirmed card
  snapshot + ETag, pending per profile/path, selected profile, failed paths).
  A legacy `clap-index-v2`/v1 cache from the previous UI on the same origin is
  migrated once into pending `once` additions that only fill paths missing on
  the card, and removed only after the v3 save succeeds; an existing v3 record
  always wins. If IndexedDB cannot be written, state stays in memory and syncs
  over HTTP with `lossRiskOnClose` flagged in the status.

The server side is pinned by `scripts/tests/test_clap_index.py` and the client
by `tests/unit/clap*.test.ts` plus `tests/e2e/clap-sync.spec.ts`.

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

### Playback keep-alive and idle timers

The Host counts two idle deadlines from one shared activity timestamp: turning
Wi-Fi off and powering off. Both run only on battery; while external power is
connected the timers are held, and after unplug both intervals start fresh.
Setting a timer to `0` disables it. Physical input (touch, buttons) and user
network activity reset the shared countdown; physical input also resets the
screen idle timer. Background read-only polls (`/api/library/status`,
`/api/library/index`, `/api/host/state`, `/api/stock-db/*`, `/api/usb`,
`/api/debug/power`, `/api/manifest` and similar queue/status GET and HEAD
requests), unauthorized requests and `/api/media/*` 404s do not reset it.

While this browser plays audio, `src/stores/browser.ts` sends
`POST /api/playback/ping` to the Host once at the start of playback and then
every 20 s. `timeupdate` checks the same 20 s window for background tabs whose
timers are throttled. At most one ping is in flight, with an 8 s timeout
shorter than the interval; a failed or hung ping is retried on the next tick.
Crossfade keeps a single stream and ignores late events from the old deck.
Pause, final `ended`, `stopInBrowser`, an output-side change, a final load
error and `pagehide` clear the timer and abort the request; `pageshow`
re-checks actual playback, and `hidden` alone does not stop pings. There is no
`sendBeacon`, and a failed ping (for example, an older Host answering 404/405)
never stops the music. After a pause no further pings are sent and the idle
countdown runs from the last ping or other accepted activity.

In card mode `cardFetch` passes the exact `/api/playback/ping` pathname through
to the Host transport untouched, so the request keeps the selected Host's
origin, HTTPS, credentials and USB route; neighbouring `/api/playback/*` paths
and other POSTs are still answered `404` locally. The Playwright test
`tests/e2e/host-connection.spec.ts` exercises this real path with a buffered
long track and a pause.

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

## Shared Wave index (`/api/wave/index`)

The compact Wave classification index lives on the player in its own hidden
file `<root>/.fiio-disc-host/wave-index.json`, separate from the CLAP index.
Both routes use the same fixed route/file pair mechanism in `http_server.c`:
the client never supplies a path.

`GET`, `HEAD` and `PUT /api/wave/index` implement the same guarded transfer
contract as [Shared CLAP index](#shared-clap-index-apiclapindex): `204` while
absent and `200`/`304` with a strong ETag and `Cache-Control: no-cache` when
present, `If-None-Match: *` / `If-Match: "<hex>"` preconditions (`428` when
missing, `412` on conflict, `400` for invalid or weak conditions), required
`Content-Length` with the same `16 * 1024 * 1024` byte limit (`411`/`400`/`413`),
hidden per-upload temporary files published by atomic rename, `403`/`409` for
symlink, permission/read-only and invalid-path cases, and `405` for other
methods. The bytes are stored verbatim as UTF-8 JSON; the firmware does not
parse them.

The two index files are independent: each has its own path, bytes, ETag and
precondition state, writes to one leave the other unchanged, both stay hidden
from `/api/manifest` and `/files`, and neither changes the manifest ETag/body.
