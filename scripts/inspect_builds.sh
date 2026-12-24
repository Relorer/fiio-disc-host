#!/bin/sh
# Compares the two build outputs (toolchain-sysroot vs firmware-sysroot).
set -eu
READELF=/mnt/c/soft/custom/fiio-disc-host/sdk/toolchain/bin/mips-linux-gnu-readelf
for d in /root/fiio-disc-host/app/build/fiio-disc-host \
         /root/fiio-disc-host-v273-app/build/fiio-disc-host; do
    echo "== $d =="
    file "$d" | sed 's/, BuildID[^,]*, not stripped//'
    "$READELF" -d "$d" | grep -E 'NEEDED|RPATH|RUNPATH' || true
    "$READELF" -V "$d" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -3
    ls -la "$d"
done