# Developer guide

Everything here assumes the workspace root is
`C:\soft\custom\fiio-disc-transmitter` on Windows with **WSL2 Ubuntu-24.04**
installed. The MIPS toolchain in `sdk/toolchain` is a Linux binary, so all
firmware builds run inside WSL; the UI preview and the QR/server host tests
run on either side.

## Build the firmware 2.73 package

Two build flavours, same sources:

1. **Toolchain sysroot** (fast iteration):

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\wsl_build.ps1
   ```

   Copies `sdk/ app/ scripts/` into `~/fiio-disc-transmitter` inside WSL and
   runs `scripts/build_wsl.sh` there (Linux-native filesystem — the MIPS
   toolchain is slow over `/mnt/c`). The package lands in
   `app/build/tfcard/apps/fiio-disc-transmitter/` on the Windows side.

2. **Firmware sysroot** (release flow, mirrors the fiio-disc-podcasts
   releases): `scripts/build_v273.sh` compiles with the `n8` compiler
   (NaN2008, glibc 2.28) from the shared dependency snapshot
   `~/fiio-disc-podcasts-deps` (`n8/`, `v273/`, `target/`) and links only
   the firmware's own shared libraries. Override locations with
   `FIO_DISC_TRANSMITTER_DEPS` / `FIO_DISC_TRANSMITTER_SDK` /
   `FIO_DISC_TRANSMITTER_BUILD_DIR`.

Both produce `app/build/tfcard/apps/fiio-disc-transmitter/` containing
`fiio-disc-transmitter`, `libdisc_hw.so.1`, `libtinyalsa.so.1`, `app.json`,
`icon.png`, `disc-demo.sh` and licence texts. `make verify` checks the ELF
(MIPS o32, NaN2008, interpreter `/lib/ld-linux-mipsn8.so.1`, GLIBC ≤ 2.28,
`RPATH=$ORIGIN`).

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
| `app/src/ui.c` | main screen: QR card, per-transport credential hint under the QR, SFTP fingerprint badge on the left edge (SFTP tab only), links, speed row, Wi-Fi row, exit dialog |
| `app/src/http_server.c` | HTTP/1.1 server: GET/HEAD/PUT/DELETE/MKCOL/OPTIONS, Range, drag-&-drop upload page |
| `app/src/ftp_server.c` | FTP server: PASV/PORT, LIST/NLST/MLSD, RETR/STOR, SIZE/MDTM, MKD/RMD/DELE, RNFR/RNTO (off by default) |
| `app/src/smb_server.c` | SMB 2.0.2 server (port 445, off by default): negotiate, session setup (NTLM), tree connect, create/read/write/query/set, delete/rename |
| `app/src/sftp_server.c` | SFTP server (port 22): own SSH-2 transport (curve25519 + ed25519 + aes128-ctr + hmac-sha2-256, libcrypto via `dlopen`) with the SFTP v3 subsystem; password authentication always on (the access secret is the password, empty secret refuses to start) and the SHA256 host key fingerprint exposed for the left-edge badge |
| `app/src/servers.c` | start/stop bundle with port fallbacks and per-server runtime switches (SMB and SFTP keep their fixed ports) |
| `app/src/link_settings.c` | persisted on/off switches for HTTP, FTP, mDNS, SMB and SFTP (settings drawer; HTTP, mDNS and SFTP on by default) |
| `app/src/transfer_stats.c` | mutex-guarded byte counters for the live speed |
| `app/src/qr.c` | own QR encoder (byte mode, ECC M, versions 1–10, 8 masks) |
| `app/src/pathutil.c` | chroot-safe path resolution (`..` clamp + realpath) |
| `app/src/net_info.c` | WLAN IPv4 discovery (`getifaddrs`, prefers wlan0) |
| `app/src/radio_ui.c`, `disc-demo.sh` | Wi-Fi helper port (firmware 2.73) |
| `app/src/localization.c`, `text_keyboard.c` | 10-language UI + per-language keyboard layouts (podcasts port) |
| `app/src/updates_backend.c` | GitHub releases check/install backend (libcurl on device, demo releases otherwise) |
| `app/src/mdns.c` | minimal mDNS responder: the player shows up on the LAN as «FiiO Transmitter» (`_http._tcp`, `fiio-transmitter.local`) |
| `app/compat/v273/` | firmware startup shim |
| `scripts/preview/` | Windows LVGL preview (stub display + hooks) |
| `scripts/tests/` | QR and server host tests |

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
- **HTTP/FTP servers (host, x86_64):** `bash scripts/tests/run_server_tests.sh`
  (WSL) compiles the servers natively, starts them against a temporary
  share and exercises them with `curl` and `python3 ftplib` (listing, GET,
  Range/416, PUT, DELETE, MKCOL, traversal blocking, bare LIST/NLST after
  CWD — the Windows Explorer pattern; FTP login/LIST/RETR/STOR/SIZE/MDTM/
  MKD/RMD/DELE/rename/MLSD). A second phase restarts the server with the
  access PIN on and checks HTTP Basic (401 vs 200) and FTP password
  rejection. The scripts pre-write `pin_on=0` to
  `/tmp/sdcard/apps/fiio-disc-transmitter/data/link_settings` so the main
  phase runs unauthenticated.
- **SMB server (host, x86_64):** `bash scripts/tests/run_smb_tests.sh` (WSL)
  compiles `smb_server.c` into a host harness (`scripts/tests/test_smb.c`) and
  drives it with `smbclient -m SMB2` — tree connect, `ls`, get, put, mkdir,
  delete, plus the PIN phases (password logon accepted, wrong password
  rejected) and the guest-flag checks (an anonymous probe completes as guest
  while the password is off and is rejected while on; a session that answers
  with NTLM is not flagged guest).
  `scripts/tests/run_smb_client_manual.sh` is the same flow as a
  readable checklist with per-step `ok`/`FAIL` output.
- **SFTP server (host, x86_64):** `bash scripts/tests/run_sftp_tests.sh` (WSL)
  builds `scripts/tests/test_sftp.c` + `sftp_server.c` and drives them with the
  real OpenSSH clients: `sftp` for `pwd`/`ls`/`ls -l`/`cd`, download, upload, a
  1 MiB round trip (packet windowing), `mkdir`/`rename`/`rm`/`rmdir`, `chmod`
  and path-traversal containment; `scp` (whose backend is the SFTP subsystem)
  for upload, download and a recursive upload into a missing target — that one
  covers the `exit-status` channel request and `REALPATH` of a not-yet-existing
  path. A first phase cross-checks the fingerprint badge string against
  `ssh-keyscan` output hashed with SHA-256 — byte-identical to what the
  clients print. Then the auth phases: password authentication is always on,
  so anonymous and wrong passwords are rejected even with the PIN switch off,
  and the correct PIN is accepted once it is on. The server needs `libcrypto`
  (`libcrypto.so.3` on the host, `libcrypto.so.1.1` on the player), which it
  loads with `dlopen`.
- **ZIP download:** `bash scripts/tests/run_zip_tests.sh` (WSL) checks the
  `/__zip?p=...` endpoint the web page's multi-select Download uses: single
  file, recursive folder, multi-select and traversal containment (validated
  with Python's `zipfile`).
- **Web page screenshots:** `python scripts/preview/capture_web.py` starts
  the native server in WSL against a fixture share and saves `preview/web-*.png`
  (listing, folder, selection, grid states) via headless Edge.
- **mDNS:** `bash scripts/tests/run_mdns_test.sh` (WSL) runs the responder
  with a fake address and validates the multicast PTR answer (instance name,
  SRV port, A record) with a raw DNS query.
- **Update JSON parser:** `bash scripts/tests/run_updates_parser_tests.sh`
  (WSL, ASan) regression suite for the versions-page crash class (array
  children allocation, escapes at the end of strings, malformed input).
- **Update live check (optional):** `bash scripts/tests/run_updates_harness.sh`
  (WSL, needs `libcurl4-openssl-dev`) drives the real backend against GitHub
  releases under ASan.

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

1. Put the package folder on the TF card under `/apps/fiio-disc-transmitter/`.
2. Tap `app.json` in the stock File browser.
3. Connect the phone/computer to the same Wi-Fi, scan the QR or open the
   shown address; copy a file both ways and watch the speed row.

Long-press the exit key (or the back gesture) confirms the exit dialog; the
servers are stopped and the Wi-Fi helper is restored before the process
ends.