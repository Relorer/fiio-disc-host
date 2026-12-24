#!/usr/bin/env bash
# Host-side tests for smb_server.c: compiles the server natively (x86_64),
# starts it against a temporary share and exercises the SMB2 protocol with a
# minimal Python client (negotiate, NTLM session, tree connect, create,
# query-directory, read, write, close) plus an auth phase.
#
# Run inside WSL:  bash scripts/tests/run_smb_tests.sh
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

PORT=${SMB_PORT:-1445}
BIN=$ROOT_DIR/build/test_smb
LOG=$ROOT_DIR/build/test_smb.log

PASS=0
FAIL=0
ok()  { PASS=$((PASS+1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL $1"; }

cleanup() {
    [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
    wait "$SERVER_PID" 2>/dev/null
    rm -rf "$SHARE"
}

echo "== compile =="
gcc -O1 -g -Wall -Wextra -Werror -pthread \
    -I "$ROOT_DIR/app/src" \
    "$ROOT_DIR/scripts/tests/test_smb.c" \
    "$ROOT_DIR/app/src/smb_server.c" \
    "$ROOT_DIR/app/src/pathutil.c" \
    "$ROOT_DIR/app/src/transfer_stats.c" \
    "$ROOT_DIR/app/src/link_settings.c" \
    -o "$BIN" || { echo "compile failed"; exit 1; }

echo "== fixtures =="
SHARE=$(mktemp -d /tmp/fiio-smb-XXXXXX)
mkdir -p "$SHARE/Music/Sub"
mkdir -p /tmp/sdcard/apps/fiio-disc-transmitter/data
printf 'http=1\nftp=1\nmdns=0\npin_on=0\n' > /tmp/sdcard/apps/fiio-disc-transmitter/data/link_settings
printf 'hello smb\n' > "$SHARE/hello.txt"

echo "== phase 1: no PIN, full roundtrip =="
"$BIN" "$SHARE" "$PORT" > "$LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
    grep -q READY "$LOG" && break
    sleep 0.1
done
if ! grep -q READY "$LOG"; then
    cat "$LOG"
    echo "server failed to start"
    exit 1
fi

python3 - "$PORT" "$SHARE" <<'PYEOF' || FAIL=$((FAIL+1))
import os, socket, struct, sys

port, share = int(sys.argv[1]), sys.argv[2]
results = []

def check(name, cond):
    results.append((name, bool(cond)))

class SMB:
    def __init__(self, port):
        self.s = socket.create_connection(("127.0.0.1", port), timeout=10)
        self.msg_id = 0

    def recvall(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.s.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("closed")
            buf += chunk
        return buf

    def request(self, command, payload, session=0, tree=0):
        hdr = bytearray(64)
        hdr[0:4] = b"\xfeSMB"
        struct.pack_into("<HH", hdr, 4, 64, 0)
        struct.pack_into("<H", hdr, 12, command)
        struct.pack_into("<H", hdr, 14, 1)
        self.msg_id += 1
        struct.pack_into("<Q", hdr, 24, self.msg_id)
        struct.pack_into("<I", hdr, 36, tree)
        struct.pack_into("<Q", hdr, 40, session)
        n = 64 + len(payload)
        self.s.sendall(b"\x00" + struct.pack(">I", n)[1:] + bytes(hdr) + payload)
        resp = self.recvall(4)
        ln = (resp[1] << 16) | (resp[2] << 8) | resp[3]
        resp = self.recvall(ln)
        return struct.unpack_from("<I", resp, 8)[0], resp

c = SMB(port)

# negotiate
p = struct.pack("<HHHHI", 36, 5, 0, 0, 0) + b"\x00" * 16
for d in (0x0202, 0x0210, 0x0300, 0x0302, 0x0311):
    p += struct.pack("<H", d)
status, resp = c.request(0x0000, p)
check("negotiate status", status == 0)
dialect = struct.unpack_from("<H", resp, 68)[0]
check("dialect 2.0.2", dialect == 0x0202)

# session setup: NTLM type 1 -> type 2 -> type 3 (guest, PIN off)
ntlm1 = b"NTLMSSP\x00" + struct.pack("<II", 1, 0x00000337)
p = bytearray()
p += struct.pack("<H", 25)
p += bytes([0, 1])
p += struct.pack("<I", 0)
p += struct.pack("<I", 0)
p += struct.pack("<HH", 88, len(ntlm1))
p += struct.pack("<Q", 0)
p += ntlm1
status, resp = c.request(0x0001, bytes(p))
# intermediate SESSION_SETUP reply carries STATUS_MORE_PROCESSING_REQUIRED
check("session type1 status", status == 0xC0000016)
# response layout: SS@64, SessionFlags@66, SecBufferOffset@68, SecBufferLength@70
sec_off = struct.unpack_from("<H", resp, 68)[0]
sec_len = struct.unpack_from("<H", resp, 70)[0]
check("session type2 challenge", sec_len >= 48 and
      resp[sec_off:sec_off+8] == b"NTLMSSP\x00" and
      struct.unpack_from("<I", resp, sec_off+8)[0] == 2)

t3 = bytearray(64)
t3[0:8] = b"NTLMSSP\x00"
struct.pack_into("<I", t3, 8, 3)
struct.pack_into("<I", t3, 60, 0x00000337)
p = bytearray()
p += struct.pack("<H", 25)
p += bytes([0, 1])
p += struct.pack("<I", 0)
p += struct.pack("<I", 0)
p += struct.pack("<HH", 88, len(t3))
p += struct.pack("<Q", 0)
p += t3
status, resp = c.request(0x0001, bytes(p), session=0x1234abcd)
check("session type3 guest accepted", status == 0)
# response layout: SS@64, SessionFlags@66, SecBufferOffset@68, SecBufferLength@70
check("guest session carries SMB2_SESSION_FLAG_IS_GUEST",
      struct.unpack_from("<H", resp, 66)[0] == 1)

# tree connect
p = bytearray()
p += struct.pack("<HHHH", 9, 0, 72, 4)
p += "\\\\".encode("utf-16-le")
status, resp = c.request(0x0003, bytes(p), session=0x1234abcd)
check("tree connect", status == 0)
TREE = 0x11223344

def create(name, disp, opts, access=0xC0000003):
    n16 = name.encode("utf-16-le")
    p = bytearray(116)
    struct.pack_into("<H", p, 0, 57)
    struct.pack_into("<I", p, 24, access)
    struct.pack_into("<I", p, 36, disp)
    struct.pack_into("<I", p, 40, opts)
    struct.pack_into("<H", p, 44, 64 + 116)
    struct.pack_into("<H", p, 46, len(n16))
    p += n16
    return c.request(0x0005, bytes(p), session=0x1234abcd, tree=TREE)

# list the share root
status, resp = create("\\\\", 1, 1)
check("open root", status == 0)
root_vol = struct.unpack_from("<Q", resp, 136)[0]
p = bytearray(96)
struct.pack_into("<H", p, 0, 33)
p[2] = 3
struct.pack_into("<I", p, 4, 0)
struct.pack_into("<Q", p, 16, root_vol)
struct.pack_into("<H", p, 24, 64 + 96)
struct.pack_into("<H", p, 26, 2)
struct.pack_into("<I", p, 28, 65536)
p += "*".encode("utf-16-le")
status, resp = c.request(0x000E, bytes(p), session=0x1234abcd, tree=TREE)
check("query directory status", status == 0)
names = []
off = struct.unpack_from("<H", resp, 66)[0]
total = struct.unpack_from("<I", resp, 68)[0]
end = off + total
while off < end:
    nxt = struct.unpack_from("<I", resp, off)[0]
    # FILE_BOTH_DIRECTORY_INFORMATION: FileNameLength @60, name @94.
    nlen = struct.unpack_from("<I", resp, off + 60)[0]
    names.append(resp[off + 94:off + 94 + nlen].decode("utf-16-le"))
    if not nxt:
        break
    off += nxt
check("root lists hello.txt", any(n == "hello.txt" for n in names))
check("root lists Music", any(n == "Music" for n in names))

# create + write + read + close a file
status, resp = create("\\smb_test.txt", 3, 0)
check("create file", status == 0)
vol = struct.unpack_from("<Q", resp, 136)[0]
data = b"hello over smb\n"
p = bytearray(112)
struct.pack_into("<H", p, 0, 49)
struct.pack_into("<H", p, 2, 64 + 112)
struct.pack_into("<I", p, 4, len(data))
struct.pack_into("<Q", p, 8, 0)
struct.pack_into("<Q", p, 24, vol)
p += data
status, resp = c.request(0x0009, bytes(p), session=0x1234abcd, tree=TREE)
check("write status", status == 0)
check("write landed on disk",
      open(os.path.join(share, "smb_test.txt"), "rb").read() == data)
p = bytearray(112)
struct.pack_into("<H", p, 0, 49)
struct.pack_into("<I", p, 4, 4096)
struct.pack_into("<Q", p, 8, 0)
struct.pack_into("<Q", p, 24, vol)
status, resp = c.request(0x0008, bytes(p), session=0x1234abcd, tree=TREE)
check("read status", status == 0)
dlen = struct.unpack_from("<I", resp, 68)[0]
check("read content", resp[80:80+dlen] == data)

# create a directory
status, resp = create("\\SmbDir", 2, 1)
check("create directory", status == 0)
check("directory on disk", os.path.isdir(os.path.join(share, "SmbDir")))

# close everything
for v in (root_vol, vol):
    p = bytearray(88)
    struct.pack_into("<H", p, 0, 24)
    struct.pack_into("<Q", p, 16, v)
    c.request(0x0006, bytes(p), session=0x1234abcd, tree=TREE)

neg = struct.pack("<HHHHI", 36, 5, 0, 0, 0) + b"\x00" * 16 + struct.pack("<H", 0x0202)

# A client that answers with NTLM (even a garbage response) while the PIN is
# off gets a normal, non-guest session: the IS_GUEST flag stays clear.
c2 = SMB(port)
c2.request(0x0000, neg)
t3 = bytearray(64)
t3[0:8] = b"NTLMSSP\x00"
struct.pack_into("<I", t3, 8, 3)
struct.pack_into("<HH", t3, 20, 32, 32)  # NTLM response len/max
struct.pack_into("<I", t3, 24, 64)       # ... right after the header
p = (struct.pack("<H", 25) + bytes([0, 1]) + struct.pack("<II", 0, 0) +
     struct.pack("<HH", 88, 64 + 32) + struct.pack("<Q", 0) + t3 + b"\xAA" * 32)
status, resp = c2.request(0x0001, bytes(p), session=0x1234abcd)
check("NTLM-answering session accepted with PIN off", status == 0)
check("NTLM-answering session is not flagged guest",
      struct.unpack_from("<H", resp, 66)[0] == 0)

# An anonymous probe without any NTLM token (a client trying guest logon
# first) completes as guest instead of bouncing to a credential prompt.
c3 = SMB(port)
c3.request(0x0000, neg)
p = (struct.pack("<H", 25) + bytes([0, 1]) + struct.pack("<II", 0, 0) +
     struct.pack("<HH", 88, 16) + struct.pack("<Q", 0) +
     b"\x30\x0e\x30\x0c\x06\x06\x2b\x06\x01\x04\x01\x82\x37\x02\x02\x0a")
status, resp = c3.request(0x0001, bytes(p))
check("anonymous probe accepted as guest with PIN off", status == 0)
check("anonymous probe flagged guest",
      struct.unpack_from("<H", resp, 66)[0] == 1)

failed = [n for n, good in results if not good]
for n, good in results:
    print(("  ok   " if good else "  FAIL ") + "smb: " + n)
sys.exit(1 if failed else 0)
PYEOF

echo "== phase 2: PIN on, guest rejected =="
printf 'http=1\nftp=1\nmdns=0\npin_on=1\npin=4321\n' > /tmp/sdcard/apps/fiio-disc-transmitter/data/link_settings
kill "$SERVER_PID" 2>/dev/null
wait "$SERVER_PID" 2>/dev/null
"$BIN" "$SHARE" "$PORT" > "$LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
    grep -q READY "$LOG" && break
    sleep 0.1
done

python3 - "$PORT" <<'PYEOF' || FAIL=$((FAIL+1))
import socket, struct, sys

port = int(sys.argv[1])

s = socket.create_connection(("127.0.0.1", port), timeout=10)

def recvall(n):
    buf = b""
    while len(buf) < n:
        chunk = s.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("closed")
        buf += chunk
    return buf

def request(command, payload):
    hdr = bytearray(64)
    hdr[0:4] = b"\xfeSMB"
    struct.pack_into("<HH", hdr, 4, 64, 0)
    struct.pack_into("<H", hdr, 12, command)
    struct.pack_into("<H", hdr, 14, 1)
    n = 64 + len(payload)
    s.sendall(b"\x00" + struct.pack(">I", n)[1:] + bytes(hdr) + payload)
    resp = recvall(4)
    ln = (resp[1] << 16) | (resp[2] << 8) | resp[3]
    return struct.unpack_from("<I", recvall(ln), 8)[0]

p = struct.pack("<HHHHI", 36, 1, 0, 0, 0) + b"\x00" * 16 + struct.pack("<H", 0x0202)
status = request(0, p)
print("  ok   smb: negotiate with PIN on" if status == 0 else "  FAIL smb: negotiate with PIN on")

ntlm1 = b"NTLMSSP\x00" + struct.pack("<II", 1, 0x00000337)
p = struct.pack("<HBB", 25, 0, 1) + struct.pack("<II", 0, 0) + struct.pack("<HH", 88, len(ntlm1)) + struct.pack("<Q", 0) + ntlm1
request(1, p)

t3 = bytearray(64)
t3[0:8] = b"NTLMSSP\x00"
struct.pack_into("<I", t3, 8, 3)
status = request(1, struct.pack("<HBB", 25, 0, 1) + struct.pack("<II", 0, 0) +
                 struct.pack("<HH", 88, len(t3)) + struct.pack("<Q", 0) + bytes(t3))
ok_guest = status != 0
print(("  ok   " if ok_guest else "  FAIL ") + "smb: empty guest rejected with PIN on (status 0x%08X)" % status)

# An anonymous probe (security buffer without any NTLM token) is rejected too.
status = request(1, struct.pack("<HBB", 25, 0, 1) + struct.pack("<II", 0, 0) +
                 struct.pack("<HH", 88, 16) + struct.pack("<Q", 0) +
                 b"\x30\x0e" + b"\x00" * 14)
ok_probe = status != 0
print(("  ok   " if ok_probe else "  FAIL ") + "smb: anonymous probe rejected with PIN on (status 0x%08X)" % status)
sys.exit(0 if ok_guest and ok_probe else 1)
PYEOF

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]