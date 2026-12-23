#!/usr/bin/env bash
# Host-side tests for sftp_server.c: compiles the server natively (x86_64),
# starts it against a temporary share and drives it over loopback with the real
# OpenSSH clients — `sftp`: listing, stat, download, upload (guest + PIN auth),
# mkdir/rename/remove/rmdir, chmod and path-traversal containment, plus a
# 1 MiB round trip for the packet windowing; and `scp` (its SFTP backend),
# which checks the exit-status channel request and REALPATH of a missing
# target. Requires the openssh-client package.
#
# Run inside WSL:  bash scripts/tests/run_sftp_tests.sh
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

PORT=${SFTP_PORT:-2222}
SHARE=$(mktemp -d /tmp/fiio-sftp-XXXXXX)
BIN=$ROOT_DIR/build/test_sftp
LOG=$ROOT_DIR/build/test_sftp.log
SETTINGS=/tmp/sdcard/apps/fiio-disc-transmitter/data/link_settings
BATCH=$(mktemp /tmp/sftp-batch-XXXXXX)
SSH_OPTS=(-P "$PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
          -o LogLevel=ERROR -o PreferredAuthentications=none,password)

PASS=0
FAIL=0
ok()  { PASS=$((PASS+1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL $1"; }

stop_server() { pkill -x test_sftp 2>/dev/null; }

cleanup() {
    stop_server
    rm -rf "$SHARE" "$BATCH"
}
trap cleanup EXIT

echo "== compile =="
gcc -O1 -g -Wall -Wextra -Werror -pthread \
    -I "$ROOT_DIR/app/src" \
    "$ROOT_DIR/scripts/tests/test_sftp.c" \
    "$ROOT_DIR/app/src/sftp_server.c" \
    "$ROOT_DIR/app/src/pathutil.c" \
    "$ROOT_DIR/app/src/transfer_stats.c" \
    "$ROOT_DIR/app/src/link_settings.c" \
    -o "$BIN" -ldl || { echo "compile failed"; exit 1; }

echo "== fixtures =="
mkdir -p "$SHARE/subdir/deep" /tmp/sdcard/apps/fiio-disc-transmitter/data
printf 'hello sftp\n' > "$SHARE/hello.txt"
head -c 65536 /dev/urandom > "$SHARE/blob.bin"
head -c 1048576 /dev/urandom > "$SHARE/big.bin"
printf 'nested\n' > "$SHARE/subdir/deep/note.txt"

start_server() {
    stop_server
    sleep 0.2
    ( setsid "$BIN" "$SHARE" "$PORT" >"$LOG" 2>&1 & )
    for _ in $(seq 1 25); do
        grep -q READY "$LOG" 2>/dev/null && return 0
        sleep 0.2
    done
    echo "server did not come up on port $PORT"
    cat "$LOG" 2>/dev/null
    return 1
}

run_batch() {   # $1 = expected rc (0 by default)
    out=$(timeout 30 sftp "${SSH_OPTS[@]}" -b "$BATCH" root@127.0.0.1 2>&1)
    local rc=$?
    [ "$rc" -eq "${1:-0}" ]
}

printf 'http=1\nftp=0\nmdns=1\nsmb=0\nsftp=1\npin_on=0\npin=0000\n' > "$SETTINGS"
start_server || exit 1

echo
echo "== phase 1: guest (PIN off) =="
printf 'pwd\nls\n' > "$BATCH"
if run_batch && printf '%s\n' "$out" | grep -q 'hello.txt' \
   && printf '%s\n' "$out" | grep -q 'subdir'; then
    ok "connect + pwd + ls"
else
    bad "connect + pwd + ls"
    echo "$out" | sed 's/^/       /'
fi

printf 'cd /subdir\npwd\nls\ncd /subdir/deep\nls\ncd /\nls -l\n' > "$BATCH"
hello_size=$(stat -c %s "$SHARE/hello.txt")
if run_batch && printf '%s\n' "$out" | grep -q 'note.txt' \
   && printf '%s\n' "$out" | grep -q 'deep' \
   && printf '%s\n' "$out" | grep -E 'hello\.txt' | grep -q " ${hello_size} "; then
    ok "cd + pwd + ls + ls -l (stat)"
else
    bad "cd + pwd + ls + ls -l (stat)"
    echo "$out" | sed 's/^/       /'
fi

printf 'get /blob.bin /tmp/sftp_dl.bin\n' > "$BATCH"
rm -f /tmp/sftp_dl.bin
if run_batch && cmp -s /tmp/sftp_dl.bin "$SHARE/blob.bin"; then
    ok "download matches"
else
    bad "download matches"
    echo "$out" | sed 's/^/       /'
fi

printf 'put /tmp/sftp_up.bin /uploaded.bin\n' > "$BATCH"
echo "upload via sftp" > /tmp/sftp_up.bin
if run_batch && cmp -s "$SHARE/uploaded.bin" /tmp/sftp_up.bin; then
    ok "upload landed on disk"
else
    bad "upload landed on disk"
    echo "$out" | sed 's/^/       /'
fi

printf 'get /big.bin /tmp/sftp_big.bin\nput /tmp/sftp_big2.bin /big2.bin\n' > "$BATCH"
rm -f /tmp/sftp_big.bin /tmp/sftp_big2.bin
cp "$SHARE/big.bin" /tmp/sftp_big2.bin
if run_batch && cmp -s /tmp/sftp_big.bin "$SHARE/big.bin" \
   && cmp -s "$SHARE/big2.bin" "$SHARE/big.bin"; then
    ok "1 MiB download + upload (windowing)"
else
    bad "1 MiB download + upload (windowing)"
    echo "$out" | sed 's/^/       /'
fi

printf 'mkdir /newdir\nrename /uploaded.bin /newdir/moved.bin\nls /newdir\nrm /newdir/moved.bin\nrm /big2.bin\nrmdir /newdir\n' > "$BATCH"
if run_batch && printf '%s\n' "$out" | grep -q 'moved.bin' \
   && [ ! -e "$SHARE/newdir" ] && [ ! -e "$SHARE/big2.bin" ]; then
    ok "mkdir + rename + rm + rmdir"
else
    bad "mkdir + rename + rm + rmdir"
    echo "$out" | sed 's/^/       /'
fi

printf 'chmod 600 /hello.txt\n' > "$BATCH"
if run_batch && [ "$(stat -c %a "$SHARE/hello.txt")" = "600" ]; then
    ok "chmod (SETSTAT)"
else
    bad "chmod (SETSTAT)"
    echo "$out" | sed 's/^/       /'
fi

echo "nope" > /tmp/sftp_escape.bin
printf 'put /tmp/sftp_escape.bin /../../escape.txt\nls /\n' > "$BATCH"
out=$(timeout 30 sftp "${SSH_OPTS[@]}" -b "$BATCH" root@127.0.0.1 2>&1)
if [ ! -e /tmp/escape.txt ] && [ ! -e "$(dirname "$SHARE")/escape.txt" ]; then
    ok "path traversal stays inside the share"
else
    bad "path traversal stays inside the share"
    echo "$out" | sed 's/^/       /'
fi
rm -f "$SHARE/escape.txt" /tmp/sftp_escape.bin

echo
echo "== scp (SFTP backend: exit-status + REALPATH handling) =="
SCP_OPTS=(-P "$PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
          -o LogLevel=ERROR)
echo "scp upload" > /tmp/sftp_scp_src.txt
rm -f "$SHARE/scped.txt" /tmp/sftp_scp_dl.bin
out=$(timeout 30 scp "${SCP_OPTS[@]}" /tmp/sftp_scp_src.txt root@127.0.0.1:/scped.txt 2>&1)
if [ $? -eq 0 ] && cmp -s "$SHARE/scped.txt" /tmp/sftp_scp_src.txt; then
    ok "scp upload"
else
    bad "scp upload"
    echo "$out" | sed 's/^/       /'
fi

out=$(timeout 30 scp "${SCP_OPTS[@]}" root@127.0.0.1:/big.bin /tmp/sftp_scp_dl.bin 2>&1)
if [ $? -eq 0 ] && cmp -s /tmp/sftp_scp_dl.bin "$SHARE/big.bin"; then
    ok "scp download (1 MiB)"
else
    bad "scp download (1 MiB)"
    echo "$out" | sed 's/^/       /'
fi

rm -rf /tmp/sftp_scp_tree
mkdir -p /tmp/sftp_scp_tree/sub
printf 'a\n' > /tmp/sftp_scp_tree/a.txt
printf 'b\n' > /tmp/sftp_scp_tree/sub/b.txt
out=$(timeout 30 scp -r "${SCP_OPTS[@]}" /tmp/sftp_scp_tree root@127.0.0.1:/scp-tree 2>&1)
if [ $? -eq 0 ] && [ -f "$SHARE/scp-tree/a.txt" ] && [ -f "$SHARE/scp-tree/sub/b.txt" ]; then
    ok "scp -r into a missing target"
else
    bad "scp -r into a missing target"
    echo "$out" | sed 's/^/       /'
fi

echo
echo "== phase 2: PIN on (password auth) =="
printf 'http=1\nftp=0\nmdns=1\nsmb=0\nsftp=1\npin_on=1\npin=4321\n' > "$SETTINGS"
start_server || exit 1

cat > /tmp/sftp_askpass.sh <<'EOF'
#!/bin/sh
printf '%s\n' "${SFTP_PASS:-}"
EOF
chmod +x /tmp/sftp_askpass.sh

askpass() {   # $1 = ok | fail
    out=$(SFTP_PASS="$SFTP_PASS" SSH_ASKPASS=/tmp/sftp_askpass.sh \
          SSH_ASKPASS_REQUIRE=force timeout 30 setsid -w \
          sftp "${SSH_OPTS[@]}" -o BatchMode=no -o NumberOfPasswordPrompts=1 \
          -b "$BATCH" root@127.0.0.1 2>&1)
    local rc=$?
    if [ "${1:-ok}" = ok ]; then
        [ "$rc" -eq 0 ]
    else
        [ "$rc" -ne 0 ]
    fi
}

printf 'ls\nget /hello.txt /tmp/sftp_auth.txt\n' > "$BATCH"
rm -f /tmp/sftp_auth.txt
SFTP_PASS=4321
if askpass && grep -q 'hello sftp' /tmp/sftp_auth.txt; then
    ok "password auth download"
else
    bad "password auth download"
    echo "$out" | sed 's/^/       /'
fi

SFTP_PASS=0000
rm -f /tmp/sftp_auth.txt
if askpass fail; then
    ok "wrong PIN rejected"
else
    bad "wrong PIN rejected"
    echo "$out" | sed 's/^/       /'
fi

SFTP_PASS=4321
printf 'ls\n' > "$BATCH"
out=$(timeout 30 sftp "${SSH_OPTS[@]}" -o BatchMode=yes -b "$BATCH" root@127.0.0.1 2>&1)
if [ $? -ne 0 ]; then
    ok "no-PIN guest rejected while PIN is on"
else
    bad "no-PIN guest rejected while PIN is on"
    echo "$out" | sed 's/^/       /'
fi

stop_server
echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
