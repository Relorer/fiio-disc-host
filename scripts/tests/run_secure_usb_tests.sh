#!/bin/bash
set -eu
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sh -n app/src/usb_launch.sh
python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' <app/src/usb_launch.sh >"$work/usb_launch.inc"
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
    test "$(stat -c %a test.pem.ip)" = 600
    openssl x509 -in ip.cer -inform DER -out ip.pem
    openssl verify -CAfile ip.pem -verify_ip 127.0.0.1 -purpose sslserver ip.pem
    python3 - <<'PY'
import socket, ssl, subprocess
from pathlib import Path
for version in (ssl.TLSVersion.TLSv1_2, ssl.TLSVersion.TLSv1_3):
    with subprocess.Popen(["./check", "serve"], stdout=subprocess.PIPE) as server:
        port = int(server.stdout.readline())
        for name, cert in [("fiio-host.local", "test.cer"), ("127.0.0.1", "ip.cer"), ("fiio-host.local", "test.cer")]:
            expected = Path(cert).read_bytes()
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            ctx.maximum_version = version
            ctx.load_verify_locations(cadata=expected)
            with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
                with ctx.wrap_socket(conn, server_hostname=name) as tls:
                    assert tls.getpeercert(binary_form=True) == expected
                    assert tls.recv(2048) == expected
                    print("Verified", name, tls.version(), "and certificate download")
        assert server.wait(timeout=5) == 0
PY
)
