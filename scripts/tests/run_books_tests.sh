#!/usr/bin/env bash
# Host-side Books catalog + OPDS 1.2 integration tests: real HTTP server
# against fictional EPUB/FB2/PDF fixtures (deflate/stored ZIP, Cyrillic,
# XML punctuation, missing art, malformed files, editions, empty share,
# pagination), persistence/restart, grouping edits, rescans, byte-for-byte
# downloads and Basic-auth access control.
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"
BIN="$ROOT_DIR/build/test_books_servers"
mkdir -p "$ROOT_DIR/build"

echo "== make dry-run: Books objects =="
DRY_RUN=$(make -C "$ROOT_DIR/app" -B -n \
    build/book_inflate.o build/book_archive.o build/book_meta.o build/books.o 2>&1) || {
    printf '%s\n' "$DRY_RUN"
    echo "make dry-run failed"
    exit 1
}
if printf '%s\n' "$DRY_RUN" | grep -qF 'src/%.c'; then
    echo "  FAIL make dry-run kept the literal src/%.c prerequisite"
    printf '%s\n' "$DRY_RUN"
    exit 1
fi
for obj in book_inflate book_archive book_meta books; do
    line=$(printf '%s\n' "$DRY_RUN" | grep -F -- "-c src/$obj.c -o build/$obj.o" | head -1)
    if [ -z "$line" ]; then
        echo "  FAIL make did not resolve src/$obj.c -> build/$obj.o"
        printf '%s\n' "$DRY_RUN"
        exit 1
    fi
    flags_ok=1
    case "$line" in *"-D_FILE_OFFSET_BITS=64"*) ;; *) flags_ok=0 ;; esac
    case "$line" in *"-O2"*) ;; *) flags_ok=0 ;; esac
    case "$line" in *"-Wall"*) ;; *) flags_ok=0 ;; esac
    case "$line" in *"-Wextra"*) ;; *) flags_ok=0 ;; esac
    case "$line" in *"-Werror"*) ;; *) flags_ok=0 ;; esac
    if [ "$flags_ok" != 1 ]; then
        echo "  FAIL make flags missing for $obj: $line"
        exit 1
    fi
    echo "  ok   make resolves src/$obj.c -> build/$obj.o with offset and warning flags"
done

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

python3 "$ROOT_DIR/scripts/tests/test_books.py" "$BIN"
