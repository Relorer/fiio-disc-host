#!/bin/sh
# Quick inspection of the built package (run inside WSL or Linux).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
T="$ROOT/app/build/tfcard/apps/fiio-disc-transferer"
READELF="$ROOT/sdk/toolchain/bin/mips-linux-gnu-readelf"
[ -x "$READELF" ] || READELF=readelf
"$READELF" -h "$T/fiio-disc-transferer" | grep -E 'Flags|Entry'
echo === NEEDED/RPATH ===
"$READELF" -d "$T/fiio-disc-transferer" | grep -E 'NEEDED|RPATH|RUNPATH'
echo === package ===
ls -la "$T"
du -sh "$T"