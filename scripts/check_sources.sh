#!/bin/sh
# Host-side syntax check of every app/src/*.c against the real glibc headers.
# Used by scripts/check_sources.ps1 and handy inside WSL directly:
#   sh scripts/check_sources.sh
set -u
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
SDK="$ROOT/sdk"
TP="$SDK/third_party"
cd "$ROOT/app/src" || exit 1
fail=0
for f in *.c; do
    out=$(gcc -fsyntax-only -std=gnu11 -Wall -Wextra -Werror \
        -D_GNU_SOURCE -DLV_CONF_INCLUDE_SIMPLE -DLV_LVGL_H_INCLUDE_SIMPLE \
        -DMAKE_SCREEN_RESOLUTION=2 -DMAKE_FBIO_WAITFORVSYNC -DLV_MAKE_BY_MIPS \
        -I"$TP/lvgl/include" -I"$TP/lvgl/include/lvgl/src" \
        -I"$TP/freetype/include/freetype2" \
        -I"$TP/lv_drivers" -I"$TP/lv_drivers/display" -I"$TP/lv_drivers/indev" \
        -I"$SDK/include" -I"$ROOT/app/src" \
        "$f" 2>&1)
    if [ $? -eq 0 ]; then
        echo "OK   $f"
    else
        echo "FAIL $f"
        echo "$out" | sed 's/^/     /'
        fail=1
    fi
done
exit $fail