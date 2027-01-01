#!/usr/bin/env bash
# SC-C: SoundCloud contract and fixture tests.
# Builds the C test with the offline mock transport (no libcurl, no network)
# and checks the fixture inventory and the webapp audio fixture manifest.
#
# Usage (from WSL or macOS):  bash scripts/tests/run_soundcloud_tests.sh
set -eu
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"
work=$(mktemp -d "${TMPDIR:-/tmp}/fiio-soundcloud-tests-XXXXXX")
trap 'rm -rf -- "$work"' EXIT
CC=${CC:-cc}

echo "== compile flag matrix =="
for gnu_flag in "" "-D_GNU_SOURCE"; do
    for curl_flag in "" "-DUPDATES_HAVE_CURL"; do
        flags=(-O1 -g -Wall -Wextra -Werror
               -I "$ROOT_DIR/app/src" -I "$ROOT_DIR/scripts/tests")
        [ -n "$gnu_flag" ] && flags+=("$gnu_flag")
        [ -n "$curl_flag" ] && flags+=("$curl_flag")
        "$CC" "${flags[@]}" -c "$ROOT_DIR/app/src/soundcloud_http.c" \
            -o "$work/soundcloud_http.o"
        "$CC" "${flags[@]}" -c "$ROOT_DIR/app/src/soundcloud_api.c" \
            -o "$work/soundcloud_api.o"
        "$CC" "${flags[@]}" -c "$ROOT_DIR/app/src/soundcloud_hls.c" \
            -o "$work/soundcloud_hls.o"
        "$CC" "${flags[@]}" -c "$ROOT_DIR/app/src/soundcloud_session.c" \
            -o "$work/soundcloud_session.o"
        echo "  ok   ${gnu_flag:-no -D_GNU_SOURCE} ${curl_flag:-no -DUPDATES_HAVE_CURL}"
    done
done

echo "== compile =="
"$CC" -O1 -g -Wall -Wextra -Werror -pthread \
    -I "$ROOT_DIR/app/src" -I "$ROOT_DIR/scripts/tests" \
    "$ROOT_DIR/scripts/tests/test_soundcloud.c" \
    "$ROOT_DIR/scripts/tests/soundcloud_mock_transport.c" \
    "$ROOT_DIR/app/src/soundcloud_http.c" \
    "$ROOT_DIR/app/src/soundcloud_api.c" \
    "$ROOT_DIR/app/src/soundcloud_hls.c" \
    "$ROOT_DIR/app/src/soundcloud_session.c" \
    "$ROOT_DIR/app/src/json_util.c" \
    -lm -o "$work/test-soundcloud"

echo "== fixtures and transport (offline) =="
"$work/test-soundcloud" "$ROOT_DIR/scripts/tests/fixtures/soundcloud"

echo "== webapp audio fixture manifest =="
python3 - "$ROOT_DIR/webapp/tests/fixtures/soundcloud" <<'PYEOF'
import hashlib
import json
import os
import sys

root = sys.argv[1]
manifest = json.load(open(os.path.join(root, "manifest.json"), encoding="utf-8"))
checks = []


def check(name, ok):
    checks.append((name, bool(ok)))


def digest(rel):
    data = open(os.path.join(root, rel), "rb").read()
    return hashlib.sha256(data).hexdigest()


m4a = manifest["files"]["m4a"]
hls = manifest["files"]["hls"]
check("m4a sha256", digest(m4a["path"]) == m4a["sha256"])
check("m4a duration 6 s", m4a["formatDurationMs"] == manifest["nominalDurationMs"] == 6000)
check("playlist sha256", digest(hls["playlist"]) == hls["sha256"])
check("init sha256", digest(hls["init"]) == hls["initSha256"])
check("partCount = init + segments", hls["partCount"] == len(hls["segments"]) + 1 and hls["hasInit"])
for segment in hls["segments"]:
    check(segment["path"] + " sha256", digest(segment["path"]) == segment["sha256"])
check("segment sum matches manifest",
      abs(sum(s["durationMs"] for s in hls["segments"]) - hls["segmentSumMs"]) < 0.001)
lines = open(os.path.join(root, hls["playlist"]), encoding="utf-8").read().splitlines()
extinf = [float(line.split(":", 1)[1].rstrip(",")) for line in lines if line.startswith("#EXTINF:")]
maps = [line for line in lines if line.startswith("#EXT-X-MAP")]
forbidden = [line for line in lines if line.startswith(
    ("#EXT-X-BYTERANGE", "#EXT-X-KEY", "#EXT-X-DISCONTINUITY", "#EXT-X-ID3"))]
check("playlist has MAP", len(maps) == 1)
check("playlist segment count", len(extinf) == len(hls["segments"]))
check("playlist duration sum", abs(sum(extinf) * 1000 - hls["segmentSumMs"]) < 0.001)
for line, segment in zip(extinf, hls["segments"]):
    check(os.path.basename(segment["path"]) + " duration",
          abs(line * 1000 - segment["durationMs"]) < 0.001)
check("playlist has no unsupported tags", not forbidden)
check("playlist ends with ENDLIST", lines and lines[-1] == "#EXT-X-ENDLIST")
check("license is CC0", manifest["license"] == "CC0-1.0")

failed = [name for name, ok in checks if not ok]
for name, ok in checks:
    print(("  ok   " if ok else "  FAIL ") + name)
print(f"PASS={len(checks) - len(failed)} FAIL={len(failed)}")
sys.exit(1 if failed else 0)
PYEOF
