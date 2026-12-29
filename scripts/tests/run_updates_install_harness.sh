#!/usr/bin/env bash
# Host harness: exercise the real update backend's install path against GitHub
# on ext4 - download, SHA-256 verify, chmod, backup and rename of the binary,
# plus the release's web bundle: download, verify, unpack and folder swap.
set -eu
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp app/src/{app.h,json_util.h,updates_backend.c,updates_backend.h,localization.h,localization_strings.inc} "$tmp/"
cp app/src/{web_bundle.c,web_bundle.h} "$tmp/"
sed -i "s|/tmp/sdcard|$tmp/card|;s/^#define APP_VERSION .*/#define APP_VERSION \"0.0.0\"/" "$tmp/app.h"
target="$tmp/card/apps/fiio-disc-host/fiio-disc-host"
web="$tmp/card/apps/fiio-disc-host/web"
icon="$tmp/card/apps/fiio-disc-host/icon.png"
mkdir -p "$(dirname "$target")" "$web"
echo original > "$target"
echo before-update > "$web/keep.txt"
printf 'the icon that came off the zip\n' > "$icon"
BIN="$tmp/test"
gcc -O2 -g -Wall -Wextra -I "$tmp" -DUPDATES_HAVE_CURL \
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
