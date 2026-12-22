#!/usr/bin/env bash
# Host-side tests for http_server.c / ftp_server.c / pathutil.c.
# Compiles the servers natively (x86_64), starts them against a temporary
# share, and exercises them with curl and python3 ftplib.
#
# Usage (from WSL):  bash scripts/tests/run_server_tests.sh
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

HTTP_PORT=${HTTP_PORT:-18080}
FTP_PORT=${FTP_PORT:-18021}
SHARE=$(mktemp -d /tmp/fiio-share-XXXXXX)
BIN=$ROOT_DIR/build/test_servers
LOG=$ROOT_DIR/build/test_servers.log

PASS=0
FAIL=0
SERVER_PID=""
ok()   { PASS=$((PASS+1)); echo "  ok   $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL $1"; }

cleanup() {
    [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
    wait "$SERVER_PID" 2>/dev/null
    rm -rf "$SHARE"
}
trap cleanup EXIT

echo "== compile =="
gcc -O1 -g -Wall -Wextra -Werror -pthread \
    -I "$ROOT_DIR/app/src" \
    "$ROOT_DIR/scripts/tests/test_servers.c" \
    "$ROOT_DIR/app/src/http_server.c" \
    "$ROOT_DIR/app/src/ftp_server.c" \
    "$ROOT_DIR/app/src/pathutil.c" \
    "$ROOT_DIR/app/src/transfer_stats.c" \
    "$ROOT_DIR/app/src/link_settings.c" \
    -o "$BIN" || { echo "compile failed"; exit 1; }

echo "== fixtures =="
mkdir -p "$SHARE/Music/Sub"
# The access password stays off for the main phase; the auth phase below
# switches it on and restarts the server.
mkdir -p /tmp/sdcard/apps/fiio-disc-transmitter/data
printf 'http=1\nftp=1\nmdns=0\npin_on=0\n' > /tmp/sdcard/apps/fiio-disc-transmitter/data/link_settings
printf 'hello fiio disc\n'            > "$SHARE/hello.txt"
head -c 1048576 /dev/urandom          > "$SHARE/big.bin"
printf 'sub file\n'                   > "$SHARE/Music/Sub/track.txt"

echo "== start servers =="
"$BIN" "$SHARE" "$HTTP_PORT" "$FTP_PORT" > "$LOG" 2>&1 &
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

H="http://127.0.0.1:$HTTP_PORT"

echo "== http: directory listing =="
BODY=$(curl -s "$H/")
echo "$BODY" | grep -q "hello.txt"        && ok "listing shows hello.txt"        || bad "listing shows hello.txt"
echo "$BODY" | grep -q "Music"            && ok "listing shows Music dir"        || bad "listing shows Music dir"
echo "$BODY" | grep -qi "<html"           && ok "listing is html"                || bad "listing is html"

echo "== http: GET / HEAD / Range =="
curl -s "$H/hello.txt" | grep -q "hello fiio disc" && ok "GET file"             || bad "GET file"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -I "$H/hello.txt")
[ "$CODE" = "200" ]                            && ok "HEAD 200"                 || bad "HEAD 200 (got $CODE)"
LEN=$(curl -s -I "$H/hello.txt" | tr -d '\r' | awk 'tolower($1)=="content-length:"{print $2}')
[ "$LEN" = "16" ]                              && ok "HEAD content-length=16"   || bad "HEAD content-length (got $LEN)"
RANGE=$(curl -s -r 6-9 "$H/hello.txt")
[ "$RANGE" = "fiio" ]                          && ok "Range bytes=6-9"          || bad "Range (got '$RANGE')"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -r 9999999- "$H/hello.txt")
[ "$CODE" = "416" ]                            && ok "unsatisfiable Range 416"  || bad "Range 416 (got $CODE)"

echo "== http: PUT / GET roundtrip =="
curl -s -X PUT --data-binary "uploaded via curl" "$H/uploaded.txt" > /dev/null
grep -q "uploaded via curl" "$SHARE/uploaded.txt" && ok "PUT writes file"      || bad "PUT writes file"
curl -s "$H/uploaded.txt" | grep -q "uploaded via curl" && ok "GET uploaded"   || bad "GET uploaded"

echo "== http: MKCOL / DELETE =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X MKCOL "$H/NewDir/")
[ "$CODE" = "201" ] && ok "MKCOL 201"                    || bad "MKCOL (got $CODE)"
[ -d "$SHARE/NewDir" ] && ok "MKCOL created directory"   || bad "MKCOL created directory"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$H/uploaded.txt")
{ [ "$CODE" = "200" ] || [ "$CODE" = "204" ]; } && ok "DELETE file $CODE"      || bad "DELETE file (got $CODE)"
[ ! -e "$SHARE/uploaded.txt" ] && ok "DELETE removed file" || bad "DELETE removed file"

echo "== http: traversal blocked =="
CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H/../../etc/passwd")
[ "$CODE" = "403" ] || [ "$CODE" = "404" ] || [ "$CODE" = "400" ] && ok "traversal rejected ($CODE)" || bad "traversal (got $CODE)"
CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$H/%2e%2e/%2e%2e/etc/passwd")
[ "$CODE" = "403" ] || [ "$CODE" = "404" ] || [ "$CODE" = "400" ] && ok "encoded traversal rejected ($CODE)" || bad "encoded traversal (got $CODE)"

echo "== http: 404 =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/no-such-file.txt")
[ "$CODE" = "404" ] && ok "404 for missing file" || bad "404 (got $CODE)"

echo "== ftp =="
python3 - "$FTP_PORT" "$SHARE" <<'PYEOF'
import ftplib, io, os, sys

port = int(sys.argv[1])
share = sys.argv[2]
results = []

def check(name, cond):
    results.append((name, bool(cond)))

ftp = ftplib.FTP()
ftp.connect("127.0.0.1", port, timeout=10)
resp = ftp.login("user", "pass")   # any credentials accepted
check("login 2xx", resp.startswith("2"))

listing = []
ftp.retrlines("LIST", listing.append)
check("LIST shows hello.txt", any("hello.txt" in l for l in listing))

buf = io.BytesIO()
ftp.retrbinary("RETR /hello.txt", buf.write)
check("RETR content", buf.getvalue() == b"hello fiio disc\n")

ftp.storbinary("STOR /via-ftp.txt", io.BytesIO(b"written over ftp\n"))
check("STOR wrote file", open(os.path.join(share, "via-ftp.txt"), "rb").read() == b"written over ftp\n")

check("SIZE", ftp.size("/hello.txt") == 16)
mdtm = ftp.sendcmd("MDTM /hello.txt")
check("MDTM 213 response", mdtm.startswith("213 "))

ftp.mkd("/FtpDir")
check("MKD", os.path.isdir(os.path.join(share, "FtpDir")))
ftp.rmd("/FtpDir")
check("RMD", not os.path.exists(os.path.join(share, "FtpDir")))

ftp.rename("/via-ftp.txt", "/renamed.txt")
check("RNFR/RNTO", os.path.exists(os.path.join(share, "renamed.txt"))
                   and not os.path.exists(os.path.join(share, "via-ftp.txt")))

ftp.delete("/renamed.txt")
check("DELE", not os.path.exists(os.path.join(share, "renamed.txt")))

nlst = []
ftp.retrlines("NLST /Music", nlst.append)
check("NLST /Music", "Sub" in nlst)

mlsd = []
ftp.retrlines("MLSD", mlsd.append)
check("MLSD works", len(mlsd) > 0)

# Windows shell pattern: CWD into a folder, then LIST with NO argument must
# list that folder (not the share root). Regression for the Explorer bug
# where every subfolder showed the root contents.
ftp.sendcmd("CWD /Music")
sub = []
ftp.retrlines("LIST", sub.append)
check("bare LIST after CWD lists cwd",
      any("Sub" in l for l in sub) and not any("hello.txt" in l for l in sub))
sub2 = []
ftp.retrlines("NLST", sub2.append)
check("bare NLST after CWD lists cwd", sub2 == ["Sub"])
ftp.sendcmd("CDUP")

opts = ftp.sendcmd("OPTS UTF8 ON")
check("OPTS UTF8 ON accepted", opts.startswith("2"))

# traversal must not escape the root
try:
    listing = []
    ftp.retrlines("LIST /../../etc", listing.append)
    check("traversal contained", not any("passwd" in l for l in listing))
except ftplib.Error:
    check("traversal contained", True)

ftp.quit()

failed = [n for n, okk in results if not okk]
for n, okk in results:
    print(("  ok   " if okk else "  FAIL ") + "ftp: " + n)
sys.exit(1 if failed else 0)
PYEOF
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo "== auth phase =="
printf 'http=1\nftp=1\nmdns=0\npin_on=1\npin=4321\n' > /tmp/sdcard/apps/fiio-disc-transmitter/data/link_settings
kill "$SERVER_PID" 2>/dev/null
wait "$SERVER_PID" 2>/dev/null
"$BIN" "$SHARE" "$HTTP_PORT" "$FTP_PORT" > "$LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
    grep -q READY "$LOG" && break
    sleep 0.1
done
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$H/")
[ "$CODE" = "401" ] && ok "http 401 without credentials" || bad "http 401 (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:4321 "$H/")
[ "$CODE" = "200" ] && ok "http 200 with credentials" || bad "http auth (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u pin:wrong "$H/")
[ "$CODE" = "401" ] && ok "http 401 with wrong password" || bad "http wrong (got $CODE)"
python3 - "$FTP_PORT" <<'PYEOF'
import ftplib, socket, sys
socket.setdefaulttimeout(5)
ftp = ftplib.FTP()
ftp.connect("127.0.0.1", int(sys.argv[1]))
try:
    ftp.login("anonymous", "wrong")
    print("  FAIL ftp: wrong password accepted")
    sys.exit(1)
except ftplib.error_perm:
    print("  ok   ftp: wrong password rejected")
ftp.login("anonymous", "4321")
print("  ok   ftp: correct password accepted")
ftp.quit()
PYEOF
[ $? -eq 0 ] || FAIL=$((FAIL+1))

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]