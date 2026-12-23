#!/usr/bin/env bash
# Host harness: exercise the real update backend's install path (download +
# SHA-256 verify + chmod + backup + rename) against GitHub on ext4.
set -eu
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp app/src/{app.h,updates_backend.c,updates_backend.h,localization.h,localization_strings.inc} "$tmp/"
sed -i "s|/tmp/sdcard|$tmp/card|;s/^#define APP_VERSION .*/#define APP_VERSION \"0.0.0\"/" "$tmp/app.h"
target="$tmp/card/apps/fiio-disc-transmitter/fiio-disc-transmitter"
mkdir -p "$(dirname "$target")"
echo original > "$target"
BIN="$tmp/test"
gcc -O2 -g -Wall -Wextra -I "$tmp" -DUPDATES_HAVE_CURL \
    -x c - "$tmp/updates_backend.c" -o "$BIN" -lcurl -pthread -ldl <<'CEOF'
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
    updates_backend_install(pick);
    wait_idle();
    u = updates_backend();
    printf("install: installed=%d status=%s\n", u->installed,
           u->status ? u->status : "(null)");
    return u->installed ? 0 : 2;
}
CEOF
"$BIN"
test -x "$target"
test "$(cat "$target.bak")" = original
test ! -e "$target.part"
