# Gateway integration

Host only: GET/POST /api/board?offer=<32 lowercase hex digits> or
?answer=<same key>, with X-Disc-Board: 1. POST raw SDP (8 KiB maximum).
GET answer returns 204 while pending and consumes the exchange on success.
Eight RAM slots expire after 90 seconds. No board data goes to the Host.

Each board tab owns a replica backed by IndexedDB. Peers introduce each other
over WebRTC and exchange current objects and deletion records on connection.
Disconnect keeps local edits. To reconnect, open Participants and paste a
fresh invite link. Reload restores objects, card metadata and previews.
Full file bytes are not copied into IndexedDB; attached files stay referenced
in memory for the current tab. Incoming links get isolated local board IDs.
The board chat uses the same replica and IndexedDB storage as notes.
Any participant can edit a note and change its color. Chat messages use
the replica clock for ordering, with the message ID as a tie breaker.
The ordered WebRTC channel carries large records in consecutive part:
frames and one end: frame. Each frame carries up to 16,384 UTF-16 code
units without splitting surrogate pairs. File and presence frames may
interleave. Notes and messages have no application length limit.
Clear all requires confirmation and deletes canvas objects only. Chat history remains.
Deletion records remain for later merges. Source files are never deleted.
Concurrent changes to one object use the highest Lamport timestamp, then
replica ID. Deletions always win. Use a trusted LAN and trusted participants.

Folders are shared as uncompressed TAR files with relative paths. The
directory picker returns files only. Drag and drop also includes empty
subdirectories when the browser exposes them.
Attachments are advertised by their owner only. Card sizes and positions merge with
the board. The owner shares small JPEG previews (up to 21,000 bytes for supported
images including SVG up to 32 MiB and locally decodable video frames) or a short text
excerpt (up to 360 characters) with peers. The mock board permits local
blob URLs for media decoding. Video bytes are only transferred on download.
Downloads pull 60 KiB at a
time over a direct channel. Where a writable file picker is unavailable, the
receiver stages blocks in IndexedDB and exports a Blob through browser
downloads. This needs local storage quota. The sender must keep the tab open.

On the HTTPS Host, the production USB worker installs a versioned cache of
the HTML and bundled assets before the first USB heartbeat. A normal reload
can then start without Wi-Fi. Only the paired tab keeps the current device
serial and token in session storage. A network failure permits reusing them
for USB authentication, while an HTTP rejection or unplug clears them.
API responses and media stay outside the shell cache. After restarting the
Host or closing the tab, reconnect over Wi-Fi to obtain a session again.

The app talks only to the DISC service gateway that served it (same origin,
no CORS). Disc Host also serves the app over optional HTTPS. After detecting the Host marker, the page reads `GET /api/usb` for availability and device serial. Only the authenticated HTTPS origin receives the USB session token. The public DER certificate is available at `GET /api/usb/certificate.cer` while enabled. It matches the requested domain or local IPv4 address. The USB proxy retains the original hostname for this endpoint. The authoritative contract lives in
[snowsky-disc-server](https://github.com/eudj1n/snowsky-disc-server):
`openapi.yaml`, `docs/contract/gateway-contract.md` and
`docs/apps/sd-webroot.md`. This
page records how the app uses it; `src/gateway/` is the only code that does.

## Surfaces

| Surface                                                         | Used for                                                                                                                                                                                    | Module                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `GET /api/health`                                               | Reachability, `api: 1`, whether another client owns control                                                                                                                                 | `gateway/http.ts`                                              |
| `GET /api/data/<query>?…`                                       | Read-only stock database queries from `queries.json` (settings, language, library, favorites, playlists, queue, history, resume point, PEQ, themes)                                         | `gateway/http.ts`, `gateway/settings.ts`, `gateway/library.ts` |
| `GET\|POST\|DELETE /api/stock/<route>`                          | Stock HTTP routes from `commands.json` (library pages, cover, folders, uploads, playlists); parameters travel in headers                                                                    | `gateway/http.ts`                                              |
| `WS /api/websocket`                                             | The owner session: FiiO records, `token:` and `request:` control frames                                                                                                                     | `gateway/session.ts`                                           |
| `GET /api/history`, `GET /api/about`                            | The service's play history (with a CUE track's title) and its diagnostics document                                                                                                          | `stores/history.ts`, `domain/about.ts`                         |
| `GET\|PUT\|DELETE /api/store/<collection>/…`                    | Card-catalog collections in the service's database (disliked tracks, pins, sources, identities…), each kept as a snapshot in this browser and read as its changes (`since`) once it differs | `gateway/store.ts`, `stores/storeSnapshot.ts`                  |
| `GET\|POST\|DELETE /api/trash…`, `/api/card/leftovers…`         | The reversible trash in `.disc/trash` and the files macOS leaves on the card                                                                                                                | `gateway/trash.ts`                                             |
| `GET /api/media/audio/<path>`                                   | One card audio file with byte ranges, for playing in this browser                                                                                                                           | `gateway/media.ts`                                             |
| `<release>/compatibility.json`, `commands.json`, `queries.json` | Reviewed firmware identity and the catalogs this release was prepared with                                                                                                                  | `gateway/release.ts`                                           |

## Session rules

- Open, then send `0599` first; the reply `a599` is the protocol identity.
  Read `0501` for the main OS number and compare both with
  `compatibility.json`. A mismatch disables controls.
- One request in flight; replies are matched by the expected tag. `a202` is
  also pushed unsolicited and updates the observation.
- An unanswered `0202` means _unknown_; the session stays open. Any other
  unanswered request retires the session, because records carry no request
  IDs and a late reply could answer a newer request.
- Mutations: `token:<serial number>` once per session (see Pairing), then `request:<fresh id>`
  before each mutation record. The outcome is `replied`, `sent` (no reply
  expected), `uncertain` or `unsent`. `replied` is still not a confirmation:
  read the state again. `uncertain` is shown and never retried.
- Close codes: 1000 client, 1002 framing, 1007 malformed record, 1008 not
  admitted or revoked (wrong or missing serial number, replayed request ID),
  1009 oversize, 1011 stock ended. The app never reconnects by
  itself.
- A second owner gets HTTP 409 on the WebSocket upgrade; the app checks
  `controlActive` in health first and explains it.

## Pairing

Since combined-008 the player's serial number (About device → SN) is the only
credential: pairing needs the player on Wi-Fi, which is set up on the device
itself, so there is no card token to provision. The user types it once
(spaces are dropped); the app keeps it in `localStorage` for this browser
(`disc-player.serial`; a token kept by an earlier page is never sent) and
sends it as `X-Disc-Token` and in the WebSocket `token:` frame. The gateway
compares it with the player's own at every change and locks an address out
after five wrong attempts, so a refused SN is forgotten at once. Reads and
static files work without it. The file manager hides hidden entries (the
service's `.disc`, what macOS leaves) and creates nothing below them.

## The service's own state

Since combined-008 `health` says what the image offers (`history`, `store`,
`trash`, `media`); the page hides what it lacks. Every change there carries
the serial number as `X-Disc-Token` and a fresh `X-Disc-Request`, needs no
WebSocket session and is judged by the service's reply alone: `200` is
confirmed, `409` on a full collection is "full", anything else is uncertain
and never retried; the page reads the collection or the trash again after
each change. Reads work without pairing.

- **Disliked tracks** (`disliked`, keyed by path and, for a CUE track, its
  title) are hidden from Home and New and listed on their own page under
  Favorites. The service skips one that starts to play while no client holds
  control; while this page holds control it applies the same rule with Next,
  at most ten times in a row.
- **Pins** (`pinned_artists`, `pinned_albums`) lead the Albums and Artists
  lists and have a Home section.
- **The trash** accepts a file or folder after confirmation. The file
  manager protects the playing track. The Card page's Trash tab restores
  entries, deletes them permanently or empties the trash. Older cleanup
  entries remain available by file count. After music moves either way
  the page offers a scan, since stock finds or drops tracks only then.
- **Stock's folder listing** (`/dir`) keeps the folder it listed last and
  answers the same listing again from memory (V2.57, emulator, 2026-09-28);
  its own changes (a new folder, an upload) refresh it, the service's do not.
  After a confirmed trash change the next listing first reads the service's
  `.disc/` folder, which makes stock read the card again.

## Language

`/api/data/system_settings` returns the stock `LANGUAGE` index in menu order
(`zh-Hans, zh-Hant, en, ja, ko, es, it, de, fr, ru`; index 2 = English was
confirmed on a V2.57 player). The app starts in Russian or English when the
player uses one of them, until the user picks a language.

## Adding a capability

1. Find the behavior in the reference (`snowsky-disc-qemu/controller`,
   `docs/protocol`) and the record/route in `commands.json` or the query in
   `queries.json`.
2. If it is not in the catalogs, it goes to the service repository first
   (catalog review; a new data query is a card-only change there).
3. Add wire parsing in `src/gateway/`, the domain shape in `src/domain/`, state
   and actions in `src/stores/`, then presentation. Tests at each layer.
