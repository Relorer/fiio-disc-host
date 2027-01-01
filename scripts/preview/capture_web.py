"""Screenshots of the web file browser into preview/ (web-*.png).

Compiles the native HTTP server, starts it in WSL against a fixture share
(the WSL process stays alive for the whole capture), then captures the
listing, a folder view and the selection state with headless Edge.

Usage:  python scripts/preview/capture_web.py   (Windows + WSL + Edge)
"""
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SHOTS = ROOT / "preview"
PORT = 18088
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")

W = 1000
H = 720

WS_SCRIPT = r"""set -eu
cd /mnt/c/soft/custom/fiio-disc-host
SHARE=/tmp/fiio-web-share
rm -rf "$SHARE"
mkdir -p "$SHARE/Music/Album One" "$SHARE/Music/Album Two" "$SHARE/Podcasts"
printf 'x' > "$SHARE/hello.txt"
head -c 5242880 /dev/urandom > "$SHARE/Music/track01.flac"
head -c 3145728 /dev/urandom > "$SHARE/Music/Album One/01 intro.mp3"
head -c 8388608 /dev/urandom > "$SHARE/Music/Album One/02 night drive.mp3"
head -c 2097152 /dev/urandom > "$SHARE/Music/Album Two/live set.m4a"
head -c 15728640 /dev/urandom > "$SHARE/Podcasts/episode 12.mp3"
head -c 4194304 /dev/urandom > "$SHARE/Music/clip.mp4"
python3 - <<'PYEOF'
import zlib, struct

def png(path, rgb):
    w = h = 96
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))

    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data +
                struct.pack(">I", zlib.crc32(kind + data)))

    body = (b"\x89PNG\r\n\x1a\n" +
            chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
    open(path, "wb").write(body)

share = "/tmp/fiio-web-share"
png(share + "/Music/track01.jpg", (245, 196, 0))
png(share + "/Music/clip.jpg", (138, 106, 0))
png(share + "/Music/Album One/folder.jpg", (47, 125, 50))
PYEOF
# Keep the access password off so the screenshots do not hit a 401 login.
mkdir -p /tmp/sdcard/apps/fiio-disc-host/data
printf 'http=1\nmdns=0\npin_on=0\n' > /tmp/sdcard/apps/fiio-disc-host/data/link_settings
gcc -O1 -g -w -pthread -D_GNU_SOURCE -I app/src -I scripts/tests \
    scripts/tests/test_servers.c scripts/tests/soundcloud_mock_transport.c \
    app/src/http_server.c app/src/ws_server.c \
    app/src/pathutil.c app/src/transfer_stats.c app/src/power_manager.c \
    app/src/link_settings.c app/src/manifest_cache.c \
    app/src/book_inflate.c app/src/book_archive.c app/src/book_meta.c \
    app/src/books.c app/src/json_util.c app/src/stock_db.c app/src/podcast_dl.c \
    app/src/soundcloud_http.c app/src/soundcloud_api.c \
    app/src/soundcloud_hls.c app/src/soundcloud_session.c \
    -ldl -lm -o /tmp/fiio-web-server
exec /tmp/fiio-web-server "$SHARE" PORTNUM
""".replace("PORTNUM", str(PORT))

SCRIPT = ROOT / "build/web_server_start.sh"


def wsl_path(win_path):
    p = win_path.as_posix()
    return "/mnt/" + p[0].lower() + p[2:].replace(":", "")


def shot(url, name):
    out = SHOTS / name
    subprocess.check_call([
        str(EDGE), "--headless=new", "--disable-gpu", "--no-first-run",
        "--hide-scrollbars", f"--window-size={W},{H}",
        f"--user-data-dir={ROOT / 'build/edge-tmp'}",
        f"--screenshot={out}", "--virtual-time-budget=2500", url,
    ])
    print(out)


def main():
    if not EDGE.exists():
        raise SystemExit(f"Edge not found at {EDGE}")
    SHOTS.mkdir(parents=True, exist_ok=True)

    SCRIPT.parent.mkdir(parents=True, exist_ok=True)
    SCRIPT.write_text(WS_SCRIPT, newline="\n")

    server = subprocess.Popen(
        ["wsl", "-d", "Ubuntu-24.04", "--", "bash", wsl_path(SCRIPT)],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        # Wait for the server's READY line (compile takes a moment).
        deadline = time.time() + 60
        while time.time() < deadline:
            line = server.stdout.readline()
            if not line:
                break
            if "READY" in line:
                break
        else:
            raise SystemExit("WSL server did not report READY")
        # Windows cannot reach the WSL loopback (localhost forwarding is
        # off here), but the WSL NAT address works.
        ip = subprocess.run(["wsl", "-d", "Ubuntu-24.04", "--", "hostname", "-I"],
                            capture_output=True, text=True).stdout.split()[0]
        base = f"http://{ip}:{PORT}"
        time.sleep(0.3)
        shot(base + "/files/", "web-01-listing.png")
        shot(base + "/files/Music/", "web-02-folder.png")
        shot(base + "/files/#sel=all", "web-03-selection.png")
        shot(base + "/files/Music/#view=grid", "web-04-grid.png")
    finally:
        server.kill()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())