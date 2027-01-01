<div align="center">

<img src="preview/icon.svg" alt="Host icon" width="96" />

# Host

**Turn your FiiO Snowsky Disc into a sleek wireless media server & web player**

[![Release](https://img.shields.io/github/v/release/Relorer/fiio-disc-host?style=flat-square&color=e8302a)](https://github.com/Relorer/fiio-disc-host/releases)
[![Firmware](https://img.shields.io/badge/FiiO%20Disc-fw%202.73-222222?style=flat-square)](#install)
[![mDNS](https://img.shields.io/badge/LAN-fiio--host.local-4a7c59?style=flat-square)](#using-the-share)

**English** · [Русский](README.ru.md)

<br />

<img src="preview/hero-device.jpg" alt="FiiO Snowsky Disc running Host" width="460" />

</div>

Open **Host** on your **FiiO Snowsky Disc** (firmware 2.73) and scan the QR code. Any phone, tablet, or computer on the same Wi-Fi instantly opens the **Disc Player web UI** — stream, organize, upload, and discover your music, podcasts, videos, and photos while the Disc stays cool and low-power.

---

## Screenshots

### Web player

| Albums (Light) | Albums (Dark) |
| :---: | :---: |
| ![Albums grid light](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/web-albums.jpg) | ![Albums grid dark](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/web-albums-dark.jpg) |

| My Wave · Infinite Radio | Podcasts Hub |
| :---: | :---: |
| ![My Wave](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/web-wave.jpg) | ![Podcasts hub](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/web-podcasts.jpg) |

| Listening Stats | Card & File Manager |
| :---: | :---: |
| ![Listening stats](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/web-stats.jpg) | ![Card storage](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/web-card.jpg) |

### Mobile

<p align="center">
  <img src="https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/web-phone.jpg" alt="Mobile albums view" width="280" />
</p>

### Player screen & settings

Tap **PIN** to hide or reveal the password. Tap the QR code to enlarge it, then tap again to return. Tap the address to switch between the hostname and IP when LAN discovery is enabled.

Press **Play/Pause** to open the radial menu, use **+** and **−** to move the highlight, then press **Play/Pause** to select. From the home screen, **+** and **−** open the protocol selector directly. Press **Play/Pause** to switch or tap the back arrow to cancel.

The left shortcuts show traffic statistics and active HTTP/HTTPS connections by IP. The right shortcuts open settings and enlarge the QR code. During HTTP/HTTPS uploads to the player, the ring shows combined progress for active uploads of known size.

Screenshots use sample data in the LVGL preview.

| Connect | Hidden PIN | Large QR |
| :---: | :---: | :---: |
| ![Connect](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/01-main-idle.png) | ![Hidden PIN](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/18-pin-hidden.png) | ![Large QR](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/19-qr.png) |

| Radial menu | Server mode | Wi-Fi |
| :---: | :---: | :---: |
| ![Radial menu](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/20-menu.png) | ![Server mode](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/21-mode.png) | ![Wi-Fi](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/22-wifi.png) |

| Devices | Upload to player | Statistics |
| :---: | :---: | :---: |
| ![Devices](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/23-clients.png) | ![Upload to player](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/24-progress.png) | ![Statistics](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/25-stats.png) |

<details>
<summary>Settings and other states</summary>

| Settings | Connections | Access |
| :---: | :---: | :---: |
| ![Settings](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/07-drawer.png) | ![Connections](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/09-drawer-connections.png) | ![Access](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/10-drawer-access.png) |

| Language | Keyboard layouts | Edit password |
| :---: | :---: | :---: |
| ![Language](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/08-drawer-language.png) | ![Keyboard layouts](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/26-layouts.png) | ![Edit password](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/11-drawer-pin.png) |

| Offline | USB | Guest access |
| :---: | :---: | :---: |
| ![Offline](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/05-main-no-wifi.png) | ![USB](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/27-usb.png) | ![Guest access](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/17-main-open-share.png) |

| Transfer speed | Updates | Exit |
| :---: | :---: | :---: |
| ![Transfer speed](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/02-main-speed.png) | ![Updates](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/13-updates.png) | ![Exit](https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/16-exit-dialog.png) |

</details>

---

## Highlights

### Media & web player
- **Music library** — albums, artists, genres, tracks, instant search (`Ctrl+K`), playlists, equalizer / AutoEQ, format & quality badge in the player bar, and persistent browser playback state across reloads.
- **My Wave & CLAP audio indexing** — smart infinite radio powered by optional client-side CLAP embeddings (with background auto-indexing for new tracks), boosts likes, avoids recently played tracks across sessions, and excludes podcasts and dislikes. Embeddings are computed locally in the browser and shared through the player's `.fiio-disc-host/clap-index.json` map. Tune the live wave by mood, language, familiar & new, and activity in **Tune wave** on Home — see [My Wave tuning](webapp/docs/recommendations.md#tuning-my-wave-the-live-queue-built-2027-01-01).
- **Optional YouTube (Invidious)** — hidden until configured in **Settings → Media & folders**. Add one or more mirrors (including local instances), search tracks & playlists, preview in the bottom player, open originals on YouTube, and download in highest quality with automatic browser-side conversion, per-track cover art, cancel, pacing, and retry backoff.
- **SoundCloud (no setup)** — open **Music → SoundCloud** (or use **Search SoundCloud** in the global search / search page, or paste a public track link), then download tracks to the card as M4A with tags and cover art under `/Music/SoundCloud`. A serialized queue shows progress and supports cancel, retry and rate-limit backoff. No API keys or settings are needed; the Host on the Disc does the fetching. Requires internet access on the Disc and a Host build with SoundCloud support; it uses SoundCloud's unofficial public web API without OAuth (no browser player/streaming, no likes or playlists), and not every track is downloadable (SNIP previews, DRM, region/Go+ blocks). See [docs/soundcloud.md](docs/soundcloud.md).
- **Instant track durations** — background metadata duration index cached in IndexedDB so every track displays its length immediately.
- **Podcasts hub** — full 4-tab view (**Library**, **Subscriptions**, **Search & RSS**, **Downloads**):
  - auto-detects and syncs subscriptions from [fiio-disc-podcasts](https://github.com/Relorer/fiio-disc-podcasts) binary library on startup;
  - serialized FIFO download queue (1 active download at a time), embedded cover art (no loose `folder.jpg`), cross-folder deduplication, and automatic re-index after download;
  - configurable podcast folders (dynamic rows with visual SD-card picker) and genres.
  - on the Disc, tap the antenna on Home or in the radial menu to search by name or RSS URL, manage subscriptions, and download episodes. The Disc and web player share subscriptions and the download queue. Feed checks run while the section is open. Queued episode downloads can finish after you leave.
- **Movies & Series** — dedicated video library sections with cached thumbnails and Windows Explorer–style selection & deletion (single click to select, `Ctrl`/`Shift` multi-select, double click to play, no checkboxes).
- **Media → Books & OPDS** — the player scans the configured book folders for EPUB, FB2 and PDF, reads metadata and covers from EPUB/FB2, groups matching stems across formats, and serves a searchable Books section with editable title/authors/series/language/description, exact file-size downloads and variant attach/detach. An OPDS 1.2 catalog for e-readers is served by the Host HTTP server at `/opds/` with navigation, authors, series, covers, acquisition links and pagination.
- **Listening Stats** — tracks plays (`≥ 30s` or `≥ 80%` duration), total listening time, daily 14-day activity chart, and top songs, artists, albums & genres at `#/stats`.
- **Likes, Dislikes & Playlists** — heart button synced with the stock FiiO `song.db` (`MY_LOVE`), ban button maintaining a `Disliked` playlist, and playlists bridged to `/usr/data/fiio/db/song.db` via runtime `libsqlite3.so.0`.
- **Apple Music–style fullscreen player** — blurred cover backdrop, large artwork, inline timeline, volume slider, and synced / proportional auto-scrolling lyrics.
- **Track actions menu (`⋯`)** — available on every row and for the currently playing track: find cover & lyrics (with 3-day retry cooldown), upload custom cover/lyrics, edit artist/album overrides, download, dislike, or delete.
- **Card storage & File Manager** — space breakdown by format and largest albums, plus a hidden-by-default **File manager** subtab with Explorer-style selection, drag-&-drop file/folder upload, previews, and folder creation.
- **Persistent Uploads tab** — background file uploads survive page navigation with live progress, speed, and ETA under **Your player → Uploads**.
- **Themes** — light & dark palettes including **Snow** (light) and **Frost** (dark) with an optional subtle vector snowfall canvas overlay.

### Power & performance
- **Low-power FiiO server** — adaptive main loop, `power_manager` state machine (`ACTIVE` / `IDLE` / `STREAMING` / `STANDBY`), UI updates paused when screen is off, and **1-minute auto screen-off**.
- **Fast HTTP & network** — event-driven HTTP & mDNS threads, cached TF-card manifest (`/api/library/status` + `ETag`/`304`), HTTP/1.1 Keep-Alive, and build-time gzip pre-compression.
- **Fast web startup** — Stale-While-Revalidate IndexedDB snapshots, optional shared on-card `/api/library/index`, adaptive 16 KiB header tag scanning in a Web Worker, and lazy on-demand cover extraction (up to 8 MiB).
- **On the round 360×360 screen** — QR code, Wi-Fi status, radial menu, live transfer speed, optional access PIN hint, and quick **Exit** button after OTA updates.

### My Wave & CLAP

- **Shared index on the player** — finished 512-d vectors (2 KB/track) are stored per profile (`q8`/`fp32` × 1/3/5/9 × 10 s windows) in `.fiio-disc-host/clap-index.json` on the TF card via `/api/clap/index`, with a 16 MiB limit. Every browser served by the same origin sees the same profiles, counts and selected profile; a browser with no local copy receives them from the player. The contract is in [docs/cardmode-spec.md](docs/cardmode-spec.md).
- **Moving from the previous browser copy** — the first open of the updated UI on the same origin (same scheme, host and port) migrates the old `clap-index-v2`/v1 IndexedDB cache once into pending additions and uploads it to the player. Migration only fills paths still missing on the player and never replaces existing card data; an existing local v3 record wins and is not migrated again.
- **Pending, errors and offline mode** — every change is saved locally in this browser first (`clap-index-v3`) and shown in the status panel: Saved on player, Changes pending, Local only, Not saved on player, or a specific reason (network/timeout, authorization, read-only card, unsupported firmware, too large, invalid response, conflict, unreadable local cache). Permanent errors keep local data and wait for **Retry**; transient failures retry with bounded delays and on reconnect, tab focus or next open. Without Host or connectivity, indexing and edits stay local and sync when the player is reachable. Errors do not stop indexing or My Wave; vectors available locally keep working.
- **Export and Import** — **Export** downloads the selected profile as `clap-index-<dtype>-<windows>x10s-<date>.json`; **Import** validates a v1/v2 JSON file, adds its entries to the matching profile and selects it. Export is also offered when the shared index exceeds the player limit or browser storage is unavailable.
- **Clear** — removes only the selected profile from the shared index on the player for all clients; other profiles remain. If the player is disconnected, only this browser's copy is cleared and the shared clear stays pending. A new generation label prevents a browser with a stale copy from restoring cleared entries, and the UI asks for confirmation first.
- **Site data** — do not clear this origin's site data (IndexedDB/localStorage) until the status says **Saved on player** (or you have exported a backup): pending changes and failed-track lists live only in this browser and would be lost. After confirmation, site data is safe to clear; the next open restores the shared map from the player.

---

## Install

1. Download the latest release package from [GitHub Releases](https://github.com/Relorer/fiio-disc-host/releases) (or build it yourself with `scripts/wsl_build.ps1` / `scripts/build_v273.sh` — see [GUIDE.md](GUIDE.md)).
2. Copy the folder `apps/fiio-disc-host/` onto the TF card so it contains `/apps/fiio-disc-host/app.json`.
3. On the player open the stock **File** browser, navigate to that folder, and tap `app.json`.
4. Scan the QR code or open `http://fiio-host.local/` on any device in the same Wi-Fi network.

## Using the share

| Task | How |
| --- | --- |
| Music, My Wave, Podcasts, Video & Stats | Open `http://fiio-host.local/` (or scan the QR) |
| Configure media & podcast folders | **Settings → Media & folders** (with visual folder picker) |
| Browse and edit books / add an e-reader | **Media → Books**, or add `http://<ip>:<port>/opds/` to an e-reader |
| Browse & manage card files | **Your player → Card → File manager** or `http://<ip>/files/` |
| Upload files & folders | **Import** in any section, drag onto File manager, or `curl -T file.mp3 http://<ip>/files/` |
| Download a track from SoundCloud | **Music → SoundCloud** (or **Search SoundCloud** in the palette / search page), search or paste a track link, then click download |
| OTA updates on device | Open settings and tap the version number at the bottom |

Uploads are written to a `.part` file first and atomically renamed on completion. Directory traversal outside the TF card root is refused (HTTP 403).

## Books and OPDS

- **Folder selection:** put `.epub`, `.fb2` and `.pdf` files in the book folders listed in **Settings → Media & folders → Book folders**. The default is `/Books`; the player rescans those folders in the background and after changes (`GET /api/books?refresh=1` forces a rescan). A scan indexes at most **1000 book files**; if there are more, extra files are skipped (`truncated: true` in the API) and the Books section shows a notice explaining why books are missing from the list and OPDS catalog. Original files are never modified: edits and manual grouping live in `<share>/.fiio-disc-host/books.json` on the card.
- **Web:** open **Media → Books** at `http://fiio-host.local/` (or your player address and custom HTTP port). Search by title, author or series; open a book to see exact file sizes, download each format, edit metadata, attach a differently named variant from another book or detach a wrongly grouped file.
- **E-reader connection:** the catalog address is shown copyably in the Books section and is `http://<player-address>[:<port>]/opds/` (for example `http://fiio-host.local/opds/`; on a custom port use `http://<player-address>:8081/opds/`). Root navigation links to All books, Authors and Series, with paginated feeds, covers and one acquisition link per available file. The Host authentication applies to `/opds/` too: with an access password set, use username `pin` and the password shown on the player in HTTP Basic auth.
- **Conversion scope:** this iteration serves the files that already exist on the card and offers grouping them as variants; it does **not** run an eBook converter on the player. A future converter can register its successful output as another variant using the attach API/contract without changing book IDs.

## Configuration

Swipe down from the top of the player screen to open the settings drawer: interface language (10 languages incl. CJK), keyboard layouts, **Connections** (HTTP / mDNS toggles), and **Access** (optional password for the `pin` login).

| Environment variable | Meaning | Default |
| --- | --- | --- |
| `HOST_HTTP_PORT` | preferred HTTP port | `80` (falls back to `8080`) |
| `HOST_ROOT` | share root | whole TF card (`/tmp/sdcard`) |
| `HOST_UPDATE_REPO` | GitHub repo polled for updates | `Relorer/fiio-disc-host` |

CLI flags: `--touch`, `--root <path>`, `--http-port <n>`.

---

## Repository layout

- `app/src/` — C sources (LVGL 8.4 UI, HTTP/1.1 Keep-Alive server, `manifest_cache`, `power_manager`, `podcast_dl` FIFO downloader, `stock_db` SQLite bridge, `books` catalog/OPDS with EPUB/FB2 parsing, QR encoder, mDNS, Wi-Fi helper)
- `app/compat/v273/` — firmware startup shim (`disc_entry` / `disc_init`)
- `webapp/` — Vue 3 + TypeScript Disc Player web UI (card mode, Web Worker tag scanner, podcasts hub, My Wave, stats, file manager, fullscreen lyrics)
- `sdk/` — toolchain, LVGL/FreeType/lv_drivers sources and prebuilt nan2008 static libs
- `scripts/` — build, icon, preview and test scripts
- `preview/` — app icon, hero device photo, and UI screenshots
- `docs/` — [gateway-contract.md](docs/gateway-contract.md), [cardmode-spec.md](docs/cardmode-spec.md), [soundcloud.md](docs/soundcloud.md)

Development, build and test instructions live in [GUIDE.md](GUIDE.md).

## Credits

- Web player UI based on [eudj1n/snowsky-disc-player](https://github.com/eudj1n/snowsky-disc-player)
- Podcast integration inspired by [AntennaPod](https://github.com/AntennaPod/AntennaPod)
- CLAP audio clustering & similarity ideas from [torwin-job/musik](https://github.com/torwin-job/musik)
