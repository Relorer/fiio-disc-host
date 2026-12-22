#!/usr/bin/env bash
# Host harness: exercise the real update backend's install path (download +
# SHA-256 verify + chmod + backup + rename) against GitHub on ext4.
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

BIN=/tmp/fiio-updates-install
gcc -O1 -g -Wall -Wextra -I "$ROOT_DIR/app/src" -DUPDATES_HAVE_CURL \
    -x c - "$ROOT_DIR/app/src/updates_backend.c" -o "$BIN" -lcurl <<'CEOF'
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
    /* The host build reports APP_VERSION itself, so nothing is ever
     * "available" here; install the first listed release regardless. */
    int pick = u->count > 0 ? 0 : -1;
    for (int i = 0; i < u->count; ++i) {
        printf("  [%d] %-10s avail=%d size=%u\n", i, u->items[i].tag,
               u->items[i].available, u->items[i].size);
    }
    if (pick < 0) {
        printf("no available release\n");
        return 1;
    }
    updates_backend_install(pick);
    wait_idle();
    u = updates_backend();
    printf("install: installed=%d status=%s\n", u->installed,
           u->status ? u->status : "(null)");
    return u->installed ? 0 : 2;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }
"$BIN"
RC=$?
echo "EXIT=$RC"
ls -la /tmp/sdcard/apps/fiio-disc-transmitter/ 2>/dev/null
