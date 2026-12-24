#!/bin/sh
# Builds the fiio-disc-host package for the Fiio Snowsky Disc.
#
# Run this INSIDE Linux (WSL2, Docker, or a plain Linux box) from a
# Linux-native copy of this workspace. The MIPS toolchain in sdk/toolchain is
# a Linux x86_64 binary and cannot run on Windows.
#
# Typical flow from Windows (PowerShell):
#
#   wsl -- bash -lc '
#     rm -rf ~/fiio-disc-host
#     mkdir -p ~/fiio-disc-host
#     cp -r /mnt/c/soft/custom/fiio-disc-host/sdk \
#           /mnt/c/soft/custom/fiio-disc-host/app \
#           /mnt/c/soft/custom/fiio-disc-host/scripts ~/fiio-disc-host/
#     mkdir -p ~/fiio-disc-host/webapp
#     cp -r /mnt/c/soft/custom/fiio-disc-host/webapp/dist ~/fiio-disc-host/webapp/
#     bash ~/fiio-disc-host/scripts/build_wsl.sh
#   '
#
# (scripts/wsl_build.ps1 automates exactly that.)
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
APP="$ROOT/app"
SDK="$ROOT/sdk"

case "$(uname -s)" in
Linux*) ;;
*)
    echo "ERROR: build_wsl.sh must run on Linux (WSL2/Docker), got $(uname -s)." >&2
    exit 1
    ;;
esac

if [ ! -x "$SDK/toolchain/bin/mips-linux-gnu-gcc" ]; then
    echo "ERROR: MIPS toolchain missing at sdk/toolchain/bin/mips-linux-gnu-gcc." >&2
    exit 1
fi

# A Windows checkout of the SDK stores the tinyalsa symlinks as 16-20 byte
# text files. Recreate them on Linux so the linker sees the real ELF library.
TINY="$SDK/third_party/tinyalsa/lib"
if [ -f "$TINY/libtinyalsa.so.1.1.1" ]; then
    if [ ! -L "$TINY/libtinyalsa.so.1" ] && grep -q "libtinyalsa.so.1.1.1" "$TINY/libtinyalsa.so.1" 2>/dev/null; then
        ln -sf libtinyalsa.so.1.1.1 "$TINY/libtinyalsa.so.1"
        echo "restored symlink libtinyalsa.so.1 -> libtinyalsa.so.1.1.1"
    fi
    if [ ! -L "$TINY/libtinyalsa.so" ] && grep -q "libtinyalsa.so.1" "$TINY/libtinyalsa.so" 2>/dev/null; then
        ln -sf libtinyalsa.so.1 "$TINY/libtinyalsa.so"
        echo "restored symlink libtinyalsa.so -> libtinyalsa.so.1"
    fi
fi

# The SDK was copied from Windows and may carry CRLF line endings. Only the
# files we compile or execute matter. The toolchain wrappers in toolchain/bin
# have no extension but are /bin/sh scripts — CRLF there breaks the shebang.
if command -v dos2unix >/dev/null 2>&1; then
    dos2unix -q "$APP/src/"*.c "$APP/src/"*.h "$APP/Makefile" "$APP/app.json" "$APP/src/disc-demo.sh" 2>/dev/null || true
else
    for f in "$APP/src/"*.c "$APP/src/"*.h "$APP/Makefile" "$APP/app.json" "$APP/src/disc-demo.sh"; do
        [ -f "$f" ] && sed -i 's/\r$//' "$f"
    done
fi

# gcc with -mnan=2008 (required by firmware 2.73) selects the NaN2008 glibc
# stubs header, which the Debian sysroot in the SDK does not ship. Install
# the vendored copy into the toolchain include tree once.
STUBS_DIR="$SDK/toolchain/usr/mipsel-linux-gnu/include/gnu"
if [ -f "$STUBS_DIR/stubs.h" ] && [ ! -f "$STUBS_DIR/stubs-o32_hard_2008.h" ]; then
    cp "$(dirname "$0")/stubs-o32_hard_2008.h" "$STUBS_DIR/"
    echo "installed stubs-o32_hard_2008.h into the toolchain sysroot"
fi
# Toolchain wrappers (no file extension) are /bin/sh scripts; CRLF there
# breaks the shebang and gcc reports "execv: No such file or directory".
for d in "$SDK/toolchain/bin" "$SDK/toolchain/usr/bin" "$SDK/toolchain/usr/mipsel-linux-gnu/bin"; do
    [ -d "$d" ] || continue
    for f in "$d"/*; do
        [ -f "$f" ] || continue
        head -c 2 "$f" | grep -q '#!' || continue
        sed -i 's/\r$//' "$f"
    done
done

# The bundled gcc-8 cc1 needs host libraries that newer distros dropped:
# libmpc3 (apt) and libisl.so.19 (Ubuntu 20.04 pool only). fetch_toolchain_libs.sh
# fixes both; the toolchain wrapper already prepends its lib dir to LD_LIBRARY_PATH.
if command -v ldd >/dev/null 2>&1 &&
   ldd "$SDK/toolchain/usr/lib/gcc-cross/mipsel-linux-gnu/8/cc1" 2>/dev/null | grep -q "not found"; then
    sh "$(dirname "$0")/fetch_toolchain_libs.sh" "$ROOT" ||
        echo "WARNING: could not fix toolchain libs automatically; the build may fail." >&2
fi

if [ ! -d "$ROOT/webapp/dist" ]; then
    echo "ERROR: webapp/dist missing - the package must carry the web UI." >&2
    echo "Build it first (Windows side): npm ci && npm run build inside webapp/." >&2
    exit 1
fi

make -C "$APP" package
echo "==> Verifying the binary (MIPS, dynamic loader, GLIBC version cap)"
make -C "$APP" verify

# wsl_build.ps1 staged this copy from the Windows workspace; the finished
# package must land back there, next to the sources (app/build/tfcard).
WIN=/mnt/c/soft/custom/fiio-disc-host
if [ "$ROOT" != "$WIN" ] && [ -d "$WIN" ] && [ -d "$APP/build/tfcard" ]; then
    rm -rf "$WIN/app/build/tfcard"
    cp -a "$APP/build/tfcard" "$WIN/app/build/"
    echo "==> Package copied back to $WIN/app/build/tfcard"
fi