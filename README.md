# Transmitter — file transmitter for FiiO Snowsky Disc

[icon.png](preview/icon.png)

![Transmitter app icon](preview/icon.png)

**English** · [Русский](README.ru.md)

A third-party app for the **FiiO Snowsky Disc** music player (firmware 2.73).
The moment it starts, it exposes the player's TF card ("CD card") over the
local network:

- **HTTP server** (port 80, fallback 8080) — browse, download and
  drag-&-drop upload from any browser or file manager;
- **SFTP server** (port 22, fallback 2222) — encrypted full read/write access for SFTP
  clients (WinSCP, FileZilla, `scp`, `sftp`, …);
- **FTP server** (port 21, fallback 2121, off by default) — plain FTP for
  older clients;
- **SMB server** (port 445, off by default) — Windows "Network share" style
  access;
- on the round 360×360 screen: the **QR code and the plain address of the
  selected transport** — tapping the caption pill below the QR cycles
  endlessly through every enabled transport (HTTP, FTP, SMB, SFTP), the Wi-Fi
  status row (tap it to retry the connection; once connected it swaps the
  address between the mDNS name and the raw IP), the **live transfer
  speed** (shown whenever it is above zero) and, under the QR, a one-line
  **hint of what to type** for the selected transport; while the SFTP tab is
  selected, the vertical badge on the left edge shows the **SHA256
  fingerprint of the SFTP host key** — the same string the SSH clients print
  on the first connection, so the pair can be compared on the spot.

All file servers are chrooted to the whole TF card, so a computer sees exactly
the files on the card — copy music to the player or pull recordings off it
without unplugging anything.

## Install

1. Copy the prepared package folder `app/build/tfcard/apps/fiio-disc-transmitter/`
   (built by `scripts/wsl_build.ps1` or `scripts/build_v273.sh`, see
   [GUIDE.md](GUIDE.md)) onto the TF card so that the card contains
   `/apps/fiio-disc-transmitter/app.json`.
2. On the player open the stock **File** browser, navigate to that folder and
   tap `app.json`. The app starts; the Wi-Fi helper connects the player to
   the network automatically (firmware 2.73 kills the network daemons when a
   third-party app launches — the app restores them itself).
3. Scan the QR code with your phone or open the shown `http://…` address on
   your computer. Both must be on the same LAN/Wi-Fi network.

## Using the share

| Task | How |
| --- | --- |
| Browse & download | Open `http://<player-ip>/` in a browser — port 80, nothing to type |
| Upload | Drag files onto the browser page (HTTP PUT), or `curl -T file.mp3 http://<ip>/` |
| FTP access | `ftp://<player-ip>:21/` — any username; the access password is required while it is enabled (the QR embeds it). FTP is switched off by default; turn it on in Connections if you need plain FTP |
| SFTP access | `sftp://<player-ip>:22/` — login `fiio` (any non-empty login is accepted), password is the access password. SFTP clients always ask for both, so the pair is **always** shown under the QR and embedded in its QR (even while the require-password switch is off), and the server refuses to start with an empty password. Compare the client's host-key prompt with the fingerprint badge on the left edge of the player screen — it reads left to right, top to bottom, starting with `SHA256:` just like the client prints it. If the player's own sshd occupies port 22, the server falls back to 2222 and the address row and QR show that port; connecting to 22 in that case reaches the firmware's sshd and shows *its* key, not ours |
| SMB access | `\\<player-ip>\fiio` — with the access password **off** it is guest access: open the share and leave the password field empty (any username works); with it **on**, type any username and the access password (the pair is shown under the QR). SMB is off by default |
| Speed | Shown on the player screen while a transfer is running |
| LAN discovery | mDNS announcement: the player appears as «FiiO Transmitter» (`fiio-transmitter.local`) in Bonjour apps and service browsers |

Uploads are written to a `.part` file first and renamed on completion, so a
reader never sees a half-written file. Directory traversal outside the card
root is refused (HTTP 403 / FTP 550).

If your OS refuses guest logons to SMB shares (the «Enable insecure guest
logons» policy, default off on Windows 11 24H2+), type any username and any
password while the access password is off: the server accepts them and the
session is not marked guest, so the share opens without any policy clash.

## Configuration

The settings drawer (swipe down from the top) mirrors the Podcasts app:
interface language (10 languages incl. CJK) and on-screen keyboard layouts;
the choice persists on the card. A **Connections** section switches each
transport on or off — HTTP server, SFTP, FTP and SMB as cards, and mDNS LAN
discovery as a thin vertical badge on the right edge (styled like the
Podcasts subscribe button), so every switch fits one screen.
HTTP, mDNS and SFTP are on by default; FTP and SMB are off by default; the
state persists on the card too. The **Access** section shows the PIN code
that HTTP, FTP and SMB require: it is generated on the first launch,
printed under the QR (which embeds the credentials), and can be replaced with
any 1–64 characters or switched off entirely. SFTP is the exception: it
always demands login and password (see the table above), so its pair stays
visible under the QR even while the switch is off, and the Access section
itself carries a one-line hint about that SFTP rule. There is no
Wi-Fi page anymore: when nothing is connected, tapping the Wi-Fi row simply
retries the connection; once connected, the same tap swaps the displayed
address between `fiio-transmitter.local` and the raw IP. Tapping the vertical
version number on the
right opens the **Updates** page: GitHub release check
(`Relorer/fiio-disc-transmitter`), release list and install with progress
(download → SHA-256 verify → replace the binary, keeping a backup).

Environment variables (all optional):

| Variable | Meaning | Default |
| --- | --- | --- |
| `TRANSMITTER_HTTP_PORT` | preferred HTTP port | `80` |
| `TRANSMITTER_FTP_PORT` | preferred FTP port | `21` |
| `TRANSMITTER_ROOT` | share root | whole TF card (`/tmp/sdcard`) |
| `TRANSMITTER_UPDATE_REPO` | GitHub repo polled for updates | `Relorer/fiio-disc-transmitter` |

CLI flags: `--touch`, `--root <path>`, `--http-port <n>`, `--ftp-port <n>`.

When a preferred port is busy the server falls back to the alternate one
(HTTP 8080, FTP 2121); the screen shows the port that actually bound.

## Screenshots

| ![Main screen with QR](preview/01-main-idle.png) | ![FTP selected via the carousel](preview/06-ftp-tab.png) |
| --- | --- |
| ![Settings drawer](preview/07-drawer.png) | ![Connections switches](preview/09-drawer-connections.png) |
| ![Access password](preview/10-drawer-access.png) | ![Updates page](preview/13-updates.png) |
| ![SMB tab: the pair while the password is on](preview/17-smb-tab.png) | ![SFTP tab: login and password always shown](preview/18-sftp-tab.png) |
| ![Web file browser](preview/web-01-listing.png) | ![Web multi-select](preview/web-03-selection.png) |

## Repository layout

- `app/src/` — C sources (LVGL 8.4 UI, HTTP/FTP servers, QR encoder, Wi-Fi
  helper port);
- `app/compat/v273/` — firmware startup shim (`disc_entry`/`disc_init`);
- `sdk/` — toolchain, LVGL/FreeType/lv_drivers sources and prebuilt
  nan2008 static libs (nested project, own history);
- `scripts/` — build, preview and test scripts;
- `preview/` — UI screenshots captured by the Windows preview.

Development, build and test instructions live in [GUIDE.md](GUIDE.md).