#!/usr/bin/env bash
# Manual debug: run servers and probe with curl. Not part of CI.
set -u
cd "$(dirname "$0")/../.."
SHARE=$(mktemp -d /tmp/fiio-share-XXXXXX)
printf 'hello fiio disc\n' > "$SHARE/hello.txt"
./build/test_servers "$SHARE" 18099 18098 > /tmp/srv.log 2>&1 &
PID=$!
sleep 0.5
echo "--- range ---"
curl -sv -r 6-10 http://127.0.0.1:18099/hello.txt 2>&1 | tail -25
echo "--- put ---"
curl -sv -X PUT --data-binary 'abc' http://127.0.0.1:18099/up.txt 2>&1 | tail -20
echo "--- share ---"
ls -la "$SHARE"
cat /tmp/srv.log
kill "$PID" 2>/dev/null
rm -rf "$SHARE"