#!/usr/bin/env bash
# Manual end-to-end check of smb_server.c against the real Samba smbclient.
#
# Starts the test server (if not already running) against a throwaway share and
# drives it with the real smbclient over loopback: guest listing, file get,
# file put, and a directory listing. Run inside WSL:
#     bash scripts/tests/run_smb_client_manual.sh
#
# Unlike run_smb_tests.sh (which speaks raw SMB2 from Python and skips SPNEGO
# framing), this exercises the real Windows/Samba client stack, so it is the
# acceptance test for SPNEGO + NTLM session setup.
set -u

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
PORT=${SMB_PORT:-445}
SHARE=${SMB_SHARE:-/tmp/smbshare}
BIN="$ROOT_DIR/build/test_smb"
LOG=/tmp/smb_manual_server.log
SETTINGS=/tmp/sdcard/apps/fiio-disc-transmitter/data/link_settings

PASS=0
FAIL=0
ok() { PASS=$((PASS+1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL $1"; }

# ---------------------------------------------------------------- share ----
rm -rf "$SHARE"
mkdir -p "$SHARE/subdir"
echo "hello fiio smb" > "$SHARE/hello.txt"
head -c 4096 /dev/urandom > "$SHARE/blob.bin"

# ---------------------------------------------------------------- server ----
# PIN off => any credential is accepted (guest), matching the FTP model.
mkdir -p "$(dirname "$SETTINGS")"
printf 'http=1\nftp=1\nmdns=1\nsmb=1\npin_on=0\npin=0000\n' > "$SETTINGS"

if ! ss -ltn 2>/dev/null | grep -q ":$PORT "; then
    ( cd "$ROOT_DIR" && setsid ./build/test_smb "$SHARE" "$PORT" >/tmp/smb_manual_server.log 2>&1 & )
    for _ in $(seq 1 20); do
        grep -q READY /tmp/smb_manual_server.log 2>/dev/null && break
        sleep 0.2
    done
fi
if ! ss -ltn 2>/dev/null | grep -q ":$PORT "; then
    echo "server did not come up on port $PORT"
    cat /tmp/smb_manual_server.log 2>/dev/null
    exit 1
fi

# ------------------------------------------------------------- smbclient ----
run() { # run <desc> <smbclient args...>
    local desc="$1"; shift
    out=$(smbclient "$@" 2>&1)
    rc=$?
    if [ $rc -eq 0 ]; then ok "$desc"; else FAIL=$((FAIL+1)); echo "  FAIL $desc (rc=$rc)"; echo "$out" | sed 's/^/       /'; fi
}

echo "== phase 1: guest (PIN off) =="
run "negotiate + session + tree connect + ls" \
    -N -m SMB2 "//127.0.0.1/fiio" -c 'ls'
echo "$out"

# List recursively and confirm both entries show up.
ls_out=$(smbclient -N -m SMB2 //127.0.0.1/fiio -c 'ls' 2>&1)
echo "$ls_out" | grep -q 'hello.txt' && ok "ls shows hello.txt" || { FAIL=$((FAIL+1)); echo "  FAIL ls shows hello.txt"; }
echo "$ls_out" | grep -qE 'subdir|DIR' && ok "ls shows subdir" || { FAIL=$((FAIL+1)); echo "  FAIL ls shows subdir"; }

# Download a file and compare bytes.
rm -f /tmp/smb_dl.bin
smbclient -N -m SMB2 //127.0.0.1/fiio -c 'prompt off; get blob.bin /tmp/smb_dl.bin' >/dev/null 2>&1
if [ -f /tmp/smb_dl.bin ] && cmp -s /tmp/smb_dl.bin "$SHARE/blob.bin"; then
    ok "downloaded blob.bin matches"
else
    FAIL=$((FAIL+1)); echo "  FAIL downloaded blob.bin mismatch"
fi

# Upload a file and confirm it lands on disk with identical bytes.
smbclient -N -m SMB2 //127.0.0.1/fiio -c 'prompt off; put /tmp/smb_dl.bin uploaded.bin' >/dev/null 2>&1
if [ -f "$SHARE/uploaded.bin" ] && cmp -s "$SHARE/uploaded.bin" "$SHARE/blob.bin"; then
    ok "upload landed on disk"
else
    FAIL=$((FAIL+1)); echo "  FAIL upload landed on disk"
fi

# Delete through the client (FILE_DELETE_ON_CLOSE).
smbclient -N -m SMB2 //127.0.0.1/fiio -c 'del uploaded.bin' >/dev/null 2>&1
if [ ! -e "$SHARE/uploaded.bin" ]; then
    ok "delete removed uploaded.bin"
else
    FAIL=$((FAIL+1)); echo "  FAIL delete removed uploaded.bin"
fi

# Make and remove a directory.
smbclient -N -m SMB2 //127.0.0.1/fiio -c 'mkdir newdir' >/dev/null 2>&1
if [ -d "$SHARE/newdir" ]; then
    ok "mkdir created newdir"
else
    FAIL=$((FAIL+1)); echo "  FAIL mkdir created newdir"
fi

echo
echo "== phase 2: PIN on, NTLMv2 + SMB2 signing =="
pkill -x test_smb 2>/dev/null || true
sleep 0.2
printf 'http=1\nftp=1\nmdns=1\nsmb=1\npin_on=1\npin=4321\n' > "$SETTINGS"
( cd "$ROOT_DIR" && setsid ./build/test_smb "$SHARE" "$PORT" >/tmp/smb_manual_server.log 2>&1 & )
for _ in $(seq 1 20); do
    grep -q READY /tmp/smb_manual_server.log 2>/dev/null && break
    sleep 0.2
done

out=$(smbclient -m SMB2 -U 'root%4321' //127.0.0.1/fiio -c 'ls' 2>&1)
if [ $? -eq 0 ] && printf '%s\n' "$out" | grep -q 'hello.txt'; then
    ok "authenticated ls with PIN"
else
    FAIL=$((FAIL+1)); echo "  FAIL authenticated ls with PIN"; echo "$out" | sed 's/^/       /'
fi
out=$(smbclient -m SMB2 -U 'root%4321' //127.0.0.1/fiio -c 'get blob.bin /tmp/smb_auth_dl.bin' 2>&1)
if [ $? -eq 0 ] && cmp -s /tmp/smb_auth_dl.bin "$SHARE/blob.bin"; then
    ok "authenticated download matches"
else
    FAIL=$((FAIL+1)); echo "  FAIL authenticated download matches"; echo "$out" | sed 's/^/       /'
fi
if smbclient -m SMB2 -U 'root%0000' //127.0.0.1/fiio -c 'ls' >/dev/null 2>&1; then
    FAIL=$((FAIL+1)); echo "  FAIL wrong PIN rejected"
else
    ok "wrong PIN rejected"
fi

pkill -x test_smb 2>/dev/null || true

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]