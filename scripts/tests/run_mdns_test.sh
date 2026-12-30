#!/usr/bin/env bash
# Host-side mDNS check: run the responder with a fake address, then ask the
# multicast group for the _http._tcp.local PTR record and validate the
# answer (instance name, SRV port, A record).
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"
BIN=/tmp/fiio-mdns-test
LOG=/tmp/fiio-mdns-test.log

gcc -D_GNU_SOURCE -O1 -g -Wall -Wextra -Werror -pthread -I "$ROOT_DIR/app/src" \
    -x c - "$ROOT_DIR/app/src/mdns.c" -o "$BIN" <<'CEOF'
#include "mdns.h"
#include <stdio.h>
#include <unistd.h>

static bool get_addr(char *ip, size_t ip_size, char *iface, size_t iface_size)
{
    snprintf(ip, ip_size, "10.77.0.9");
    snprintf(iface, iface_size, "eth0");
    return true;
}

static int get_port(void)
{
    return 18080;
}

int main(void)
{
    mdns_start(get_addr, get_port);
    sleep(20);
    mdns_stop();
    return 0;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }

"$BIN" > "$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null' EXIT
sleep 1

python3 - <<'PYEOF'
import socket, struct, sys
from time import sleep

s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("", 0))
s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP,
             socket.inet_aton("224.0.0.251") + socket.inet_aton("0.0.0.0"))
s.settimeout(4)

name = b"".join(bytes([len(label)]) + label.encode()
                for label in "_http._tcp.local".split(".")) + b"\x00"
query = struct.pack(">HHHHHH", 0, 0, 1, 0, 0, 0) + name + struct.pack(">HH", 12, 1)

answer = None
for _ in range(6):
    s.sendto(query, ("224.0.0.251", 5353))
    try:
        answer, _addr = s.recvfrom(2048)
        break
    except socket.timeout:
        sleep(0.5)

if answer is None:
    print("  FAIL no mDNS response")
    sys.exit(1)

ancount = struct.unpack(">H", answer[6:8])[0]
if ancount < 3:
    print(f"  FAIL only {ancount} answers")
    sys.exit(1)
if b"FiiO Host" not in answer:
    print("  FAIL instance name missing")
    sys.exit(1)
if struct.pack(">H", 18080) not in answer:
    print("  FAIL SRV port missing")
    sys.exit(1)
if socket.inet_aton("10.77.0.9") not in answer:
    print("  FAIL A record missing")
    sys.exit(1)
print("  ok   mDNS PTR answer: instance + SRV:18080 + A 10.77.0.9")

# Use a private ephemeral source port so only our responder can reply.
probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
probe.connect(("127.0.0.1", 5353))
probe.settimeout(1)
probe.send(query)
reply = probe.recv(2048)
assert reply[2] & 0x80 and b"FiiO Host" in reply
probe.settimeout(0.3)
for packet in (reply, query[:4] + b"\x00\x00" + query[6:],
               query[:2] + b"\x08" + query[3:]):
    probe.send(packet)
    try:
        probe.recv(2048)
    except socket.timeout:
        continue
    raise AssertionError("mDNS answered a response or invalid query")
host = b"\x09fiio-host\x05local\x00"
# Android's one-shot resolver sends a nonzero query ID from an ephemeral port.
lookup = b"\x8a\x19" + query[2:12] + host + struct.pack(">HH", 1, 1)
probe.send(lookup)
reply = probe.recv(2048)
assert reply[:2] == lookup[:2] and reply[12:len(lookup)] == lookup[12:]
assert reply[4:8] == struct.pack(">HH", 1, 1)
assert reply[len(lookup):] == host + struct.pack(">HHIH", 1, 1, 10, 4) + socket.inet_aton("10.77.0.9")
print("  ok   ignores echoed answers and still resolves fiio-host.local")
PYEOF
[ $? -eq 0 ] || exit 1
echo
echo "PASS=1 FAIL=0"