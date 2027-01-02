#!/usr/bin/env bash
# Host harness: run the real (libcurl) update backend against GitHub under
# ASan to reproduce the device crash when opening the versions page.
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

which apt-get >/dev/null && dpkg -s libcurl4-openssl-dev >/dev/null 2>&1 || \
    apt-get install -y -qq libcurl4-openssl-dev >/dev/null 2>&1

BIN=/tmp/fiio-updates-harness
gcc -O1 -g -fsanitize=address -fno-omit-frame-pointer -Wall -Wextra \
    -I "$ROOT_DIR/app/src" -DUPDATES_HAVE_CURL \
    -x c - "app/src/json_util.c" "$ROOT_DIR/app/src/updates_backend.c" "$ROOT_DIR/app/src/web_bundle.c" "$ROOT_DIR/app/src/models_bundle.c" -o "$BIN" -lcurl <<'CEOF'
#include "updates_backend.h"
#include <stdio.h>
#include <unistd.h>

int main(void)
{
    updates_backend_check();
    for (int i = 0; i < 60 && updates_backend()->busy; ++i)
        usleep(250 * 1000);
    const updates_t *u = updates_backend();
    printf("busy=%d status=%s count=%d\n", u->busy,
           u->status ? u->status : "(null)", u->count);
    for (int i = 0; i < u->count; ++i)
        printf("  [%d] %-10s avail=%d size=%u digest=%.16s notes=%.30s\n", i,
               u->items[i].tag, u->items[i].available, u->items[i].size,
               u->items[i].digest, u->items[i].notes);
    /* Simulate tapping a release row: install is a no-op path on this build
     * only for demo; skip actual download. Instead re-check twice. */
    updates_backend_check();
    for (int i = 0; i < 60 && updates_backend()->busy; ++i)
        usleep(250 * 1000);
    printf("re-check status=%s count=%d\n",
           updates_backend()->status ? updates_backend()->status : "(null)",
           updates_backend()->count);
    return 0;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }
"$BIN"
echo "EXIT=$?"
