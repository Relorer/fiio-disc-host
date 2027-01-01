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

gcc -O1 -g -Wall -Wextra -Werror -pthread -D_GNU_SOURCE \
    -I "$ROOT_DIR/app/src" \
    "$ROOT_DIR/scripts/tests/test_servers.c" \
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
    -ldl -lm \
    -o "$BIN" || { echo "compile failed"; exit 1; }

python3 "$ROOT_DIR/scripts/tests/test_books.py" "$BIN"
