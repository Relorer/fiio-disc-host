#!/usr/bin/env bash
# Host harness: exercise the real update backend's install path against GitHub
# on ext4 - download, SHA-256 verify, chmod, backup and rename of the binary,
# plus the release's web bundle: download, verify, unpack and folder swap.
set -eu
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

tmp=$(mktemp -d)
SERVER_PID=""
cleanup() {
    if [ -n "${SERVER_PID:-}" ]; then
        kill "$SERVER_PID" 2>/dev/null || true
        wait "$SERVER_PID" 2>/dev/null || true
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT
cp app/src/{app.h,json_util.h,updates_backend.c,updates_backend.h,localization.h,localization_strings.inc} "$tmp/"
cp app/src/{web_bundle.c,web_bundle.h,thread_label.h,power_manager.h} "$tmp/"
sed "s|/tmp/sdcard|$tmp/card|;s/^#define APP_VERSION .*/#define APP_VERSION \"0.0.0\"/" \
    "$tmp/app.h" > "$tmp/app.h.new"
mv "$tmp/app.h.new" "$tmp/app.h"
target="$tmp/card/apps/fiio-disc-host/fiio-disc-host"
web="$tmp/card/apps/fiio-disc-host/web"
icon="$tmp/card/apps/fiio-disc-host/icon.png"
mkdir -p "$(dirname "$target")" "$web"
echo original > "$target"
echo before-update > "$web/keep.txt"
printf 'the icon that came off the zip\n' > "$icon"
BIN="$tmp/test"
gcc -O2 -g -Wall -Wextra -I "$tmp" -I "$ROOT_DIR/app/src" -DUPDATES_HAVE_CURL \
    -x c - "app/src/json_util.c" "$tmp/updates_backend.c" "$tmp/web_bundle.c" -o "$BIN" -lcurl -pthread -ldl <<'CEOF'
#include "updates_backend.h"
#include <stdio.h>
#include <unistd.h>

static void wait_idle(void)
{
    for (int i = 0; i < 240 && updates_backend()->busy; ++i)
        usleep(250 * 1000);
}

int main(void)
{
    updates_backend_check();
    wait_idle();
    const updates_t *u = updates_backend();
    printf("check: busy=%d status=%s count=%d\n", u->busy,
           u->status ? u->status : "(null)", u->count);
    int pick = -1;
    for (int i = 0; i < u->count; ++i)
        if (u->items[i].available) {
            pick = i;
            break;
        }
    if (pick < 0) {
        printf("no available release\n");
        return 1;
    }
    printf("release: %s binary=%u web=%u\n", u->items[pick].tag,
           u->items[pick].size, u->items[pick].web_size);
    updates_backend_install(pick);
    wait_idle();
    u = updates_backend();
    printf("install: installed=%d status=%s\n", u->installed,
           u->status ? u->status : "(null)");
    return u->installed ? 0 : 2;
}
CEOF
report="$tmp/report.txt"
"$BIN" > "$report"
cat "$report"
test -x "$target"
test "$(cat "$target.bak")" = original
test ! -e "$target.part"
test ! -e "$tmp/card/apps/fiio-disc-host/web-bundle.tar.part"
# The web folder the update installed: the release's own shell, and nothing
# left of the previous folder beyond the backup the update prunes on success.
test -s "$web/index.html"
grep -q 'type="module"' "$web/index.html"
test ! -e "$web/keep.txt"
test ! -e "$web.old"
test ! -e "$web.new"
# The new app applies its icon after restart. The installer leaves artwork
# on the card alone, including when a legacy release lists a PNG asset.
test ! -e "$icon.part"
test "$(cat "$icon")" = 'the icon that came off the zip'
echo "update harness: binary and web bundle installed"

# ------------------------------------------------------------------
# Wave model package download: success, truncation, extra bytes,
# low card space, wrong digest and slow-link timeout. The live
# installed tree (v1) must never be touched and every refusal must
# remove the private .part from the card.
# ------------------------------------------------------------------
fixtures="$tmp/fixtures"
mkdir -p "$fixtures"
python3 - "$fixtures" <<'PY'
import hashlib
import os
import sys

out = sys.argv[1]
ok = bytes((i * 37 + 11) & 0xff for i in range(50000))
wrong = bytearray(ok)
wrong[-1] ^= 1
good_digest = "sha256:" + hashlib.sha256(ok).hexdigest()
wrong_digest = "sha256:" + hashlib.sha256(wrong).hexdigest()
with open(os.path.join(out, "ok.tar"), "wb") as handle:
    handle.write(ok)
with open(os.path.join(out, "meta"), "w") as handle:
    handle.write("%d\n%s\n%s\n" % (len(ok), good_digest, wrong_digest))
PY
size=$(sed -n '1p' "$fixtures/meta")
digest=$(sed -n '2p' "$fixtures/meta")
wrong_digest=$(sed -n '3p' "$fixtures/meta")

models="$tmp/card/apps/fiio-disc-host/models/wave-classifiers/v1"
mkdir -p "$models/runtime"
printf 'v1 manifest\n' > "$models/manifest.json"
printf 'v1 weights\n' > "$models/runtime/weights.onnx"

cat > "$tmp/models_server.py" <<'PY'
import http.server
import os
import socket
import socketserver
import sys
import time

root, port_file = sys.argv[1], sys.argv[2]
ok = open(os.path.join(root, "ok.tar"), "rb").read()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/ok.tar":
            self.send_response(200)
            self.send_header("Content-Length", str(len(ok)))
            self.end_headers()
            self.wfile.write(ok)
        elif path == "/cut.tar":
            self.send_response(200)
            self.send_header("Content-Length", str(len(ok)))
            self.end_headers()
            self.wfile.write(ok[: len(ok) // 2])
            self.wfile.flush()
            self.close_connection = True
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        elif path == "/extra.tar":
            # No Content-Length: curl streams to EOF and the write callback
            # must reject the bytes beyond the manifest size.
            self.send_response(200)
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(ok + b"EXTRA-BYTES")
            self.close_connection = True
        elif path == "/stall.tar":
            self.send_response(200)
            self.send_header("Content-Length", str(len(ok)))
            self.end_headers()
            self.wfile.write(ok[:1])
            self.wfile.flush()
            time.sleep(4.0)
            self.close_connection = True
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


server = Server(("127.0.0.1", 0), Handler)
with open(port_file, "w") as handle:
    handle.write(str(server.server_address[1]))
server.serve_forever()
PY
python3 "$tmp/models_server.py" "$fixtures" "$tmp/models_port" > "$tmp/models_server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 100); do
    [ -s "$tmp/models_port" ] && break
    sleep 0.05
done
port=$(cat "$tmp/models_port")
test -n "$port"

MODEL_BIN="$tmp/models_test"
gcc -O2 -g -Wall -Wextra -Werror -I "$tmp" -I "$ROOT_DIR/app/src" \
    -DUPDATES_HAVE_CURL -DUPDATES_TEST_HOOKS -DAPP_UPDATE_MODELS_LOW_SPEED_TIME=1L \
    -x c - "app/src/json_util.c" "$tmp/web_bundle.c" -o "$MODEL_BIN" -lcurl -pthread -ldl <<'CEOF'
#include "updates_backend.c"

#include <stdio.h>

#define V1_MANIFEST APP_TF_ROOT "/apps/fiio-disc-host/models/wave-classifiers/v1/manifest.json"
#define V1_WEIGHTS APP_TF_ROOT "/apps/fiio-disc-host/models/wave-classifiers/v1/runtime/weights.onnx"

static int failures;

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok)
        ++failures;
}

static bool path_exists(const char *path)
{
    return access(path, F_OK) == 0;
}

static bool file_is(const char *path, const char *want)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return false;
    char buffer[128];
    size_t n = fread(buffer, 1, sizeof(buffer) - 1, file);
    fclose(file);
    buffer[n] = '\0';
    return !strcmp(buffer, want);
}

static bool files_equal(const char *a, const char *b)
{
    FILE *fa = fopen(a, "rb");
    FILE *fb = fopen(b, "rb");
    if (!fa || !fb) {
        if (fa)
            fclose(fa);
        if (fb)
            fclose(fb);
        return false;
    }
    char ba[4096], bb[4096];
    bool same = true;
    for (;;) {
        size_t na = fread(ba, 1, sizeof(ba), fa);
        size_t nb = fread(bb, 1, sizeof(bb), fb);
        if (na != nb || memcmp(ba, bb, na) != 0) {
            same = false;
            break;
        }
        if (na == 0)
            break;
    }
    fclose(fa);
    fclose(fb);
    return same;
}

static bool v1_intact(void)
{
    return file_is(V1_MANIFEST, "v1 manifest\n") &&
           file_is(V1_WEIGHTS, "v1 weights\n");
}

static void seed_stale_part(void)
{
    mkdir(APP_UPDATE_MODELS_PRIVATE_DIR, 0755);
    FILE *file = fopen(APP_UPDATE_MODELS_PART, "wb");
    if (file) {
        fputs("stale", file);
        fclose(file);
    }
}

static void make_url(char *out, size_t out_size, const char *base, const char *path)
{
    snprintf(out, out_size, "%s/%s", base, path);
}

int main(int argc, char **argv)
{
    if (argc != 6) {
        fprintf(stderr, "usage: %s base_url size digest wrong_digest ok_file\n", argv[0]);
        return 2;
    }
    const char *base = argv[1];
    unsigned size = (unsigned)strtoul(argv[2], NULL, 10);
    const char *digest = argv[3];
    const char *wrong_digest = argv[4];
    const char *ok_file = argv[5];
    char url[512];
    int percent = -1;

    expect(models_space_needed(1173037127u) ==
               2ull * 1173037127ull + APP_UPDATE_MODELS_RESERVE,
           "64-bit space estimate for the full package");
    expect(models_space_needed(UINT64_MAX) == UINT64_MAX,
           "space estimate saturates instead of wrapping");

    make_url(url, sizeof(url), base, "ok.tar");
    bool ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(ok, "model package downloaded and verified");
    expect(path_exists(APP_UPDATE_MODELS_PART), ".part kept after success");
    expect(files_equal(APP_UPDATE_MODELS_PART, ok_file), ".part content matches release");
    expect(percent > 0 && percent <= 100, "download progress reported");
    expect(v1_intact(), "active v1 untouched on success");

    char upper[72];
    snprintf(upper, sizeof(upper), "%s", digest);
    for (int i = 7; i < 71; ++i)
        if (upper[i] >= 'a' && upper[i] <= 'f')
            upper[i] = (char)(upper[i] - 'a' + 'A');
    ok = download_models_part(url, size, upper, APP_UPDATE_MODELS_PART, &percent);
    expect(ok, "uppercase digest accepted");
    expect(v1_intact(), "active v1 untouched after uppercase digest");

    make_url(url, sizeof(url), base, "cut.tar");
    seed_stale_part();
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "interrupted download refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after interruption");
    expect(v1_intact(), "active v1 untouched after interruption");

    make_url(url, sizeof(url), base, "extra.tar");
    seed_stale_part();
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "extra bytes refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after extra bytes");
    expect(v1_intact(), "active v1 untouched after extra bytes");

    make_url(url, sizeof(url), base, "ok.tar");
    seed_stale_part();
    models_test_space_override = true;
    models_test_space_ok = true;
    models_test_space_available = models_space_needed(size) - 1;
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    models_test_space_override = false;
    expect(!ok, "low card space refused before download");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after low-space refusal");
    expect(v1_intact(), "active v1 untouched after low space");

    seed_stale_part();
    models_test_space_override = true;
    models_test_space_ok = false;
    models_test_space_available = 0;
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    models_test_space_override = false;
    expect(!ok, "statvfs failure refused before download");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after statvfs failure");
    expect(v1_intact(), "active v1 untouched after statvfs failure");

    seed_stale_part();
    ok = download_models_part(url, size, wrong_digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "wrong digest refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after digest mismatch");
    expect(v1_intact(), "active v1 untouched after wrong digest");

    make_url(url, sizeof(url), base, "stall.tar");
    seed_stale_part();
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "slow link timeout refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after slow-link timeout");
    expect(v1_intact(), "active v1 untouched after slow-link timeout");

    printf("model harness: %d failures\n", failures);
    return failures ? 1 : 0;
}
CEOF
"$MODEL_BIN" "http://127.0.0.1:$port" "$size" "$digest" "$wrong_digest" "$fixtures/ok.tar"
test ! -e "$tmp/card/.fiio-disc-host/models.tar.part"
test "$(cat "$models/manifest.json")" = "v1 manifest"
test "$(cat "$models/runtime/weights.onnx")" = "v1 weights"
echo "update harness: model package .part download"
