#!/bin/bash
set -eu
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sh -n app/src/usb_launch.sh
python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' <app/src/usb_launch.sh >"$work/usb_launch.inc"
sh -n app/src/usb_storage.sh
python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' <app/src/usb_storage.sh >"$work/usb_storage.inc"
gcc -std=gnu11 -D_GNU_SOURCE -DDISC_USB -Wall -Wextra -Werror -O2 \
    -ffunction-sections -fdata-sections -Wl,--gc-sections \
    -Iapp/src -I"$work" scripts/tests/test_secure_usb.c app/src/pathutil.c \
    -lssl -lcrypto -pthread -o "$work/check"
(
    cd "$work"
    ./check
    openssl x509 -in test.cer -inform DER -out public.pem
    openssl verify -CAfile public.pem -verify_hostname fiio-host.local -purpose sslserver public.pem
    test "$(stat -c %a test.pem)" = 600
)
