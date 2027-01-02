#!/usr/bin/env bash
# Host-side tests for http_server.c / ws_server.c / pathutil.c.
# Compiles the servers natively (x86_64), starts them against a temporary
# share plus a fake web root, and exercises them with curl and python3.
#
# Usage (from WSL):  bash scripts/tests/run_server_tests.sh
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

HTTP_PORT=${HTTP_PORT:-18080}
SC_FIXTURES="$ROOT_DIR/scripts/tests/fixtures/soundcloud"
SHARE=$(mktemp -d /tmp/fiio-share-XXXXXX)
WEB=/tmp/sdcard/apps/fiio-disc-host/web
MODELS=/tmp/sdcard/apps/fiio-disc-host/models
DATA=/tmp/sdcard/apps/fiio-disc-host/data
HIDDEN=/tmp/sdcard/.fiio-disc-host
PKG_TMP=$(mktemp -d /tmp/fiio-models-pkg-XXXXXX)
BIN=$ROOT_DIR/build/test_servers
INSTALL_BIN=$ROOT_DIR/build/test_models_install
LOG=$ROOT_DIR/build/test_servers.log

PASS=0
FAIL=0
SERVER_PID=""
ok()   { PASS=$((PASS+1)); echo "  ok   $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL $1"; }

cleanup() {
    [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
    wait "$SERVER_PID" 2>/dev/null
    rm -rf "$SHARE" "$WEB" "$MODELS" "$DATA" "${WEB}.stale" "$HIDDEN" "$PKG_TMP"
}
trap cleanup EXIT

echo "== compile =="
mkdir -p "$ROOT_DIR/build"
gcc -O1 -g -Wall -Wextra -Werror -pthread -D_GNU_SOURCE \
    -I "$ROOT_DIR/app/src" -I "$ROOT_DIR/scripts/tests" \
    "$ROOT_DIR/scripts/tests/test_servers.c" \
    "$ROOT_DIR/scripts/tests/soundcloud_mock_transport.c" \
    "$ROOT_DIR/app/src/http_server.c" \
    "$ROOT_DIR/app/src/ws_server.c" \
    "$ROOT_DIR/app/src/pathutil.c" \
    "$ROOT_DIR/app/src/transfer_stats.c" \
    "$ROOT_DIR/app/src/power_manager.c" \
    "$ROOT_DIR/app/src/manifest_cache.c" \
    "$ROOT_DIR/app/src/book_inflate.c" \
    "$ROOT_DIR/app/src/book_archive.c" \
    "$ROOT_DIR/app/src/book_meta.c" \
    "$ROOT_DIR/app/src/books.c" \
    "$ROOT_DIR/app/src/json_util.c" \
    "$ROOT_DIR/app/src/stock_db.c" \
    "$ROOT_DIR/app/src/podcast_dl.c" \
    "$ROOT_DIR/app/src/link_settings.c" \
    "$ROOT_DIR/app/src/soundcloud_http.c" \
    "$ROOT_DIR/app/src/soundcloud_api.c" \
    "$ROOT_DIR/app/src/soundcloud_hls.c" \
    "$ROOT_DIR/app/src/soundcloud_session.c" \
    -ldl -lm \
    -o "$BIN" || { echo "compile failed"; exit 1; }

# Installer side of the model package: the same real unpack, manifest check
# and publish code the app's Updates backend runs, compiled with the test
# hooks but without the HTTP server so the server can keep running across
# an install (and a failed corrupted update).
gcc -O1 -g -Wall -Wextra -Werror -pthread -D_GNU_SOURCE \
    -I "$ROOT_DIR/app/src" -DUPDATES_HAVE_CURL -DUPDATES_TEST_HOOKS \
    -x c - "$ROOT_DIR/app/src/json_util.c" "$ROOT_DIR/app/src/web_bundle.c" \
    "$ROOT_DIR/app/src/models_bundle.c" \
    -o "$INSTALL_BIN" -lcurl -pthread -ldl <<'CEOF' || { echo "installer compile failed"; exit 1; }
#include "updates_backend.c"
#include <stdio.h>

int main(void)
{
    bool recovered = updates_backend_models_recover();
    bool installed = recovered && install_models_from_part(APP_UPDATE_MODELS_PART);
    printf("models install: recovered=%d installed=%d\n", recovered, installed);
    return installed ? 0 : 1;
}
CEOF

echo "== fixtures =="
mkdir -p "$SHARE/Music/Sub" "$DATA" "$WEB/assets"
# The access password stays off for the main phase; the auth phase below
# switches it on and restarts the server.
printf 'http=1\nmdns=0\npin_on=0\n' > "$DATA/link_settings"
# A tiny stand-in for the packaged Disc Player web UI.
printf '<!doctype html><html><head><title>Disc Player</title></head>' \
    > "$WEB/index.html"
printf 'console.log("spa asset");\n' > "$WEB/assets/app.js"
printf 'old build only\n'             > "$WEB/old-only.js"
# A small release package tar in the same ustar shape as
# fiio-disc-host-models.tar, packed by the real release packaging script.
# The second tar keeps the ustar shape but damages manifest.json so the
# unpacker refuses it as a corrupted update.
python3 - "$PKG_TMP" <<'PY'
import os
import sys

root = os.getcwd()
sys.path.insert(0, os.path.join(root, "scripts", "ci"))
sys.path.insert(0, os.path.join(root, "scripts", "tests"))
import package_wave_models
import test_wave_models_package as twm

out = sys.argv[1]
manifest, files = twm.base_fixture()
source = twm.make_fixture(
    os.path.join(out, "source"), name="wave-classifiers/v1", manifest=manifest, files=files
)
package = package_wave_models.verify_package(source, "full")
archive = os.path.join(out, "fiio-disc-host-models.tar")
package_wave_models.write_tar(archive, package)
with open(archive, "rb") as handle:
    data = handle.read()
needle = b'"format": "wave-model-package"'
if needle not in data:
    raise SystemExit("fixture manifest format marker missing")
corrupt = data.replace(needle, b'"format": "wave-model-packagX"', 1)
if len(corrupt) != len(data):
    raise SystemExit("corrupted tar changed length")
with open(os.path.join(out, "corrupt-models.tar"), "wb") as handle:
    handle.write(corrupt)
PY
# The model package is not installed yet: the packed staging tree, backup,
# .part and journal live in the private hidden folder outside HTTP access.
mkdir -p "$HIDDEN/models.new/wave-classifiers/v1/runtime" \
         "$HIDDEN/models.bak/wave-classifiers/v1/runtime"
printf '{"format":"wave-model-package","version":1}\n' \
    > "$HIDDEN/models.new/wave-classifiers/v1/manifest.json"
printf '\0asm\1\0\0\0'                 > "$HIDDEN/models.new/wave-classifiers/v1/runtime/test.wasm"
printf 'fresh weights bytes\n'         > "$HIDDEN/models.new/wave-classifiers/v1/runtime/weights.onnx"
printf '{"old":true}\n'                > "$HIDDEN/models.bak/wave-classifiers/v1/manifest.json"
printf 'partial package\n'             > "$HIDDEN/models.tar.part"
printf 'phase=1\n'                     > "$HIDDEN/models.state"
printf 'hello fiio disc\n'            > "$SHARE/hello.txt"
head -c 1048576 /dev/urandom          > "$SHARE/big.bin"
printf 'sub file\n'                   > "$SHARE/Music/Sub/track.txt"
printf 'hidden\n'                     > "$SHARE/.hidden-file"

echo "== start server =="
"$BIN" "$SHARE" "$HTTP_PORT" "$SC_FIXTURES" > "$LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
    grep -q READY "$LOG" && break
    sleep 0.1
done
if ! grep -q READY "$LOG"; then
    cat "$LOG"
    echo "server failed to start"
    exit 1
fi

H="http://127.0.0.1:$HTTP_PORT"
board() { curl -fsS -H 'X-Disc-Board: 1' "$H/api/board?$1=0123456789abcdef0123456789abcdef" "${@:2}"; }
if board offer -d v=0-offer && [ "$(board offer)" = v=0-offer ] &&
   [ -z "$(board answer)" ] && board answer -d v=0-answer &&
   [ "$(board answer)" = v=0-answer ] && ! board offer 2>/dev/null; then
    ok "one-use board invitation"
else
    bad "one-use board invitation"
fi

echo "== power debug =="
curl -fsS "$H/api/debug/power" | python3 -c 'import json,sys
s=json.load(sys.stdin)
assert s["httpTransfers"] == 0 and s["hostCpuUs"] >= 0
assert "currentNowRaw" in s and "thermal0Raw" in s' && ok "power snapshot" || bad "power snapshot"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$H/api/debug/power")" = 405 ] &&
    ok "power debug is read only" || bad "power debug write"

echo "== mode settings =="
save_shares() {
    curl -s -o /dev/null -w '%{http_code}' -X PUT "$H/api/shares" \
        -H "X-Ports: $1" -H "X-Folder-0: /" -H "X-Folder-1: $2" \
        -H "X-Folder-2: /Music" -H "X-Folder-3: /Music/Sub"
}
[ "$(save_shares 8201,2222 %2FMusic)" = 200 ] && ok "save mode roots" || bad "save mode roots"
[ "$(save_shares 0,22 /)" = 400 ] && ok "reject invalid port" || bad "invalid port"
[ "$(save_shares 8200,22 /missing)" = 400 ] && ok "reject missing root" || bad "missing root"
[ "$(save_shares 8200,22 /../Music)" = 400 ] && ok "reject ambiguous root" || bad "ambiguous root"
curl -fsS "$H/api/shares" | python3 -c 'import json,sys
s=json.load(sys.stdin)
assert s["folders"] == ["/","/Music","/Music","/Music/Sub"]
assert s["dlna"] == 8201 and s["sftp"] == 2222' && ok "read saved settings" || bad "read saved settings"

echo "== http: web UI at the root =="
BODY=$(curl -s "$H/")
echo "$BODY" | grep -q "Disc Player"      && ok "GET / serves the SPA"           || bad "GET / serves the SPA"
BODY=$(curl -s "$H/index.html")
echo "$BODY" | grep -q "Disc Player"      && ok "GET /index.html serves the SPA" || bad "GET /index.html serves the SPA"
curl -s "$H/assets/app.js" | grep -q "spa asset" && ok "static asset served"     || bad "static asset served"
curl -sI "$H/" | grep -qi "X-Fio-Disc-Host: 1"  && ok "SPA shell carries the host marker" || bad "SPA shell carries the host marker"
echo "== http: model package before install =="
for model_path in manifest.json runtime/transformers.min.js runtime/onnxruntime-wasm.mjs; do
    CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/models/wave-classifiers/v1/$model_path")
    [ "$CODE" = "404" ] && ok "model $model_path is 404 before install" \
        || bad "model $model_path before install (got $CODE)"
done
for temp_path in \
    "/models/../.fiio-disc-host/models.new/wave-classifiers/v1/manifest.json" \
    "/models/wave-classifiers/v1/../../../../.fiio-disc-host/models.bak/wave-classifiers/v1/manifest.json" \
    "/files/.fiio-disc-host/models.new/wave-classifiers/v1/manifest.json" \
    "/files/.fiio-disc-host/models.bak/wave-classifiers/v1/manifest.json" \
    "/files/.fiio-disc-host/models.tar.part" \
    "/files/.fiio-disc-host/models.state" \
    "/files/%2efiio-disc-host/models.new/wave-classifiers/v1/manifest.json"; do
    CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H$temp_path")
    { [ "$CODE" = "403" ] || [ "$CODE" = "404" ]; } \
        && ok "temp model file is closed over HTTP: $temp_path ($CODE)" \
        || bad "temp model file exposed: $temp_path (got $CODE)"
done

# Install the small release tar through the real backend unpack/publish code
# while the server is running: an empty card goes from 404 to a working
# manifest and runtime exactly as after an OTA app update plus model install.
rm -rf "$HIDDEN"
mkdir -p "$HIDDEN"
cp "$PKG_TMP/fiio-disc-host-models.tar" "$HIDDEN/models.tar.part"
if "$INSTALL_BIN"; then
    ok "small release package installed by the real backend"
else
    bad "small release package install failed"
fi
for leftover in models.tar.part models.new models.bak models.state; do
    [ ! -e "$HIDDEN/$leftover" ] && ok "install leaves no hidden $leftover" \
        || bad "install left hidden $leftover"
done
echo "== http: model package after install =="
if curl -fsS "$H/models/wave-classifiers/v1/manifest.json" -o "$PKG_TMP/served-manifest.json" &&
   cmp -s "$PKG_TMP/served-manifest.json" \
       "$PKG_TMP/source/wave-classifiers/v1/manifest.json"; then
    ok "model manifest matches the installed release package"
else
    bad "model manifest matches the installed release package"
fi
python3 - "$PKG_TMP/served-manifest.json" <<'PY'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    manifest = json.load(handle)
assert manifest["format"] == "wave-model-package" and manifest["version"] == 1
assert manifest["profile"] == "full" and manifest["defaultLidAdapter"] == "mms-lid"
assert "runtime/transformers.min.js" in [f["path"] for f in manifest["runtime"]["files"]]
PY
[ $? -eq 0 ] && ok "installed manifest declares the full package and runtime" || bad "installed manifest declares the full package and runtime"
curl -sI "$H/models/wave-classifiers/v1/manifest.json" | tr -d '\r' | grep -qi '^content-type: application/json' && ok "model manifest JSON MIME" || bad "model manifest JSON MIME"
for runtime_path in runtime/transformers.min.js runtime/onnxruntime-wasm.mjs; do
    if curl -fsS "$H/models/wave-classifiers/v1/$runtime_path" \
        | cmp -s - "$PKG_TMP/source/wave-classifiers/v1/$runtime_path"; then
        ok "model $runtime_path served after install"
    else
        bad "model $runtime_path served after install"
    fi
done
curl -s "$H/models/wave-classifiers/v1/weights/Xenova/ast-finetuned-audioset-10-10-0.4593/config.json" \
    | cmp -s - "$PKG_TMP/source/wave-classifiers/v1/weights/Xenova/ast-finetuned-audioset-10-10-0.4593/config.json" \
    && ok "model weights served after install" || bad "model weights served after install"
CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H/models/../../etc/passwd")
{ [ "$CODE" = "403" ] || [ "$CODE" = "404" ]; } && ok "model path cannot escape its root ($CODE)" || bad "model path escape (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary x "$H/models/wave-classifiers/v1/runtime/transformers.min.js")
[ "$CODE" = "405" ] && ok "model package is read-only" || bad "model package PUT (got $CODE)"
for temp_path in "/files/.fiio-disc-host/models.bak/wave-classifiers/v1/manifest.json" \
                 "/files/.fiio-disc-host/models.tar.part"; do
    CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H$temp_path")
    { [ "$CODE" = "403" ] || [ "$CODE" = "404" ]; } \
        && ok "temp model file stays closed after install: $temp_path ($CODE)" \
        || bad "temp model file exposed after install: $temp_path (got $CODE)"
done

# A corrupted update (valid ustar, damaged manifest) must be refused and
# keep the working package available over HTTP without losing the old tree.
mkdir -p "$HIDDEN"
cp "$PKG_TMP/corrupt-models.tar" "$HIDDEN/models.tar.part"
if "$INSTALL_BIN"; then
    bad "corrupted model update refused"
else
    ok "corrupted model update refused"
fi
for leftover in models.tar.part models.new models.bak models.state; do
    [ ! -e "$HIDDEN/$leftover" ] && ok "corrupted update leaves no hidden $leftover" \
        || bad "corrupted update left hidden $leftover"
done
if curl -fsS "$H/models/wave-classifiers/v1/manifest.json" \
       | cmp -s - "$PKG_TMP/source/wave-classifiers/v1/manifest.json" &&
   curl -fsS "$H/models/wave-classifiers/v1/runtime/transformers.min.js" \
       | cmp -s - "$PKG_TMP/source/wave-classifiers/v1/runtime/transformers.min.js"; then
    ok "corrupted update keeps the working package served over HTTP"
else
    bad "corrupted update keeps the working package served over HTTP"
fi
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/no-such-asset.js")
[ "$CODE" = "404" ] && ok "404 for missing asset" || bad "missing asset (got $CODE)"

# An in-app update replaces the whole web/ folder while the server runs
# (app/src/web_bundle.c renames it into place): the next request must serve the
# new build without a restart, and what the new build does not have must be
# gone rather than left over from the previous one.
mkdir -p "$WEB.new/assets"
printf '<!doctype html><html><head><title>Player v2</title></head>' \
    > "$WEB.new/index.html"
printf 'console.log("spa asset");\n' > "$WEB.new/assets/app.js"
printf 'new build\n'                 > "$WEB.new/assets/v2.js"
mv "$WEB" "${WEB}.stale" && mv "$WEB.new" "$WEB"
curl -s "$H/" | grep -q "Player v2" && ok "a replaced web folder is served without a restart" \
    || bad "a replaced web folder is served without a restart"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/assets/v2.js")
[ "$CODE" = "200" ] && ok "the new build's asset is served" || bad "new asset (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/old-only.js")
[ "$CODE" = "404" ] && ok "the old build's extra file is gone" || bad "old asset (got $CODE)"
curl -sI "$H/" | grep -qi "X-Fio-Disc-Host: 1" \
    && ok "the replaced shell still carries the host marker" \
    || bad "the replaced shell still carries the host marker"

echo "== http: /files listing =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/files")
[ "$CODE" = "301" ] && ok "GET /files redirects to /files/" || bad "GET /files redirect (got $CODE)"
LOC=$(curl -s -I "$H/files" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2}')
[ "$LOC" = "/files/" ] && ok "redirect target /files/" || bad "redirect target (got $LOC)"
BODY=$(curl -s "$H/files/")
echo "$BODY" | grep -q "hello.txt"        && ok "listing shows hello.txt"        || bad "listing shows hello.txt"
echo "$BODY" | grep -q "Music"            && ok "listing shows Music dir"        || bad "listing shows Music dir"
echo "$BODY" | grep -q ".hidden-file"     && bad "listing leaks dot file"        || ok "dot files hidden from listing"
echo "$BODY" | grep -qi "<html"           && ok "listing is html"                || bad "listing is html"
BODY=$(curl -s "$H/files/Music/")
echo "$BODY" | grep -q "Sub"              && ok "subfolder listing works"        || bad "subfolder listing"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/files/Music")
[ "$CODE" = "301" ]                       && ok "folder redirect adds slash"     || bad "folder redirect (got $CODE)"

echo "== http: GET / HEAD / Range under /files =="
curl -s "$H/files/hello.txt" | grep -q "hello fiio disc" && ok "GET file"        || bad "GET file"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -I "$H/files/hello.txt")
[ "$CODE" = "200" ]                            && ok "HEAD 200"                 || bad "HEAD 200 (got $CODE)"
LEN=$(curl -s -I "$H/files/hello.txt" | tr -d '\r' | awk 'tolower($1)=="content-length:"{print $2}')
[ "$LEN" = "16" ]                              && ok "HEAD content-length=16"   || bad "HEAD content-length (got $LEN)"
RANGE=$(curl -s -r 6-9 "$H/files/hello.txt")
[ "$RANGE" = "fiio" ]                          && ok "Range bytes=6-9"          || bad "Range (got '$RANGE')"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -r 9999999- "$H/files/hello.txt")
[ "$CODE" = "416" ]                            && ok "unsatisfiable Range 416"  || bad "Range 416 (got $CODE)"

echo "== http: PUT / DELETE under /files =="
curl -s -X PUT --data-binary "uploaded via curl" "$H/files/uploaded.txt" > /dev/null
grep -q "uploaded via curl" "$SHARE/uploaded.txt" && ok "PUT writes file"      || bad "PUT writes file"
curl -s "$H/files/uploaded.txt" | grep -q "uploaded via curl" && ok "GET uploaded" || bad "GET uploaded"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$H/files/uploaded.txt")
{ [ "$CODE" = "200" ] || [ "$CODE" = "204" ]; } && ok "DELETE file $CODE"      || bad "DELETE file (got $CODE)"
[ ! -e "$SHARE/uploaded.txt" ] && ok "DELETE removed file" || bad "DELETE removed file"

echo "== http: MKCOL under /files =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X MKCOL "$H/files/NewDir/")
[ "$CODE" = "201" ] && ok "MKCOL 201"                    || bad "MKCOL (got $CODE)"
[ -d "$SHARE/NewDir" ] && ok "MKCOL created directory"   || bad "MKCOL created directory"

echo "== http: MOVE under /files =="
move_card() {
    curl -s -o /dev/null -w '%{http_code}' -X MOVE "$H/files/$1" -H "Destination: /files/$2" -H 'Overwrite: F'
}
mkdir -p "$SHARE/Album/sub"
echo music > "$SHARE/a b"
[ "$(move_card a%20b Album/a%20b)" = 201 ] && [ ! -e "$SHARE/a b" ] &&
    grep -q music "$SHARE/Album/a b" && ok "move file" || bad "move file"
echo original > "$SHARE/a b"
[ "$(move_card Album/a%20b a%20b)" = 412 ] && grep -q original "$SHARE/a b" &&
    ok "no overwrite" || bad "no overwrite"
[ "$(move_card Album Album/sub/Album)" = 409 ] && ok "reject descendant" || bad "reject descendant"
[ "$(move_card Album ../Album)" = 403 ] && ok "reject traversal" || bad "reject traversal"
[ "$(move_card Album NewDir/Album)" = 201 ] && [ ! -e "$SHARE/Album" ] &&
    grep -q music "$SHARE/NewDir/Album/a b" && ok "move directory" || bad "move directory"

echo "== http: traversal blocked =="
CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H/files/../../etc/passwd")
{ [ "$CODE" = "403" ] || [ "$CODE" = "404" ] || [ "$CODE" = "400" ]; } \
    && ok "traversal rejected ($CODE)" || bad "traversal (got $CODE)"
CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H/files/%2e%2e/%2e%2e/etc/passwd")
{ [ "$CODE" = "403" ] || [ "$CODE" = "404" ] || [ "$CODE" = "400" ]; } \
    && ok "encoded traversal rejected ($CODE)" || bad "encoded traversal (got $CODE)"

echo "== http: 404 =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/files/no-such-file.txt")
[ "$CODE" = "404" ] && ok "404 for missing file" || bad "404 (got $CODE)"

echo "== http: /api/manifest =="
python3 - "$H" <<'PYEOF'
import json, sys, urllib.request

base = sys.argv[1]
with urllib.request.urlopen(base + "/api/manifest") as r:
    data = json.load(r)

results = []
def check(name, cond):
    results.append((name, bool(cond)))

check("root is /", data.get("root") == "/")
check("truncated false", data.get("truncated") is False)
entries = data.get("entries", [])
paths = {e["path"] for e in entries}
check("hello.txt present", "/hello.txt" in paths)
check("Music dir present", "/Music" in paths)
check("nested file present", "/Music/Sub/track.txt" in paths)
check("dot files skipped", not any(p.split("/")[-1].startswith(".") for p in paths))
hello = next(e for e in entries if e["path"] == "/hello.txt")
check("hello.txt is_file", hello["is_dir"] == 0 and hello["size"] == 16)
music = next(e for e in entries if e["path"] == "/Music")
check("Music is_dir", music["is_dir"] == 1)
check("mtime present", isinstance(hello.get("mtime"), int))

failed = [n for n, okk in results if not okk]
for n, okk in results:
    print(("  ok   " if okk else "  FAIL ") + "manifest: " + n)
sys.exit(1 if failed else 0)
PYEOF
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== http: gateway websocket handshake =="
python3 - "$HTTP_PORT" <<'PYEOF'
import base64, hashlib, socket, struct, sys

port = int(sys.argv[1])
results = []
def check(name, cond):
    results.append((name, bool(cond)))

def recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError
        buf += chunk
    return buf

def read_frame(sock):
    head = recv_exact(sock, 2)
    length = head[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", recv_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", recv_exact(sock, 8))[0]
    return recv_exact(sock, length).decode()

def send_record(sock, tag, payload=""):
    # Client frames must be masked (RFC6455 5.1).
    body = (tag + "%04X" % (8 + len(payload)) + payload).encode()
    mask = b"\x01\x02\x03\x04"
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(body))
    sock.sendall(bytes([0x81, 0x80 | len(body)]) + mask + masked)

sock = socket.create_connection(("127.0.0.1", port), timeout=10)
key = "dGhlIHNhbXBsZSBub25jZQ=="
sock.sendall(
    ("GET /api/websocket HTTP/1.1\r\n"
     "Host: 127.0.0.1\r\n"
     "Upgrade: websocket\r\n"
     "Connection: Upgrade\r\n"
     f"Sec-WebSocket-Key: {key}\r\n"
     "Sec-WebSocket-Version: 13\r\n\r\n").encode())

head = b""
while b"\r\n\r\n" not in head:
    head += sock.recv(1)
status, _, headers = head.partition(b"\r\n")
check("101 Switching Protocols", b"101" in status)
expected = base64.b64encode(
    hashlib.sha1(key.encode() + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest()
).decode()
check("Sec-WebSocket-Accept correct",
      expected.lower() in headers.decode().lower())

send_record(sock, "0599", "0000")
check("0599 answered with a599", read_frame(sock).startswith("a599"))
send_record(sock, "0501", "")
check("0501 answered with device facts", "soc_version" in read_frame(sock))
send_record(sock, "0105", "")
check("0105 answered with a102", read_frame(sock).startswith("a102"))
send_record(sock, "0202", "")
check("0202 answered with a202", read_frame(sock).startswith("a202"))
send_record(sock, "9999", "")   # unknown read: ignored, socket stays alive
send_record(sock, "0599", "0000")
check("unknown reads do not kill the session", read_frame(sock).startswith("a599"))

# The Host is a media server: any number of pages may connect at once,
# no owner slot, no pairing. A second upgrade while the first socket is
# alive must succeed and answer its own records.
def open_ws(sock_ref, key_value):
    sock_ref.sendall(
        ("GET /api/websocket HTTP/1.1\r\n"
         "Host: 127.0.0.1\r\n"
         "Upgrade: websocket\r\n"
         "Connection: Upgrade\r\n"
         f"Sec-WebSocket-Key: {key_value}\r\n"
         "Sec-WebSocket-Version: 13\r\n\r\n").encode())
    head_ref = b""
    while b"\r\n\r\n" not in head_ref:
        head_ref += recv_exact(sock_ref, 1)
    return head_ref.partition(b"\r\n")[0]

sock2 = socket.create_connection(("127.0.0.1", port), timeout=10)
check("second concurrent connection accepted",
      b"101" in open_ws(sock2, "x3FN1p6iFyGpVd3lL6zRqQ=="))
send_record(sock2, "0599", "0000")
check("second connection answered on its own", read_frame(sock2).startswith("a599"))
send_record(sock, "0599", "0000")
check("first connection still alive", read_frame(sock).startswith("a599"))
def close_ws(sock_ref):
    sock_ref.shutdown(socket.SHUT_WR)
    assert sock_ref.recv(1) == b""
    sock_ref.close()

close_ws(sock2)
close_ws(sock)

sessions = []
try:
    for _ in range(8):
        session = socket.create_connection(("127.0.0.1", port), timeout=5)
        sessions.append(session)
        assert b"101" in open_ws(session, key)

    with socket.create_connection(("127.0.0.1", port), timeout=5) as http:
        http.sendall(b"GET /files/hello.txt HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        with http.makefile("rb") as response:
            status = response.readline()
            check("file remains available with eight WebSockets",
                  status.split()[1:2] == [b"200"] and response.read().endswith(b"hello fiio disc\n"))

    with socket.create_connection(("127.0.0.1", port), timeout=5) as extra:
        check("ninth WebSocket rejected", b"503" in open_ws(extra, key))

    close_ws(sessions.pop())
    session = socket.create_connection(("127.0.0.1", port), timeout=5)
    sessions.append(session)
    check("WebSocket slot reused after close", b"101" in open_ws(session, key))
finally:
    for session in sessions:
        session.close()

failed = [n for n, okk in results if not okk]
for n, okk in results:
    print(("  ok   " if okk else "  FAIL ") + "ws: " + n)
sys.exit(1 if failed else 0)
PYEOF
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== http: slow HTTP clients leave room for new requests =="
python3 - "$HTTP_PORT" <<'PYEOF'
import socket, sys

port = int(sys.argv[1])
held = []
try:
    # Clients that stall mid-request must not fill every HTTP worker slot:
    # media streams and idle browser connections can do the same in practice.
    for _ in range(16):
        sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        sock.sendall(b"GET /files/hello.txt HTTP/1.1\r\nHost: localhost\r\n")
        held.append(sock)

    with socket.create_connection(("127.0.0.1", port), timeout=5) as http:
        http.sendall(b"GET /files/hello.txt HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        with http.makefile("rb") as response:
            status = response.readline()
            body = response.read()
            ok = status.split()[1:2] == [b"200"] and body.endswith(b"hello fiio disc\n")
            print(("  ok   " if ok else "  FAIL ") + "request served while 16 HTTP clients are stalled")
            sys.exit(0 if ok else 1)
finally:
    for sock in held:
        sock.close()
PYEOF
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== http: file API =="
python3 "$ROOT_DIR/scripts/tests/test_host_files.py" "$H" "$SHARE"
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== soundcloud HTTP API (authorized, mock transport) =="
python3 "$ROOT_DIR/scripts/tests/test_soundcloud_http.py" main "$H" "$SHARE" "$SC_FIXTURES"
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== http: /api/clap/index =="
python3 "$ROOT_DIR/scripts/tests/test_clap_index.py" "$H" "$SHARE"
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== http: /api/playback/ping =="
python3 "$ROOT_DIR/scripts/tests/test_playback_ping.py" "$H"
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== http: /api/wave/index =="
python3 "$ROOT_DIR/scripts/tests/test_wave_index.py" "$H" "$SHARE"
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== auth phase =="
printf 'http=1\nmdns=0\npin_on=1\npin=4321\n' > "$DATA/link_settings"
kill "$SERVER_PID" 2>/dev/null
wait "$SERVER_PID" 2>/dev/null
"$BIN" "$SHARE" "$HTTP_PORT" "$SC_FIXTURES" > "$LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
    grep -q READY "$LOG" && break
    sleep 0.1
done
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/files/")
[ "$CODE" = "401" ] && ok "http 401 without credentials" || bad "http 401 (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/files/")
[ "$CODE" = "200" ] && ok "http 200 with credentials" || bad "http auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:wrong "$H/files/")
[ "$CODE" = "401" ] && ok "http 401 with wrong password" || bad "http wrong (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/api/manifest")
[ "$CODE" = "401" ] && ok "manifest 401 without credentials" || bad "manifest auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/api/manifest")
[ "$CODE" = "200" ] && ok "manifest 200 with credentials" || bad "manifest auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/files/?list=1")
[ "$CODE" = "401" ] && ok "file listing 401 without credentials" || bad "file listing auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/files/?list=1")
[ "$CODE" = "200" ] && ok "file listing 200 with credentials" || bad "file listing auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary "blocked" "$H/files/auth-blocked.txt")
[ "$CODE" = "401" ] && [ ! -e "$SHARE/auth-blocked.txt" ] && ok "guarded PUT requires auth" || bad "PUT auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X COPY "$H/files/hello.txt" -H "Destination: /files/copy-blocked.txt" -H "Overwrite: F")
[ "$CODE" = "401" ] && [ ! -e "$SHARE/copy-blocked.txt" ] && ok "COPY requires auth" || bad "COPY auth (got $CODE)"
echo "== soundcloud HTTP API (PIN-protected) =="
python3 "$ROOT_DIR/scripts/tests/test_soundcloud_http.py" auth "$H" "$SHARE" "$SC_FIXTURES"
[ $? -eq 0 ] || FAIL=$((FAIL+1))
python3 - "$HTTP_PORT" <<'PYEOF'
import socket, sys
port = int(sys.argv[1])
sock = socket.create_connection(("127.0.0.1", port), timeout=10)
body = b"blocked"
sock.sendall(
    (f"PUT /files/auth-body.txt HTTP/1.1\r\nHost: 127.0.0.1\r\n"
     f"Connection: keep-alive\r\nContent-Length: {len(body)}\r\n\r\n").encode() + body)
received = b""
closed = False
sock.settimeout(2)
try:
    while True:
        chunk = sock.recv(4096)
        if not chunk:
            closed = True
            break
        received += chunk
except socket.timeout:
    pass
sock.close()
head = received.split(b"\r\n\r\n", 1)[0].decode("latin1")
ok = "HTTP/1.1 401 " in head and "connection: close" in head.lower() and closed
print(("  ok   " if ok else "  FAIL ") + "unauthenticated PUT with unread body closes keep-alive")
sys.exit(0 if ok else 1)
PYEOF
[ $? -eq 0 ] || FAIL=$((FAIL+1))
# The gateway socket cannot carry Basic auth (browsers never attach it to
# WebSocket handshakes), so it stays open even with a password set; it only
# answers the connect handshake and exposes no card data.
python3 - "$HTTP_PORT" <<'PYEOF'
import socket, sys
sock = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
sock.sendall(
    ("GET /api/websocket HTTP/1.1\r\n"
     "Host: 127.0.0.1\r\n"
     "Upgrade: websocket\r\n"
     "Connection: Upgrade\r\n"
     "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
     "Sec-WebSocket-Version: 13\r\n\r\n").encode())
head = b""
while b"\r\n\r\n" not in head:
    head += sock.recv(1)
status = head.partition(b"\r\n")[0]
print(("  ok   " if b"101" in status else "  FAIL ") + "ws: handshake allowed with pin set")
sock.close()
sys.exit(0 if b"101" in status else 1)
PYEOF
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== auth: clap index after restart =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/api/clap/index")
[ "$CODE" = "401" ] && ok "clap GET 401 without credentials" || bad "clap GET auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/api/clap/index")
[ "$CODE" = "200" ] && ok "clap GET 200 with credentials" || bad "clap GET auth ok (got $CODE)"
curl -s -u pin:4321 "$H/api/clap/index" | grep -q '"final":true' &&
    ok "clap index survives a restart" || bad "clap index survives a restart"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary '{"blocked":true}' \
    -H 'If-Match: "0000000000000000"' "$H/api/clap/index")
[ "$CODE" = "401" ] && ok "clap PUT 401 without credentials" || bad "clap PUT auth (got $CODE)"
curl -s -u pin:4321 "$H/api/clap/index" | grep -q '"final":true' &&
    ok "unauthenticated clap PUT changes nothing" || bad "unauthenticated clap PUT changes file"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/files/.fiio-disc-host/clap-index.json")
{ [ "$CODE" = "403" ] || [ "$CODE" = "404" ]; } &&
    ok "clap index stays closed under /files with auth" || bad "clap under /files (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/files/.fiio-disc-host/")
{ [ "$CODE" = "403" ] || [ "$CODE" = "404" ]; } &&
    ok "hidden host folder stays closed under /files" || bad "hidden host folder under /files (got $CODE)"

echo "== auth: /api/playback/ping =="
python3 "$ROOT_DIR/scripts/tests/test_playback_ping.py" "$H" --auth pin:4321
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== auth: wave index after restart =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/api/wave/index")
[ "$CODE" = "401" ] && ok "wave GET 401 without credentials" || bad "wave GET auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/api/wave/index")
[ "$CODE" = "200" ] && ok "wave GET 200 with credentials" || bad "wave GET auth ok (got $CODE)"
curl -s -u pin:4321 "$H/api/wave/index" | grep -q '"final":true' &&
    ok "wave index survives a restart" || bad "wave index survives a restart"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary '{"blocked":true}' \
    -H 'If-Match: "0000000000000000"' "$H/api/wave/index")
[ "$CODE" = "401" ] && ok "wave PUT 401 without credentials" || bad "wave PUT auth (got $CODE)"
curl -s -u pin:4321 "$H/api/wave/index" | grep -q '"final":true' &&
    ok "unauthenticated wave PUT changes nothing" || bad "unauthenticated wave PUT changes file"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/files/.fiio-disc-host/wave-index.json")
{ [ "$CODE" = "403" ] || [ "$CODE" = "404" ]; } &&
    ok "wave index stays closed under /files with auth" || bad "wave under /files (got $CODE)"

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
