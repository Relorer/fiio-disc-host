# Host — music server app for FiiO Snowsky Disc

![Host app icon](preview/icon.png)

**English** · [Русский](README.ru.md)

A third-party app for the **FiiO Snowsky Disc** music player (firmware 2.73).
The moment it starts, an HTTP server is up and the round screen shows a
**QR code**: scan it and your phone opens the bundled **Disc Player web UI**,
which indexes the TF card and plays music, podcasts, movies and series
**through the browser** — the player itself acts purely as a media server.

## Highlights

- **Disc Player web UI** at `http://<player-ip>/`:
  - **Music** — albums, artists, genres, tracks, search, playlists, equalizer / AutoEQ, and **My Wave** (smart continuous radio excluding podcasts & disliked tracks);
  - **Podcasts** — separated from music by configurable folders or genres, grouped by album (show name) with Cyrillic/Latin homoglyph normalization, embedded cover extraction and per-episode artwork;
  - **Movies & Series** — dedicated video library sections mapped to configurable folders on the card;
  - **Likes & Dislikes** — heart button (synced with the stock FiiO `song.db` `MY_LOVE` table when available) and ban button (auto-creates and maintains a `Disliked` playlist);
  - **Playlists** — synced with the player's own SQLite database (`/usr/data/fiio/db/song.db`) via a runtime `libsqlite3.so.0` bridge;
  - **Apple Music–style fullscreen player** — blurred ambient cover backdrop, large cover art, inline timeline, minimal transport controls and auto-scrolling synced lyrics with progressive blur;
  - **Media Import** — upload music, podcasts, movies and series straight from the browser with live byte-level progress, speed and ETA;
  - **Lyrics & covers** — automatic lookup and optional saving of sidecar `.lrc` lyrics and embedded covers back to the player card.
- **Classic file browser** at `http://<player-ip>/files/` — browse, download (multi-select ZIP), drag-&-drop upload and delete from any browser.
- **mDNS LAN discovery** — publishes the player as «FiiO Host» (`fiio-host.local`).
- **Low-power & fast-loading architecture**:
  - adaptive main loop and `power_manager` state machine (`ACTIVE` / `IDLE` / `STREAMING` / `STANDBY`) with UI updates paused when the screen is off;
  - event-driven HTTP & mDNS threads, cached TF-card manifest with `/api/library/status` and `ETag`/`304`, HTTP/1.1 Keep-Alive, and build-time gzip pre-compression;
  - Stale-While-Revalidate IndexedDB library snapshots, adaptive 16 KiB header tag scanning in a Web Worker, lazy on-demand cover extraction (up to 8 MiB) and visibility-aware background work.
- **On the round 360×360 screen**: QR code and address of the web UI, Wi-Fi status row (tap to retry connection or swap between mDNS name and raw IP), live transfer speed, and access PIN hint under the QR.

Everything is chrooted to the whole TF card, so any device on the LAN sees the
exact files on the card — add media or pull recordings without unplugging anything.

## Install

1. Copy the prepared package folder `app/build/tfcard/apps/fiio-disc-host/`
   (from the latest [GitHub Release](https://github.com/Relorer/fiio-disc-host/releases)
   or built with `scripts/wsl_build.ps1` / `scripts/build_v273.sh`, see
   [GUIDE.md](GUIDE.md)) onto the TF card so that the card contains
   `/apps/fiio-disc-host/app.json`.
2. On the player open the stock **File** browser, navigate to that folder and
   tap `app.json`. The app starts; the Wi-Fi helper restores networking
   automatically on firmware 2.73.
3. Scan the QR code with your phone or open the shown `http://…` address on
   your computer. Both must be on the same LAN/Wi-Fi network.

## Using the share

| Task | How |
| --- | --- |
| Play music, podcasts & video | Open `http://<player-ip>/` (or scan the QR) |
| Configure podcast/movie/series folders | In the web UI: **Settings → Media & folders** |
| Browse & download files | Open `http://<player-ip>/files/` |
| Upload files | Use **Import** in any web UI section, drag onto `/files/`, or `curl -T file.mp3 http://<ip>/files/` |
| Transfer speed | Shown on the player screen while a transfer is active |
| LAN discovery | mDNS announcement as «FiiO Host» (`fiio-host.local`) |

Uploads are written to a `.part` file first and renamed on completion, so a
reader never sees a half-written file. Directory traversal outside the card
root is refused (HTTP 403).

## Configuration

Swipe down from the top of the player screen to open the settings drawer:
interface language (10 languages incl. CJK), keyboard layouts, **Connections**
(HTTP server toggle; mDNS toggle is the vertical badge on the right edge) and
**Access** (optional PIN code embedded in the QR). Tapping the vertical version
number on the right opens **Updates** (checks `Relorer/fiio-disc-host` on GitHub,
verifies SHA-256 and updates the server binary, web UI and app icon together).

Environment variables (all optional):

| Variable | Meaning | Default |
| --- | --- | --- |
| `HOST_HTTP_PORT` | preferred HTTP port | `80` |
| `HOST_ROOT` | share root | whole TF card (`/tmp/sdcard`) |
| `HOST_UPDATE_REPO` | GitHub repo polled for updates | `Relorer/fiio-disc-host` |

CLI flags: `--touch`, `--root <path>`, `--http-port <n>`.

When the preferred port is busy the server falls back to port 8080 and shows
the actual bound port on screen.

## Screenshots

### Player screen & settings

| ![Main screen with QR](preview/01-main-idle.png) | ![Settings drawer](preview/07-drawer.png) |
| --- | --- |
| ![Connections switches](preview/09-drawer-connections.png) | ![Access password](preview/10-drawer-access.png) |
| ![Updates page](preview/13-updates.png) | ![Open share hint](preview/17-main-open-share.png) |

### Web player & file browser

| ![Web player home](webapp/docs/images/readme-home.jpg) | ![Web player albums](webapp/docs/images/readme-albums.jpg) |
| --- | --- |
| ![Web player lyrics](webapp/docs/images/readme-lyrics.jpg) | ![Web player phone](webapp/docs/images/readme-phone-player.jpg) |
| ![Web file browser](preview/web-01-listing.png) | ![Web multi-select](preview/web-03-selection.png) |

## Repository layout

- `app/src/` — C sources (LVGL 8.4 UI, HTTP server + Keep-Alive, `manifest_cache`,
  `power_manager`, `stock_db` SQLite bridge, QR encoder, mDNS, Wi-Fi helper);
- `app/compat/v273/` — firmware startup shim (`disc_entry`/`disc_init`);
- `webapp/` — Disc Player web UI (Vue 3 + TypeScript SPA with card mode,
  adaptive tag scanner/Web Worker, podcasts/movies/series, My Wave, fullscreen lyrics);
- `sdk/` — toolchain, LVGL/FreeType/lv_drivers sources and prebuilt nan2008 static libs;
- `scripts/` — build, icon, preview and test scripts;
- `preview/` — app icon and UI screenshots;
- `docs/gateway-contract.md` — web API contract; `docs/cardmode-spec.md` — firmware vs browser split.

Development, build and test instructions live in [GUIDE.md](GUIDE.md).
