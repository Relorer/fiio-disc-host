#!/usr/bin/env bash
# Standalone synthetic tests and benchmark for incremental manifest caching.
set -euo pipefail
cd "$(dirname "$0")/../.."
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/manifest-cache-tests-XXXXXX")
trap 'rm -rf "$TMP_DIR"' EXIT
CC=${CC:-cc}
"$CC" -O2 -g -Wall -Wextra -Werror -pthread -D_GNU_SOURCE \
    -I app/src scripts/tests/test_manifest_stack.c app/src/manifest_cache.c \
    -o "$TMP_DIR/test_manifest_stack"
"$TMP_DIR/test_manifest_stack"
python3 scripts/tests/test_manifest_cache.py
python3 scripts/tests/bench_manifest_cache.py
