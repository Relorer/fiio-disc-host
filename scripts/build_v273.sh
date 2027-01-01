#!/bin/sh
# Release build of fiio-disc-host against the firmware 2.73 sysroot,
# mirroring the flow used for the fiio-disc-podcasts releases:
#
#  - the "n8" compiler from the shared dependency snapshot (NaN2008, glibc
#    2.28, firmware sysroot in deps/target),
#  - prebuilt static LVGL/FreeType from deps/n8,
#  - the compat/v273 startup objects (disc_entry/disc_init, -nostdlib),
#  - only the firmware's own shared libraries are linked explicitly.
#
# Expects the dependency snapshot from the fiio-disc-podcasts project
# (~/fiio-disc-podcasts-deps with n8/, v273/ and target/). Override the
# locations with FIO_DISC_HOST_DEPS / FIO_DISC_HOST_SDK /
# FIO_DISC_HOST_BUILD_DIR.
set -eu

workspace=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
deps=${FIO_DISC_HOST_DEPS:-"$HOME/fiio-disc-podcasts-deps"}
sdk=${FIO_DISC_HOST_SDK:-"$HOME/fiio-disc-host/sdk"}
fw=$deps/v273
n8=$deps/n8
app=${FIO_DISC_HOST_BUILD_DIR:-"$HOME/fiio-disc-host-v273-app"}

if [ ! -x "$n8/bin/cc" ]; then
    echo "ERROR: n8 compiler missing at $n8/bin/cc." >&2
    echo "Restore the dependency snapshot first (see the fiio-disc-podcasts GUIDE.md)." >&2
    exit 1
fi
if [ ! -d "$sdk/third_party/lvgl" ]; then
    # Fall back to the Windows checkout directly.
    sdk=/mnt/c/soft/custom/fiio-disc-host/sdk
fi
if [ ! -d "$sdk/third_party/lvgl" ]; then
    echo "ERROR: SDK not found (looked in $sdk and /mnt/c/soft/custom/fiio-disc-host/sdk)." >&2
    exit 1
fi

mkdir -p "$app/src" "$app/build"
for src in "$workspace"/app/src/*; do
    dst="$app/src/${src##*/}"
    cmp -s "$src" "$dst" || cp "$src" "$dst"
done
for file in Makefile icon.svg app.json; do
    cmp -s "$workspace/app/$file" "$app/$file" || cp "$workspace/app/$file" "$app/$file"
done
if [ -d "$workspace/app/compat" ]; then
    mkdir -p "$app/compat/v273"
    for src in "$workspace"/app/compat/v273/*; do
        dst="$app/compat/v273/${src##*/}"
        cmp -s "$src" "$dst" || cp "$src" "$dst"
    done
fi

cd "$app"
sh -n src/disc-demo.sh

# The web UI ships inside the package (web/ folder). CI runners have node
# preinstalled; local builds may already carry a fresh webapp/dist.
if [ ! -d "$workspace/webapp/dist" ]; then
    ( cd "$workspace/webapp" && npm ci && npm run build )
fi

# The Makefile builds the compat/v273 startup objects (disc_entry/disc_init)
# and links -nostdlib; this script only swaps in the firmware sysroot
# libraries instead of the toolchain's own. The update backend links the
# firmware's libcurl (same set the podcasts backend uses) and ships the host
# CA bundle for TLS.
wave_models=${WAVE_MODELS_DIR:-"$workspace/webapp/work/wave-models/wave-classifiers/v1"}
if [ ! -d "$wave_models" ]; then
    wave_models=""
fi
make -j "${BUILD_JOBS:-4}" package SDK_ROOT="$sdk" CC="$n8/bin/cc" CXX="$n8/bin/cxx" \
    TORRENT_DIR="$workspace/torrent" WEBAPP_DIST="$workspace/webapp/dist" \
    WAVE_MODELS_DIR="$wave_models" ICON_TOOLS="$workspace/scripts/icon" \
    LVGL_LIB="$n8/lvgl/liblvgl.a" FREETYPE_LIB="$n8/freetype/.libs/libfreetype.a" \
    EXTRA_CPPFLAGS="-DUPDATES_HAVE_CURL -DPODCASTS_HAVE_EXPAT -DDISC_USB -I$deps/target/usr/include/mipsel-linux-gnu -I$deps/target/usr/include" \
    EXTRA_LDLIBS="-Wl,-rpath-link,$fw/lib -Wl,-rpath-link,$fw/usr/lib $fw/usr/lib/libcurl.so.4 $fw/usr/lib/libssl.so.1.1 $fw/usr/lib/libcrypto.so.1.1 $fw/usr/lib/libexpat.so.1 $fw/usr/lib/libstdc++.so.6 $fw/lib/libgcc_s.so.1 $fw/lib/libc.so.6 $fw/lib/libm.so.6 $fw/lib/libpthread.so.0 $fw/lib/libdl.so.2"

pkg="$app/build/tfcard/apps/fiio-disc-host"
mkdir -p "$pkg/licenses"
install -m 0644 /etc/ssl/certs/ca-certificates.crt "$pkg/ca-certificates.crt"
install -m 0644 "$sdk/third_party/freetype/FTL.TXT" "$pkg/licenses/FreeType.txt"
install -m 0644 "$sdk/third_party/lvgl/LICENSE" "$pkg/licenses/LVGL.txt"
install -m 0644 "$sdk/third_party/lv_drivers/LICENSE" "$pkg/licenses/LVGL-drivers.txt"

echo
echo "Release package ready: $pkg/"
