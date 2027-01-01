# Developer guide

Everything here assumes the workspace root is
`C:\soft\custom\fiio-disc-host` on Windows with **WSL2 Ubuntu-24.04**
installed. The MIPS toolchain in `sdk/toolchain` is a Linux binary, so all
firmware builds run inside WSL; the UI preview and the QR/server host tests
run on either side.

## Build the firmware 2.73 package

Both build flavours use GNU Make 4.3 or later and run Node.js and npm in
the Linux build environment to generate the app icon.

Two build flavours, same sources:

1. **Toolchain sysroot** (fast iteration):

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\wsl_build.ps1
   ```

   Copies `sdk/ app/ scripts/` into `~/fiio-disc-host` inside WSL and
   runs `scripts/build_wsl.sh` there (Linux-native filesystem — the MIPS
   toolchain is slow over `/mnt/c`). The package lands in
   `app/build/tfcard/apps/fiio-disc-host/` on the Windows side.

2. **Firmware sysroot** (release flow, mirrors the fiio-disc-podcasts
   releases): `scripts/build_v273.sh` compiles with the `n8` compiler
   (NaN2008, glibc 2.28) from the shared dependency snapshot
   `~/fiio-disc-podcasts-deps` (`n8/`, `v273/`, `target/`) and links only
   the firmware's own shared libraries. Override locations with
   `FIO_DISC_HOST_DEPS` / `FIO_DISC_HOST_SDK` /
   `FIO_DISC_HOST_BUILD_DIR`.

Both produce `app/build/tfcard/apps/fiio-disc-host/` containing
`fiio-disc-host`, `libdisc_hw.so.1`, `libtinyalsa.so.1`, `app.json`,
`icon.svg`, `icon.png`, `disc-demo.sh`, the built web UI under `web/` (from
`webapp/dist` — `npm ci && npm run build` inside `webapp/` first) and
licence texts. `make verify` checks the ELF (MIPS o32, NaN2008, interpreter
`/lib/ld-linux-mipsn8.so.1`, GLIBC ≤ 2.28, `RPATH=$ORIGIN`).

Only the firmware-sysroot build (2) links libcurl and defines
`UPDATES_HAVE_CURL`, so only that build has an **Updates** page that really
polls GitHub and installs: the WSL build has no libcurl and its update backend
runs in demo mode with fake releases (good for laying out the screen, not
something to put on a card). GitHub Actions always builds (2).

### Firmware 2.73 gotchas

- The binary is linked `-nostdlib` with the compat objects
  `app/compat/v273/entry.S` + `init.c` (`disc_entry`/`disc_init`); the
  Debian sysroot crt/libgcc are legacy ABI and cannot mix with nan2008
  objects.
- LVGL and FreeType are vendored as nan2008 static libs
  (`sdk/third_party/*/lib/*-nan2008.a`), built from the dependency
  snapshot.
- 64-bit atomics are unavailable on MIPS o32, so the transfer counters use
  a mutex-guarded `uint64` (`transfer_stats.c`) instead.
- Firmware 2.73 kills `wpa_supplicant`/`udhcpc` when a third-party app
  launches. `radio_ui.c` + `disc-demo.sh` (Wi-Fi-only port of the podcasts
  helper) restart them; `radio_ui_restore_wifi()` runs at launch and the
  Wi-Fi row on the screen opens the system panel.
- `make` does not track flag changes — run `make clean` after editing the
  Makefile.

## Source layout

| Path | Purpose |
| --- | --- |
| `app/src/main.c` | fbdev/evdev/touch bootstrap, servers before `lv_init` |
| `app/src/ui.c` | main screen: QR card, credential hint under the QR, links, speed row, Wi-Fi row, exit dialog |
| `app/src/http_server.c` | HTTP/1.1 server: the web UI at the root (`/api/manifest` card listing included, the SPA shell stamped `X-Fio-Disc-Host: 1` for the card-mode gate), the Books API `/api/books` and OPDS 1.2 `/opds/` routes, the classic browser + GET/HEAD/PUT/DELETE/MKCOL/OPTIONS under `/files`, Range, drag-&-drop upload page |
| `app/src/books.c`, `book_meta.c`, `book_archive.c`, `book_inflate.c` | Player-side shared book catalog: bounded EPUB/FB2 metadata and cover extraction, atomic grouping/edit persistence (`<share>/.fiio-disc-host/books.json`), Books API and OPDS 1.2 feeds; original files stay untouched and no converter runs |
| `app/src/ws_server.c` | minimal RFC6455 gateway socket (`/api/websocket`): answers the Disc Player connect handshake (`a599`/`a501`/`a102`/`a202`), one owner at a time |
| `app/src/servers.c` | start/stop bundle with the HTTP port fallback (80 → 8080) and a runtime switch |
| `app/src/link_settings.c` | persisted on/off switches for HTTP and mDNS (settings drawer; both on by default) |
| `app/src/transfer_stats.c` | mutex-guarded byte counters for the live speed |
| `app/src/qr.c` | own QR encoder (byte mode, ECC M, versions 1–10, 8 masks) |
| `app/src/pathutil.c` | chroot-safe path resolution (`..` clamp + realpath) |
| `app/src/net_info.c` | WLAN IPv4 discovery (`getifaddrs`, prefers wlan0) |
| `app/src/radio_ui.c`, `disc-demo.sh` | Wi-Fi helper port (firmware 2.73) |
| `app/src/localization.c`, `text_keyboard.c` | 10-language UI + per-language keyboard layouts (podcasts port) |
| `app/src/updates_backend.c` | GitHub releases check/install backend (libcurl on device, demo releases otherwise) |
| `app/src/web_bundle.c` | strict ustar reader that unpacks a release's web UI over `web/` (folder swap + rollback) |
| `app/src/mdns.c` | minimal mDNS responder: the player shows up on the LAN as «FiiO Host» (`_http._tcp`, `fiio-host.local`) |
| `app/compat/v273/` | firmware startup shim |
| `app/icon.svg` → `app/build/icon.png` | the build applies each theme to the source SVG, renders the matching 160×160 PNG with resvg, and embeds both files in the Host binary |
| `webapp/` | vendored Disc Player SPA + page-local card-mode transport (see `webapp/AGENTS.md`, `webapp/VENDORED.md`) |
| `scripts/preview/` | Windows LVGL preview (stub display + hooks) |
| `scripts/tests/` | QR and server host tests |
| `docs/` | `gateway-contract.md` (the API the UI expects), `cardmode-spec.md` (firmware vs browser split) |

## Tests

- **Syntax gate:** `bash scripts/check_sources.sh` (WSL) — compiles every
  `app/src/*.c` with `-Wall -Wextra -Werror`.
- **QR encoder:** compare against the `python-qrcode` reference:

  ```powershell
  C:\msys64\ucrt64\bin\gcc.exe -O2 -Wall -Wextra -Werror -DQR_TEST_HOOKS -I app/src scripts/tests/test_qr.c app/src/qr.c -o build/test_qr.exe
  python scripts\tests\compare_qr.py build\test_qr.exe
  ```

  Checks version, interleaved codeword stream, mask choice and the full
  matrix for 16 payloads + the over-capacity rejection.
- **HTTP server + gateway socket (host, x86_64):** `bash scripts/tests/run_server_tests.sh`
  (WSL) compiles the servers natively, starts them against a temporary
  share plus a fake `web/` root and exercises them with `curl` and
  `python3`: the SPA served at `/`, static assets, `/files` listing (dot
  files hidden), Range/416, PUT, DELETE, MKCOL, traversal blocking, the
  `/api/manifest` JSON (shape, dot-file skip, flags) and the WebSocket
  connect handshake (RFC6455 accept vector, the `0599/0501/0105/0202`
  records, multiple concurrent pages). It also renames a new `web/` folder
  over the running server - the swap an in-app update performs - and checks
  the new build is served without a restart and the old build's extra file is
  gone. A second phase restarts the server
  with the access PIN on and checks HTTP Basic (401 vs 200) on the listing
  and the manifest — the gateway socket stays upgradeable, it exposes no
  card data. The scripts pre-write `pin_on=0` to
  `/tmp/sdcard/apps/fiio-disc-host/data/link_settings` so the main
  phase runs unauthenticated.
- **ZIP download:** `bash scripts/tests/run_zip_tests.sh` (WSL) checks the
  `/__zip?p=...` endpoint the web page's multi-select Download uses: single
  file, recursive folder, multi-select and traversal containment (validated
  with Python's `zipfile`).
- **Books and OPDS:** `bash scripts/tests/run_books_tests.sh` (WSL/Linux)
  builds the native server and runs `scripts/tests/test_books.py`: fictional
  EPUB (deflate ZIP), FB2 (UTF-8 and windows-1251), malformed/missing-art
  fixtures, two formats under one book, separate editions, Cyrillic and XML
  punctuation, catalog/cover/download byte checks, OPDS navigation/authors/
  series/pagination parsed with an XML client, metadata edits, attach/detach,
  restart persistence, rescans, empty collection, custom port, Basic-auth
  checks and traversal/unknown-ID refusals. On macOS run it inside a Linux
  container because `http_server.c` uses Linux `sendfile`/`accept4`. A real
  browser flow against the native Host server is possible by copying
  `webapp/dist` to `WEB_ROOT` and opening `/#/books`.
- **Web page screenshots:** `python scripts/preview/capture_web.py` starts
  the native server in WSL against a fixture share and saves `preview/web-*.png`
  (listing, folder, selection, grid states) via headless Edge.
- **mDNS:** `bash scripts/tests/run_mdns_test.sh` (WSL) runs the responder
  with a fake address and validates the multicast PTR answer (instance name,
  SRV port, A record) with a raw DNS query.
- **Update JSON parser:** `bash scripts/tests/run_updates_parser_tests.sh`
  (WSL, ASan) regression suite for the versions-page crash class (array
  children allocation, escapes at the end of strings, malformed input).
- **Web bundle unpacker:** `bash scripts/tests/run_web_bundle_tests.sh`
  (WSL, ASan) feeds `web_bundle.c` real `tar` output (ustar and pax) plus
  handcrafted archives: the `web/` folder swap, backup and rollback, and the
  refusals - `..` and absolute names, dot parts, symlink and device entries,
  a missing `index.html`, a header whose checksum does not add up, a member
  cut short, an oversized member, a member flood.
- **Update live check (optional):** `bash scripts/tests/run_updates_harness.sh`
  (WSL, needs `libcurl4-openssl-dev`) drives the real backend against GitHub
  releases under ASan. `bash scripts/tests/run_updates_install_harness.sh`
  goes all the way and installs the newest release into a temporary card
  image and checks the binary replacement and web bundle swap against the
  real release assets.

## Books and OPDS

Copy EPUB, FB2 or PDF files into the book folders configured in
**Settings → Media & folders → Book folders** (default `/Books`; stored as
`settings.bookFolders` in the share's `.fiio-disc-host/state.json`, or
defaulted to `/Books` when absent). The player owns the catalog, scans on
startup and after share changes, and exposes:

- **Web:** Media → Books (`/#/books`) lists covers, authors, series, formats
  and sizes; search matches title/author/series; details show exact file
  sizes, downloads, metadata editing and attach/detach variant management.
  The copyable OPDS address uses `window.location.origin` (so a custom HTTP
  port is kept): `http://<player>:<port>/opds/`.
- **E-readers:** OPDS 1.2 at `/opds/` in HTTP mode with `All books`, `Authors`
  and `Series` navigation, paginated acquisition feeds, stable entry IDs,
  timestamps, available cover links and one acquisition link per format. It
  reuses the Host HTTP Basic password (`pin` username) and selected HTTP
  share; OPDS routes are read-only.
- **Persistence:** edits and manual grouping live atomically in
  `<share>/.fiio-disc-host/books.json`, scoped to the share; original book
  files are never changed. Missing files are omitted and downloads resolve
  only IDs in the authorized catalog.
- **Limits:** one scan indexes at most 1000 book files (`BOOKS_MAX_FILES`);
  when more are found the catalog response sets `truncated: true` and the
  Books section shows a notice that additional books are missing from the web
  list and OPDS catalog. The scanner also bounds directory depth, visited
  entries, metadata size and cover size.
- **Conversion:** not part of this iteration; a future converter can register
  its output as another variant through the contract after a successful
  write.

The acceptance plan is [docs/books-and-opds.md](docs/books-and-opds.md); the
Host API/OPDS contract is in
[docs/gateway-contract.md](docs/gateway-contract.md) §11.

## Releases and in-app updates

`.github/workflows/build.yml` runs on pull requests and pushes to `main` (and
on `v*` tags): it restores the build environment from this repository's
`build-deps-v1` release (`scripts/ci/restore_env.sh`, checked against
`ci/SHA256SUMS`), runs the web UI checks (`npm run check`) and browser tests
(`npm run e2e` against the mock gateway), runs the C tests listed above,
builds the package with `APP_VERSION` taken from the release tag, and
uploads the build artifact. Pull requests publish nothing.

On a push to `main` (a merged pull request), the same workflow prints the
next patch tag with `scripts/ci/next_version_tag.sh`, builds the package with
that version, pushes the tag and publishes the GitHub Release with
`scripts/ci/tag_and_release.sh`. Re-running the workflow reuses an existing
tag on the same commit and refreshes the release assets. Pushing a `vX.Y.Z`
tag by hand still builds and releases that exact tag. Each release has four
assets:

| Asset | What it is |
| --- | --- |
| `fiio-disc-host.zip` | the whole package for the TF card |
| `fiio-disc-host-fw273-v1.bin` | the bare binary the device installs |
| `fiio-disc-host-web.tar` | the package's `web/` folder as a ustar archive |
| `fiio-disc-host-transfer-fw273-v1.bin` | the BitTorrent worker the device installs |

Publishing a release is therefore: bump nothing by hand (the tag name becomes
`APP_VERSION`). Merge a pull request into `main` and the next patch tag
(`v0.8.57` -> `v0.8.58`) is tagged and released automatically. To release an
explicit version instead, push the tag yourself:
`git tag v0.2.0 && git push origin v0.2.0`.

When a pull request is merged, issues referenced in its description with a
closing keyword (`Closes #N`, `Fixes #N`, `Resolves #N`) are closed by
GitHub and, as a safety net, by `.github/workflows/close-linked-issues.yml`.

The **Updates** page on the player polls `Relorer/fiio-disc-host`
(`HOST_UPDATE_REPO` or `data/update-source` override), and a release becomes
installable when it is newer and its binary asset carries a GitHub SHA-256
digest. Installing then, in order:

1. download the binary to `fiio-disc-host.part`, check the size and digest,
   `chmod 0755`;
2. if the release ships `fiio-disc-host-web.tar`: download it, check the size
   and digest, unpack it into `web.new` with the strict reader
   (`app/src/web_bundle.c`), then swap folders - `web` becomes `web.old` and
   `web.new` takes its place. The HTTP server opens the folder per request,
   so open browser pages only need a reload;
3. rename the verified part file over the running binary, keeping
   `fiio-disc-host.bak`;
4. drop the `web.old` backup;
5. if the release ships a transfer worker, download and install it.

A broken archive stops the update before the binary changes, and a failed
binary rename puts the old `web` folder back, so the app is never left with a
new server and an old interface. After the update, the page says «Close and
reopen Host». On restart, the new binary applies its bundled SVG and PNG for
the saved theme next to `app.json`. The card's file browser reads `icon.png`.

Everything else in the package (`libdisc_hw.so.1`, `libtinyalsa.so.1`,
`app.json`, `disc-demo.sh`, the licenses) follows the firmware ABI and the app
identity, so it does not travel per release: a release that changes one of
those has to be installed from `fiio-disc-host.zip` by hand.

## Windows LVGL preview

`preview.ps1` builds the real UI against a stub display (no servers, no
player storage) and shows it in a 360×360 window with zoom and PNG capture
(F12). Requires MSYS2 UCRT64 gcc (`C:\msys64\ucrt64`) and Pillow.
`python scripts/preview/capture.py` saves headless screenshots of every
state (idle, live speed, servers down, no Wi-Fi) to `preview/`.
Hooks: `preview_set_ip`, `preview_set_servers`, `preview_push_speed`,
`preview_drawer(open, view)`, `preview_updates(open, release)` (declare
`argtypes` in ctypes — plain `str` args get passed as `wchar_t*`). The
preview builds without libcurl, so the updates page runs on the demo backend
with fake releases. The device build (`build_v273.sh`) defines
`UPDATES_HAVE_CURL`, links the firmware `libcurl.so.4` (same set as the
podcasts backend) and ships `/etc/ssl/certs/ca-certificates.crt` into the
package for TLS.

## Check on the player

1. Put the package folder on the TF card under `/apps/fiio-disc-host/`.
2. Tap `app.json` in the stock File browser.
3. Connect the phone/computer to the same Wi-Fi, scan the QR or open the
   shown address; copy a file both ways and watch the speed row.

Long-press the exit key (or the back gesture) confirms the exit dialog; the
servers are stopped and the Wi-Fi helper is restored before the process
ends.
