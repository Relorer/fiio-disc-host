#!/usr/bin/env python3
"""Native Host /api/clap/index integration tests.

Usage: test_clap_index.py <base-url> <share-dir>
Uses the temporary test share only. Exits nonzero when any check fails.
"""
import http.client
import json
import os
import shutil
import socket
import struct
import sys
import tempfile
import threading
import time
import urllib.parse

base = sys.argv[1]
share = sys.argv[2]
parsed = urllib.parse.urlparse(base)
host = parsed.hostname or "127.0.0.1"
port = parsed.port or 80

clap_dir = os.path.join(share, ".fiio-disc-host")
clap_path = os.path.join(clap_dir, "clap-index.json")

passed = 0
failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok   clap: {name}")
    else:
        failed += 1
        text = f"  FAIL clap: {name}"
        if detail:
            text += f" ({detail})"
        print(text)


def request(method, path, body=None, headers=None):
    connection = http.client.HTTPConnection(host, port, timeout=30)
    if isinstance(body, str):
        body = body.encode("utf-8")
    connection.request(method, path, body=body, headers=headers or {})
    response = connection.getresponse()
    data = response.read()
    hdrs = {key.lower(): value for key, value in response.getheaders()}
    status = response.status
    connection.close()
    return status, hdrs, data


def read_raw(payload, timeout=3.0):
    sock = socket.create_connection((host, port), timeout=10)
    sock.sendall(payload)
    received = b""
    closed = False
    sock.settimeout(timeout)
    try:
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                closed = True
                break
            received += chunk
    except socket.timeout:
        closed = False
    sock.close()
    head, _, response_body = received.partition(b"\r\n\r\n")
    lines = head.split(b"\r\n") if head else []
    code = 0
    if lines:
        parts = lines[0].split()
        if len(parts) > 1 and parts[1].isdigit():
            code = int(parts[1])
    headers = {}
    for line in lines[1:]:
        if b":" in line:
            key, value = line.split(b":", 1)
            headers[key.decode("latin1").strip().lower()] = value.strip().decode("latin1")
    return code, headers, response_body, closed, head.decode("latin1", "replace")


def raw_put(extra_lines=None, body=b"", include_length=True, length_override=None,
            connection="keep-alive"):
    lines = ["PUT /api/clap/index HTTP/1.1", f"Host: {host}",
             f"Connection: {connection}"]
    if include_length:
        length = len(body) if length_override is None else length_override
        lines.append(f"Content-Length: {length}")
    lines.extend(extra_lines or [])
    payload = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + body
    return read_raw(payload)


def read_clap_file():
    with open(clap_path, "rb") as handle:
        return handle.read()


def temp_files():
    if not os.path.isdir(clap_dir):
        return []
    return [name for name in os.listdir(clap_dir) if name.startswith(".fiio-put-")]


def wait_no_temps(timeout=4.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not temp_files():
            return True
        time.sleep(0.05)
    return not temp_files()


def manifest():
    return request("GET", "/api/manifest")


def interrupted_put(extra_lines, declared_length, sent_body):
    lines = ["PUT /api/clap/index HTTP/1.1", f"Host: {host}",
             "Connection: keep-alive", f"Content-Length: {declared_length}"]
    lines.extend(extra_lines)
    payload = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + sent_body
    sock = socket.create_connection((host, port), timeout=10)
    sock.sendall(payload)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    sock.close()


if os.path.exists(clap_path):
    os.unlink(clap_path)

manifest_status, manifest_hdrs, manifest_body = manifest()
manifest_etag = manifest_hdrs.get("etag")
check("manifest baseline available", manifest_status == 200 and bool(manifest_etag),
      str(manifest_status))

# ---- empty GET/HEAD ------------------------------------------------
status, hdrs, body = request("GET", "/api/clap/index")
check("GET missing index returns 204", status == 204 and body == b"", str(status))
check("missing index advertises no-cache", "no-cache" in hdrs.get("cache-control", ""),
      hdrs.get("cache-control", ""))
status, hdrs, body = request("HEAD", "/api/clap/index")
check("HEAD missing index returns 204", status == 204 and body == b"", str(status))
check("empty GET creates nothing", not os.path.exists(clap_path))

# ---- interrupted create leaves no file -----------------------------
interrupted_put(["If-None-Match: *"], 4096, b"x" * 1024)
time.sleep(0.2)
check("interrupted create cleans its temporary file", wait_no_temps())
status, _, body = request("GET", "/api/clap/index")
check("interrupted create leaves index absent", status == 204 and body == b"", str(status))

# ---- create --------------------------------------------------------
p1 = b'{"version":1,"items":[{"id":"a","v":[0.1,0.2]}],"pad":"' + b"A" * 40 + b'"}'
status, hdrs, body = request("PUT", "/api/clap/index", body=p1,
                             headers={"If-None-Match": "*"})
etag1 = hdrs.get("etag")
check("create returns 201 with ETag", status == 201 and bool(etag1),
      f"{status} etag={etag1!r}")
check("created bytes stored on the card", os.path.isfile(clap_path) and read_clap_file() == p1)
check("create leaves no temporary file", not temp_files(), repr(temp_files()))

status, hdrs, body = request("GET", "/api/clap/index")
check("GET returns created bytes", status == 200 and body == p1, str(status))
check("GET returns JSON content type", "application/json" in hdrs.get("content-type", ""),
      hdrs.get("content-type", ""))
check("GET uses no-cache", "no-cache" in hdrs.get("cache-control", ""),
      hdrs.get("cache-control", ""))
check("GET ETag matches PUT response", hdrs.get("etag") == etag1,
      f"{hdrs.get('etag')!r} != {etag1!r}")

status, hdrs, body = request("GET", "/api/clap/index", headers={"Accept-Encoding": "gzip"})
check("GET is never gzip encoded", status == 200 and body == p1 and
      "content-encoding" not in hdrs and "content-encoding" not in
      {key.lower() for key in hdrs}, hdrs.get("content-encoding", ""))

status, hdrs, body = request("HEAD", "/api/clap/index")
check("HEAD returns metadata without body", status == 200 and body == b"" and
      hdrs.get("content-length") == str(len(p1)) and hdrs.get("etag") == etag1,
      f"{status} len={hdrs.get('content-length')} etag={hdrs.get('etag')!r}")

status, hdrs, body = request("GET", "/api/clap/index",
                             headers={"If-None-Match": etag1})
check("conditional GET returns 304", status == 304 and body == b"",
      str(status))

status, hdrs, body = manifest()
check("create leaves manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)

# ---- replace with the same size ------------------------------------
p2 = p1.replace(b'"version":1', b'"version":2').replace(b'"pad":"' + b"A" * 40,
                                                        b'"pad":"' + b"B" * 40)
check("replacement fixture is same size", len(p1) == len(p2) and p1 != p2)
status, hdrs, body = request("PUT", "/api/clap/index", body=p2,
                             headers={"If-Match": etag1})
etag2 = hdrs.get("etag")
check("same-size replace returns 204 with new ETag",
      status == 204 and bool(etag2) and etag2 != etag1,
      f"{status} etag={etag2!r} old={etag1!r}")
check("replacement bytes stored on the card", read_clap_file() == p2)
check("replace leaves no temporary file", not temp_files(), repr(temp_files()))

status, hdrs, body = request("GET", "/api/clap/index")
check("GET sees replaced bytes", status == 200 and body == p2 and
      hdrs.get("etag") == etag2)
status, hdrs, body = request("GET", "/api/clap/index",
                             headers={"If-None-Match": etag1})
check("old ETag no longer matches", status == 200 and body == p2 and
      hdrs.get("etag") == etag2, str(status))
status, hdrs, body = request("GET", "/api/clap/index",
                             headers={"If-None-Match": etag2})
check("new ETag returns 304", status == 304 and body == b"", str(status))
status, hdrs, body = manifest()
check("replace leaves manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)

# ---- two racing PUTs with one old ETag -----------------------------
p3 = b'{"winner":"A","pad":"' + b"a" * 262144 + b'"}'
p4 = b'{"winner":"B","pad":"' + b"b" * 262144 + b'"}'
results = [None, None]
barrier = threading.Barrier(2)


def racing_put(index, payload):
    barrier.wait()
    status, hdrs, body = request("PUT", "/api/clap/index", body=payload,
                                 headers={"If-Match": etag2})
    results[index] = (status, hdrs.get("etag"), payload)


threads = [threading.Thread(target=racing_put, args=(0, p3)),
           threading.Thread(target=racing_put, args=(1, p4))]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
statuses = sorted(result[0] for result in results)
check("racing PUTs have exactly one winner", statuses == [204, 412], repr(statuses))
winner = next((result for result in results if result[0] == 204), None)
loser = next((result for result in results if result[0] == 412), None)
if winner:
    etag3 = winner[1]
    check("winner returned a new ETag", bool(etag3) and etag3 != etag2,
          f"{etag3!r} vs {etag2!r}")
    check("winner bytes are on the card", read_clap_file() == winner[2])
    status, hdrs, body = request("GET", "/api/clap/index")
    check("GET matches the winning body", status == 200 and body == winner[2] and
          hdrs.get("etag") == etag3)
else:
    etag3 = etag2
    check("winner bytes are on the card", False)
check("racing PUTs leave no temporary file", not temp_files(), repr(temp_files()))
check("loser did not overwrite the winner",
      loser is None or read_clap_file() != loser[2])

current_payload = read_clap_file()
status, hdrs, body = manifest()
check("racing PUTs leave manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)

# ---- rejected requests keep the previous file ----------------------
def rejected_unchanged(name, code, expected, closed=None, detail=""):
    ok = code == expected and read_clap_file() == current_payload
    if closed is not None:
        ok = ok and closed
    check(name, ok, detail or f"code={code} expected={expected}")


status, hdrs, body = request("PUT", "/api/clap/index", body=b"no condition")
rejected_unchanged("PUT without condition returns 428", status, 428,
                   detail=f"code={status}")
code, headers, body, closed, _ = raw_put([], body=b"no condition")
rejected_unchanged("428 with unread body closes the connection", code, 428,
                   closed and "close" in headers.get("connection", "").lower(),
                   f"code={code} closed={closed} conn={headers.get('connection')!r}")

status, hdrs, body = request("PUT", "/api/clap/index", body=b"",
                             headers={"If-Match": etag3})
rejected_unchanged("empty body returns 400", status, 400, detail=f"code={status}")
code, headers, body, closed, _ = raw_put(["If-None-Match: *"],
                                         length_override="abc")
rejected_unchanged("invalid Content-Length returns 400 and closes", code, 400,
                   closed, f"code={code} closed={closed}")
code, headers, body, closed, _ = raw_put(["If-None-Match: *", f'If-Match: {etag3}'],
                                         body=b"{}")
rejected_unchanged("both conditions return 400", code, 400, detail=f"code={code}")
code, headers, body, closed, _ = raw_put(['If-None-Match: "not-star"'],
                                         body=b"{}")
rejected_unchanged("non-star If-None-Match returns 400", code, 400,
                   detail=f"code={code}")
code, headers, body, closed, _ = raw_put([f"If-Match: W/{etag3}"], body=b"{}")
rejected_unchanged("weak If-Match returns 400", code, 400, detail=f"code={code}")
code, headers, body, closed, _ = raw_put(["If-Match: *"], body=b"{}")
rejected_unchanged("wildcard If-Match returns 400", code, 400, detail=f"code={code}")

code, headers, body, closed, _ = raw_put(include_length=False,
                                         extra_lines=["If-None-Match: *"])
rejected_unchanged("missing Content-Length returns 411", code, 411,
                   detail=f"code={code}")

status, hdrs, body = request("PUT", "/api/clap/index", body=b"{}",
                             headers={"If-None-Match": "*"})
rejected_unchanged("create over existing file returns 412", status, 412,
                   detail=f"code={status}")
code, headers, body, closed, _ = raw_put([f'If-Match: "0000000000000000"'],
                                         body=b"{}")
rejected_unchanged("wrong If-Match returns 412", code, 412,
                   detail=f"code={code}")
code, headers, body, closed, _ = raw_put([f"If-Match: {etag2}"], body=b"{}")
rejected_unchanged("stale If-Match returns 412 and leaves file", code, 412,
                   detail=f"code={code}")
code, headers, body, closed, _ = raw_put([f"If-Match: {etag2}"], body=b"x" * 64)
rejected_unchanged("412 with unread body closes the connection", code, 412,
                   closed and "close" in headers.get("connection", "").lower(),
                   f"code={code} closed={closed} conn={headers.get('connection')!r}")

code, headers, body, closed, _ = raw_put([f"If-Match: {etag3}"],
                                         length_override=16 * 1024 * 1024 + 1)
rejected_unchanged("oversized Content-Length returns 413", code, 413,
                   detail=f"code={code}")

for method in ("POST", "DELETE"):
    status, hdrs, body = request(method, "/api/clap/index", body=b"")
    rejected_unchanged(f"{method} returns 405", status, 405, detail=f"code={status}")
code, headers, body, closed, _ = read_raw(
    f"PATCH /api/clap/index HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n"
    "Content-Length: 0\r\n\r\n".encode())
rejected_unchanged("PATCH returns 405", code, 405, detail=f"code={code}")

# ---- interrupted replace keeps the old file ------------------------
replacement = b'{"interrupted":true,"pad":"' + b"z" * 8192 + b'"}'
interrupted_put([f"If-Match: {etag3}"], len(replacement), replacement[:1024])
time.sleep(0.2)
check("interrupted replace cleans its temporary file", wait_no_temps())
check("interrupted replace preserves previous bytes", read_clap_file() == current_payload)
status, hdrs, body = request("GET", "/api/clap/index")
check("GET after interrupted replace returns old bytes and ETag",
      status == 200 and body == current_payload and hdrs.get("etag") == etag3,
      f"{status} etag={hdrs.get('etag')!r}")

# ---- symlinks are refused and never followed -----------------------
# Hidden sibling folder inside the share keeps rename on the same card.
outside_dir = tempfile.mkdtemp(prefix=".clap-test-", dir=share)
outside_file = os.path.join(outside_dir, "outside.json")
outside_payload = b'{"outside":true}'
with open(outside_file, "wb") as handle:
    handle.write(outside_payload)
try:
    backup_file = os.path.join(clap_dir, ".clap-index-test-backup")
    os.rename(clap_path, backup_file)
    os.symlink(outside_file, clap_path)
    status, hdrs, body = request("GET", "/api/clap/index")
    check("file symlink is refused", status == 403 and body != outside_payload,
          f"code={status}")
    status, hdrs, body = request("PUT", "/api/clap/index", body=b"{}",
                                 headers={"If-Match": etag3})
    check("PUT through file symlink is refused", status == 403,
          f"code={status}")
    check("file symlink target is unchanged",
          open(outside_file, "rb").read() == outside_payload)
    check("clap path is still the symlink", os.path.islink(clap_path))
    os.unlink(clap_path)
    os.rename(backup_file, clap_path)

    outside_target = os.path.join(outside_dir, "clap-index.json")
    with open(outside_target, "wb") as handle:
        handle.write(outside_payload)
    backup_dir = os.path.join(outside_dir, "saved-dir")
    os.rename(clap_dir, backup_dir)
    os.symlink(outside_dir, clap_dir)
    status, hdrs, body = request("GET", "/api/clap/index")
    check("directory symlink is refused", status == 403 and body != outside_payload,
          f"code={status}")
    status, hdrs, body = request("PUT", "/api/clap/index", body=b"{}",
                                 headers={"If-None-Match": "*"})
    check("PUT through directory symlink is refused", status == 403,
          f"code={status}")
    check("directory symlink target is unchanged",
          open(outside_target, "rb").read() == outside_payload)
    os.unlink(clap_dir)
    os.rename(backup_dir, clap_dir)
finally:
    if os.path.islink(clap_dir):
        os.unlink(clap_dir)
    saved_dir = os.path.join(outside_dir, "saved-dir")
    if not os.path.isdir(clap_dir) and os.path.isdir(saved_dir):
        os.rename(saved_dir, clap_dir)
    if os.path.islink(clap_path):
        os.unlink(clap_path)
    backup_file = os.path.join(clap_dir, ".clap-index-test-backup")
    if os.path.exists(backup_file) and not os.path.exists(clap_path):
        os.rename(backup_file, clap_path)
    shutil.rmtree(outside_dir, ignore_errors=True)

status, hdrs, body = request("GET", "/api/clap/index")
check("index usable after symlink checks", status == 200 and body == current_payload,
      f"code={status}")
etag3 = hdrs.get("etag")
check("index has an ETag after symlink checks", bool(etag3))

# ---- final known payload for restart/auth checks -------------------
final_payload = b'{"version":4,"final":true}'
status, hdrs, body = request("PUT", "/api/clap/index", body=final_payload,
                             headers={"If-Match": etag3})
final_etag = hdrs.get("etag")
check("final controlled replace succeeds", status == 204 and bool(final_etag),
      f"code={status} etag={final_etag!r}")
check("final bytes are on the card", read_clap_file() == final_payload)

# ---- /files stays blind to the hidden index ------------------------
for path in ("/files/.fiio-disc-host",
             "/files/.fiio-disc-host/",
             "/files/.fiio-disc-host/clap-index.json",
             "/files/%2efiio-disc-host/clap-index.json",
             "/files/.fiio-disc-host%2fclap-index.json"):
    status, hdrs, body = request("GET", path)
    check(f"GET {path} is closed", status in (400, 403, 404) and final_payload not in body,
          f"code={status}")
status, hdrs, body = request("GET", "/files/?list=1")
try:
    listing = json.loads(body.decode("utf-8"))
    names = [entry.get("name") for entry in listing.get("entries", [])]
except Exception:
    names = []
    listing = None
check("root file listing hides .fiio-disc-host",
      status == 200 and listing is not None and ".fiio-disc-host" not in names,
      repr(names[:10]))
status, hdrs, body = request("PUT", "/files/.fiio-disc-host/clap-index.json",
                             body=b"blocked")
check("PUT through /files cannot replace the index",
      status in (400, 403, 404, 409) and read_clap_file() == final_payload,
      f"code={status}")

status, hdrs, body = manifest()
check("all operations leave manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)
check("final state leaves no temporary file", not temp_files(), repr(temp_files()))

print(f"PASS={passed} FAIL={failed}")
sys.exit(1 if failed else 0)
