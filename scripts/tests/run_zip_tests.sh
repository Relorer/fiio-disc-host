#!/usr/bin/env bash
# Manual /__zip check: compile the servers, serve a fixture share, download
# selections and validate with python zipfile.
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"
HTTP_PORT=${HTTP_PORT:-18099}
SHARE=$(mktemp -d /tmp/fiio-zip-XXXXXX)
BIN=$ROOT_DIR/build/test_servers
LOG=$ROOT_DIR/build/test_zip.log
mkdir -p "$ROOT_DIR/build"
PASS=0
FAIL=0
ok()  { PASS=$((PASS+1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL $1"; }

mkdir -p "$SHARE/Music/Sub"
printf 'alpha\n' > "$SHARE/a.txt"
printf 'beta-data\n' > "$SHARE/Music/b.mp3"
head -c 300000 /dev/urandom > "$SHARE/Music/Sub/c.bin"
printf 'gamma\n' > "$SHARE/Music/Sub/d.txt"

gcc -O1 -g -Wall -Wextra -Werror -pthread -D_GNU_SOURCE \
    -I "$ROOT_DIR/app/src" -I "$ROOT_DIR/scripts/tests" \
    "$ROOT_DIR/scripts/tests/test_servers.c" \
    "$ROOT_DIR/scripts/tests/soundcloud_mock_transport.c" \
    "$ROOT_DIR/app/src/http_server.c" \
    "$ROOT_DIR/app/src/ws_server.c" \
    "$ROOT_DIR/app/src/pathutil.c" \
    "$ROOT_DIR/app/src/transfer_stats.c" \
    "$ROOT_DIR/app/src/link_settings.c" \
    "$ROOT_DIR/app/src/power_manager.c" \
    "$ROOT_DIR/app/src/manifest_cache.c" \
    "$ROOT_DIR/app/src/book_inflate.c" \
    "$ROOT_DIR/app/src/book_archive.c" \
    "$ROOT_DIR/app/src/book_meta.c" \
    "$ROOT_DIR/app/src/books.c" \
    "$ROOT_DIR/app/src/json_util.c" \
    "$ROOT_DIR/app/src/stock_db.c" \
    "$ROOT_DIR/app/src/podcast_dl.c" \
    "$ROOT_DIR/app/src/soundcloud_http.c" \
    "$ROOT_DIR/app/src/soundcloud_api.c" \
    "$ROOT_DIR/app/src/soundcloud_hls.c" \
    "$ROOT_DIR/app/src/soundcloud_session.c" \
    -ldl -lm \
    -o "$BIN" || { echo "compile failed"; exit 1; }

mkdir -p /tmp/sdcard/apps/fiio-disc-host/data
printf 'http=1\nmdns=0\npin_on=0\n' > /tmp/sdcard/apps/fiio-disc-host/data/link_settings
"$BIN" "$SHARE" "$HTTP_PORT" > "$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null; rm -rf "$SHARE"' EXIT
for _ in $(seq 1 50); do grep -q READY "$LOG" && break; sleep 0.1; done
H="http://127.0.0.1:$HTTP_PORT"

curl -s "$H/__zip?p=%2Fa.txt" -o /tmp/zip1.zip
python3 - "$SHARE" <<'PYEOF' && ok "single file zip" || bad "single file zip"
import sys, zipfile
share = sys.argv[1]
z = zipfile.ZipFile("/tmp/zip1.zip")
assert z.testzip() is None
assert z.namelist() == ["a.txt"], z.namelist()
assert z.read("a.txt") == b"alpha\n"
PYEOF

curl -s "$H/__zip?p=%2FMusic%2F" -o /tmp/zip2.zip
python3 - "$SHARE" <<'PYEOF' && ok "folder zip recursive" || bad "folder zip recursive"
import sys, zipfile, os
share = sys.argv[1]
z = zipfile.ZipFile("/tmp/zip2.zip")
assert z.testzip() is None
names = sorted(z.namelist())
assert names == sorted(["Music/b.mp3", "Music/Sub/c.bin", "Music/Sub/d.txt"]), names
assert z.read("Music/Sub/d.txt") == b"gamma\n"
assert len(z.read("Music/Sub/c.bin")) == 300000
assert z.getinfo("Music/b.mp3").file_size == os.path.getsize(os.path.join(share, "Music/b.mp3"))
PYEOF

curl -s "$H/__zip?p=%2Fa.txt&p=%2FMusic%2FSub%2Fd.txt" -o /tmp/zip3.zip
python3 - <<'PYEOF' && ok "multi-select zip" || bad "multi-select zip"
import zipfile
z = zipfile.ZipFile("/tmp/zip3.zip")
assert z.testzip() is None
assert sorted(z.namelist()) == ["a.txt", "d.txt"], z.namelist()
PYEOF

CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H/__zip?p=..%2F..%2Fetc%2F")
{ [ "$CODE" = "200" ] || [ "$CODE" = "400" ] || [ "$CODE" = "403" ]; } && ok "traversal in zip param contained ($CODE)" || bad "traversal ($CODE)"
curl -s --path-as-is -o /tmp/zip4.zip "$H/__zip?p=..%2F..%2Fetc%2F"
python3 - <<'PYEOF' && ok "traversal zip empty/safe" || bad "traversal zip unsafe"
import zipfile
z = zipfile.ZipFile("/tmp/zip4.zip")
assert z.namelist() == [], z.namelist()
PYEOF

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]