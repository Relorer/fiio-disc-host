# Host — music server app for FiiO Snowsky Disc

![Host app icon](preview/icon.png)

**English** · [Русский](README.ru.md)

A third-party app for the **FiiO Snowsky Disc** music player (firmware 2.73).
The moment it starts, an HTTP server is up and the round screen shows a
**QR code**: scan it and the phone opens the bundled **Disc Player web UI**,
which indexes the TF card and plays the music **through the browser** — the
player itself acts purely as a media server and keeps playing nothing itself.

- **Disc Player web UI** at `http://<player-ip>/` — the card's music library
  is built in the browser (tags are parsed client-side), tracks stream with
  byte-range seeking, covers and lyrics come from the card;
- **classic file browser** at `http://<player-ip>/files/` — browse, download
  (multi-select ZIP), drag-&-drop upload and delete from any browser;
- **mDNS LAN discovery** — the player publishes itself as
  «FiiO Host» (`fiio-host.local`) in Bonjour apps and service browsers;
- on the round 360×360 screen: the **QR code and the plain address** of the
  web UI, the Wi-Fi status row (tap it to retry the connection; once
  connected it swaps the address between the mDNS name and the raw IP), the
  **live transfer speed** (shown whenever it is above zero) and, under the
  QR, a one-line **hint of what to type** when the share is password-guarded.

Everything is chrooted to the whole TF card, so a computer sees exactly the
files on the card — copy music to the player or pull recordings off it
without unplugging anything.

## Install

1. Copy the prepared package folder `app/build/tfcard/apps/fiio-disc-host/`
   (built by `scripts/wsl_build.ps1` or `scripts/build_v273.sh`, see
   [GUIDE.md](GUIDE.md)) onto the TF card so that the card contains
   `/apps/fiio-disc-host/app.json`.
2. On the player open the stock **File** browser, navigate to that folder and
   tap `app.json`. The app starts; the Wi-Fi helper connects the player to
   the network automatically (firmware 2.73 kills the network daemons when a
   third-party app launches — the app restores them itself).
3. Scan the QR code with your phone or open the shown `http://…` address on
   your computer. Both must be on the same LAN/Wi-Fi network.

## Using the share

| Task | How |
| --- | --- |
| Play the card's music | Open `http://<player-ip>/` (or scan the QR) — the Disc Player page scans the card, shows albums/tracks and plays them on your device |
| Browse & download | Open `http://<player-ip>/files/` — port 80, nothing to type |
| Upload | Drag files onto the `/files/` page (HTTP PUT), or `curl -T file.mp3 http://<ip>/files/` |
| Speed | Shown on the player screen while a transfer is running |
| LAN discovery | mDNS announcement: the player appears as «FiiO Host» (`fiio-host.local`) in Bonjour apps and service browsers |

Uploads are written to a `.part` file first and renamed on completion, so a
reader never sees a half-written file. Directory traversal outside the card
root is refused (HTTP 403).

## Configuration

The settings drawer (swipe down from the top) mirrors the Podcasts app:
interface language (10 languages incl. CJK) and on-screen keyboard layouts;
the choice persists on the card. A **Connections** section switches the
HTTP server on or off, and mDNS LAN discovery is a thin vertical badge on
the right edge (styled like the Podcasts subscribe button). Both are on by
default and the state persists on the card too. The **Access** section shows
the PIN code that the web UI, the file browser and the card listing require:
it is generated on the first launch, printed under the QR (which embeds the
credentials), and can be replaced with any 1–64 characters or switched off
entirely. There is no Wi-Fi page anymore: when nothing is connected, tapping
the Wi-Fi row simply retries the connection; once connected, the same tap
swaps the displayed address between `fiio-host.local` and the raw IP.
Tapping the vertical version number on the right opens the **Updates** page:
GitHub release check (`Relorer/fiio-disc-host`), release list and install
with progress (download → SHA-256 verify → unpack the release's web UI over
`web/` → replace the binary, keeping a backup → replace the app icon the card's
file browser shows). The release carries all of it, so one update replaces the
server, the player interface and the icon together; an open browser page only
has to reload.

Environment variables (all optional):

| Variable | Meaning | Default |
| --- | --- | --- |
| `HOST_HTTP_PORT` | preferred HTTP port | `80` |
| `HOST_ROOT` | share root | whole TF card (`/tmp/sdcard`) |
| `HOST_UPDATE_REPO` | GitHub repo polled for updates | `Relorer/fiio-disc-host` |

CLI flags: `--touch`, `--root <path>`, `--http-port <n>`.

When the preferred port is busy the server falls back to the alternate one
(HTTP 8080); the screen shows the port that actually bound.

## Screenshots

| ![Main screen with QR](preview/01-main-idle.png) | ![Settings drawer](preview/07-drawer.png) |
| --- | --- |
| ![Connections switches](preview/09-drawer-connections.png) | ![Access password](preview/10-drawer-access.png) |
| ![Updates page](preview/13-updates.png) | ![Open share hint](preview/17-main-open-share.png) |
| ![Web file browser](preview/web-01-listing.png) | ![Web multi-select](preview/web-03-selection.png) |

## Repository layout

- `app/src/` — C sources (LVGL 8.4 UI, HTTP server + gateway socket, QR
  encoder, Wi-Fi helper port);
- `app/compat/v273/` — firmware startup shim (`disc_entry`/`disc_init`);
- `webapp/` — the Disc Player web UI (vendored SPA + the card-mode layer
  that turns the browser into the player; see its `AGENTS.md` and
  `VENDORED.md`);
- `sdk/` — toolchain, LVGL/FreeType/lv_drivers sources and prebuilt
  nan2008 static libs (nested project, own history);
- `scripts/` — build, preview and test scripts;
- `preview/` — UI screenshots captured by the Windows preview;
- `docs/gateway-contract.md` — the web API contract the UI speaks;
  `docs/cardmode-spec.md` — who answers what: firmware vs browser.

Development, build and test instructions live in [GUIDE.md](GUIDE.md).
