#!/bin/sh
# Fetches the two host libraries the bundled MIPS gcc-8 cc1 needs on modern
# Ubuntu hosts: libmpc.so.3 (apt) and libisl.so.19 (only in the Ubuntu 20.04
# pool; newer distros ship libisl.so.23 with an incompatible soname).
#
# Usage: sh fetch_toolchain_libs.sh <path-to-fiio-disc-podcasts-root>   (run as root)
set -eu
ROOT=${1:?usage: fetch_toolchain_libs.sh <fiio-disc-podcasts-root>}

DEBIAN_FRONTEND=noninteractive apt-get install -y -qq libmpc3 wget >/dev/null 2>&1 || true

if ldd "$ROOT/sdk/toolchain/usr/lib/gcc-cross/mipsel-linux-gnu/8/cc1" 2>/dev/null | grep -q "libisl.so.19 => not found"; then
    cd /tmp
    # focal (20.04) lives on old-releases.ubuntu.com since its EOL.
    URL=$(wget -q -O - http://old-releases.ubuntu.com/ubuntu/pool/main/i/isl/ |
        grep -o 'libisl19_[^"]*_amd64\.deb' | sort -u | tail -1)
    [ -n "$URL" ] || { echo "ERROR: no libisl19 deb found in the Ubuntu pool" >&2; exit 1; }
    echo "fetching $URL"
    wget -q "http://old-releases.ubuntu.com/ubuntu/pool/main/i/isl/$URL" -O libisl19.deb
    rm -rf /tmp/isl19
    dpkg-deb -x libisl19.deb /tmp/isl19
    mkdir -p "$ROOT/sdk/toolchain/usr/lib/x86_64-linux-gnu"
    cp -a /tmp/isl19/usr/lib/x86_64-linux-gnu/libisl.so.19* \
        "$ROOT/sdk/toolchain/usr/lib/x86_64-linux-gnu/"
    echo "installed libisl.so.19 into the toolchain lib dir"
fi

MISSING=$(LD_LIBRARY_PATH="$ROOT/sdk/toolchain/usr/lib/x86_64-linux-gnu" \
    ldd "$ROOT/sdk/toolchain/usr/lib/gcc-cross/mipsel-linux-gnu/8/cc1" 2>/dev/null | grep "not found" || true)
if [ -n "$MISSING" ]; then
    echo "ERROR: cc1 still missing:" >&2
    echo "$MISSING" >&2
    exit 1
fi
echo "toolchain libraries OK"