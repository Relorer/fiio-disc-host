#!/bin/sh
# Compares the two build outputs (toolchain-sysroot vs firmware-sysroot).
set -eu
READELF=/mnt/c/soft/custom/fiio-disc-transmitter/sdk/toolchain/bin/mips-linux-gnu-readelf
for d in /root/fiio-disc-transmitter/app/build/fiio-disc-transmitter \
         /root/fiio-disc-transmitter-v273-app/build/fiio-disc-transmitter; do
    echo "== $d =="
    file "$d" | sed 's/, BuildID[^,]*, not stripped//'
    "$READELF" -d "$d" | grep -E 'NEEDED|RPATH|RUNPATH' || true
    "$READELF" -V "$d" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -3
    ls -la "$d"
done