#!/usr/bin/env python3
"""Native Host /api/wave/index integration tests.

Usage: test_wave_index.py <base-url> <share-dir>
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
import time
import urllib.parse

base = sys.argv[1]
share = sys.argv[2]
parsed = urllib.parse.urlparse(base)
host = parsed.hostname or "127.0.0.1"
port = parsed.port or 80

index_dir = os.path.join(share, ".fiio-disc-host")
clap_path = os.path.join(index_dir, "clap-index.json")
wave_path = os.path.join(index_dir, "wave-index.json")

passed = 0
failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok   wave: {name}")
    else:
        failed += 1
        text = f"  FAIL wave: {name}"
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
            connection="keep-alive", path="/api/wave/index"):
    lines = [f"PUT {path} HTTP/1.1", f"Host: {host}",
             f"Connection: {connection}"]
    if include_length:
        length = len(body) if length_override is None else length_override
        lines.append(f"Content-Length: {length}")
    lines.extend(extra_lines or [])
    payload = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + body
    return read_raw(payload)


def read_wave_file():
    with open(wave_path, "rb") as handle:
        return handle.read()


def temp_files():
    if not os.path.isdir(index_dir):
        return []
    return [name for name in os.listdir(index_dir) if name.startswith(".fiio-put-")]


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
    lines = ["PUT /api/wave/index HTTP/1.1", f"Host: {host}",
             "Connection: keep-alive", f"Content-Length: {declared_length}"]
    lines.extend(extra_lines)
    payload = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + sent_body
    sock = socket.create_connection((host, port), timeout=10)
    sock.sendall(payload)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    sock.close()


if os.path.lexists(wave_path):
    os.unlink(wave_path)
clap_baseline = None
clap_baseline_etag = None
if os.path.isfile(clap_path):
    with open(clap_path, "rb") as handle:
        clap_baseline = handle.read()
    status, hdrs, body = request("GET", "/api/clap/index")
    if status == 200 and body == clap_baseline:
        clap_baseline_etag = hdrs.get("etag")

manifest_status, manifest_hdrs, manifest_body = manifest()
manifest_etag = manifest_hdrs.get("etag")
check("manifest baseline available", manifest_status == 200 and bool(manifest_etag),
      str(manifest_status))

# ---- empty GET/HEAD ------------------------------------------------
status, hdrs, body = request("GET", "/api/wave/index")
check("GET missing index returns 204", status == 204 and body == b"", str(status))
check("missing index advertises no-cache", "no-cache" in hdrs.get("cache-control", ""),
      hdrs.get("cache-control", ""))
status, hdrs, body = request("HEAD", "/api/wave/index")
check("HEAD missing index returns 204", status == 204 and body == b"", str(status))
check("empty GET creates nothing", not os.path.exists(wave_path))

# ---- interrupted create leaves no file -----------------------------
interrupted_put(["If-None-Match: *"], 4096, b"x" * 1024)
time.sleep(0.2)
check("interrupted create cleans its temporary file", wait_no_temps())
status, _, body = request("GET", "/api/wave/index")
check("interrupted create leaves index absent", status == 204 and body == b"", str(status))

# ---- create --------------------------------------------------------
p1 = b'{"format":"wave-index","tracks":{"a":1},"pad":"' + b"A" * 40 + b'"}'
status, hdrs, body = request("PUT", "/api/wave/index", body=p1,
                             headers={"If-None-Match": "*"})
etag1 = hdrs.get("etag")
check("create returns 201 with ETag", status == 201 and bool(etag1),
      f"{status} etag={etag1!r}")
check("created bytes stored on the card", os.path.isfile(wave_path) and read_wave_file() == p1)
check("create leaves no temporary file", not temp_files(), repr(temp_files()))
if clap_baseline is not None:
    with open(clap_path, "rb") as handle:
        check("wave create leaves clap file untouched", handle.read() == clap_baseline)

status, hdrs, body = request("GET", "/api/wave/index")
check("GET returns created bytes", status == 200 and body == p1, str(status))
check("GET returns JSON content type", "application/json" in hdrs.get("content-type", ""),
      hdrs.get("content-type", ""))
check("GET uses no-cache", "no-cache" in hdrs.get("cache-control", ""),
      hdrs.get("cache-control", ""))
check("GET ETag matches PUT response", hdrs.get("etag") == etag1,
      f"{hdrs.get('etag')!r} != {etag1!r}")

status, hdrs, body = request("GET", "/api/wave/index", headers={"Accept-Encoding": "gzip"})
check("GET is never gzip encoded", status == 200 and body == p1 and
      "content-encoding" not in {key.lower() for key in hdrs},
      hdrs.get("content-encoding", ""))

status, hdrs, body = request("HEAD", "/api/wave/index")
check("HEAD returns metadata without body", status == 200 and body == b"" and
      hdrs.get("content-length") == str(len(p1)) and hdrs.get("etag") == etag1,
      f"{status} len={hdrs.get('content-length')} etag={hdrs.get('etag')!r}")

status, hdrs, body = request("GET", "/api/wave/index",
                             headers={"If-None-Match": etag1})
check("conditional GET returns 304", status == 304 and body == b"",
      str(status))

status, hdrs, body = manifest()
check("create leaves manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)

# ---- replace with the same size ------------------------------------
p2 = p1.replace(b'"tracks":{"a":1}', b'"tracks":{"b":2}').replace(
    b'"pad":"' + b"A" * 40, b'"pad":"' + b"B" * 40)
check("replacement fixture is same size", len(p1) == len(p2) and p1 != p2)
status, hdrs, body = request("PUT", "/api/wave/index", body=p2,
                             headers={"If-Match": etag1})
etag2 = hdrs.get("etag")
check("same-size replace returns 204 with new ETag",
      status == 204 and bool(etag2) and etag2 != etag1,
      f"{status} etag={etag2!r} old={etag1!r}")
check("replacement bytes stored on the card", read_wave_file() == p2)
check("replace leaves no temporary file", not temp_files(), repr(temp_files()))

status, hdrs, body = request("GET", "/api/wave/index")
check("GET sees replaced bytes", status == 200 and body == p2 and
      hdrs.get("etag") == etag2)
status, hdrs, body = request("GET", "/api/wave/index",
                             headers={"If-None-Match": etag1})
check("old ETag no longer matches", status == 200 and body == p2 and
      hdrs.get("etag") == etag2, str(status))
status, hdrs, body = request("GET", "/api/wave/index",
                             headers={"If-None-Match": etag2})
check("new ETag returns 304", status == 304 and body == b"", str(status))
status, hdrs, body = manifest()
check("replace leaves manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)

# ---- rejected requests keep the previous file ----------------------
def rejected_unchanged(name, code, expected, closed=None, detail=""):
    ok = code == expected and read_wave_file() == p2
    if closed is not None:
        ok = ok and closed
    check(name, ok, detail or f"code={code} expected={expected}")


status, hdrs, body = request("PUT", "/api/wave/index", body=b"no condition")
rejected_unchanged("PUT without condition returns 428", status, 428,
                   detail=f"code={status}")
code, headers, body, closed, _ = raw_put([], body=b"no condition")
rejected_unchanged("428 with unread body closes the connection", code, 428,
                   closed and "close" in headers.get("connection", "").lower(),
                   f"code={code} closed={closed} conn={headers.get('connection')!r}")

status, hdrs, body = request("PUT", "/api/wave/index", body=b"",
                             headers={"If-Match": etag2})
rejected_unchanged("empty body returns 400", status, 400, detail=f"code={status}")
code, headers, body, closed, _ = raw_put(["If-None-Match: *"],
                                         length_override="abc")
rejected_unchanged("invalid Content-Length returns 400 and closes", code, 400,
                   closed, f"code={code} closed={closed}")
code, headers, body, closed, _ = raw_put(["If-None-Match: *", f'If-Match: {etag2}'],
                                         body=b"{}")
rejected_unchanged("both conditions return 400", code, 400, detail=f"code={code}")
code, headers, body, closed, _ = raw_put(['If-None-Match: "not-star"'],
                                         body=b"{}")
rejected_unchanged("non-star If-None-Match returns 400", code, 400,
                   detail=f"code={code}")
code, headers, body, closed, _ = raw_put([f"If-Match: W/{etag2}"], body=b"{}")
rejected_unchanged("weak If-Match returns 400", code, 400, detail=f"code={code}")
code, headers, body, closed, _ = raw_put(["If-Match: *"], body=b"{}")
rejected_unchanged("wildcard If-Match returns 400", code, 400, detail=f"code={code}")

code, headers, body, closed, _ = raw_put(include_length=False,
                                         extra_lines=["If-None-Match: *"])
rejected_unchanged("missing Content-Length returns 411", code, 411,
                   detail=f"code={code}")

status, hdrs, body = request("PUT", "/api/wave/index", body=b"{}",
                             headers={"If-None-Match": "*"})
rejected_unchanged("create over existing file returns 412", status, 412,
                   detail=f"code={status}")
code, headers, body, closed, _ = raw_put(['If-Match: "0000000000000000"'],
                                         body=b"{}")
rejected_unchanged("wrong If-Match returns 412", code, 412,
                   detail=f"code={code}")
code, headers, body, closed, _ = raw_put([f"If-Match: {etag1}"], body=b"{}")
rejected_unchanged("stale If-Match returns 412 and leaves file", code, 412,
                   detail=f"code={code}")
code, headers, body, closed, _ = raw_put([f"If-Match: {etag1}"], body=b"x" * 64)
rejected_unchanged("412 with unread body closes the connection", code, 412,
                   closed and "close" in headers.get("connection", "").lower(),
                   f"code={code} closed={closed} conn={headers.get('connection')!r}")

code, headers, body, closed, _ = raw_put([f"If-Match: {etag2}"],
                                         length_override=16 * 1024 * 1024 + 1)
rejected_unchanged("oversized Content-Length returns 413", code, 413,
                   detail=f"code={code}")

for method in ("POST", "DELETE"):
    status, hdrs, body = request(method, "/api/wave/index", body=b"")
    rejected_unchanged(f"{method} returns 405", status, 405, detail=f"code={status}")
code, headers, body, closed, _ = read_raw(
    f"PATCH /api/wave/index HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n"
    "Content-Length: 0\r\n\r\n".encode())
rejected_unchanged("PATCH returns 405", code, 405, detail=f"code={code}")

# ---- interrupted replace keeps the old file ------------------------
replacement = b'{"interrupted":true,"pad":"' + b"z" * 8192 + b'"}'
interrupted_put([f"If-Match: {etag2}"], len(replacement), replacement[:1024])
time.sleep(0.2)
check("interrupted replace cleans its temporary file", wait_no_temps())
check("interrupted replace preserves previous bytes", read_wave_file() == p2)
status, hdrs, body = request("GET", "/api/wave/index")
check("GET after interrupted replace returns old bytes and ETag",
      status == 200 and body == p2 and hdrs.get("etag") == etag2,
      f"{status} etag={hdrs.get('etag')!r}")

# ---- read-only card directory refuses writes -----------------------
if os.geteuid() != 0:
    os.chmod(index_dir, 0o555)
    try:
        status, hdrs, body = request("PUT", "/api/wave/index", body=b"{}",
                                     headers={"If-Match": etag2})
        check("replace in read-only directory returns 403", status == 403,
              f"code={status}")
        check("read-only replace leaves bytes", read_wave_file() == p2)
        status, hdrs, body = request("GET", "/api/wave/index")
        check("read-only directory still serves GET", status == 200 and body == p2,
              f"code={status}")
        os.chmod(index_dir, 0o755)
        os.unlink(wave_path)
        os.chmod(index_dir, 0o555)
        status, hdrs, body = request("PUT", "/api/wave/index", body=b"{}",
                                     headers={"If-None-Match": "*"})
        check("create in read-only directory returns 403", status == 403,
              f"code={status}")
        check("read-only create creates no file", not os.path.exists(wave_path))
    finally:
        os.chmod(index_dir, 0o755)
    status, hdrs, body = request("PUT", "/api/wave/index", body=p2,
                                 headers={"If-None-Match": "*"})
    check("create works again after restoring permissions",
          status == 201 and bool(hdrs.get("etag")),
          f"code={status} etag={hdrs.get('etag')!r}")
    etag2 = hdrs.get("etag")
else:
    print("  skip wave: read-only directory check needs a non-root user")

# ---- symlinks are refused and never followed -----------------------
outside_dir = tempfile.mkdtemp(prefix=".wave-test-", dir=share)
outside_file = os.path.join(outside_dir, "outside.json")
outside_payload = b'{"outside":true}'
with open(outside_file, "wb") as handle:
    handle.write(outside_payload)
try:
    backup_file = os.path.join(index_dir, ".wave-index-test-backup")
    os.rename(wave_path, backup_file)
    os.symlink(outside_file, wave_path)
    status, hdrs, body = request("GET", "/api/wave/index")
    check("file symlink is refused", status == 403 and body != outside_payload,
          f"code={status}")
    status, hdrs, body = request("PUT", "/api/wave/index", body=b"{}",
                                 headers={"If-Match": etag2})
    check("PUT through file symlink is refused", status == 403,
          f"code={status}")
    check("file symlink target is unchanged",
          open(outside_file, "rb").read() == outside_payload)
    check("wave path is still the symlink", os.path.islink(wave_path))
    os.unlink(wave_path)
    os.rename(backup_file, wave_path)

    outside_target = os.path.join(outside_dir, "wave-index.json")
    with open(outside_target, "wb") as handle:
        handle.write(outside_payload)
    backup_dir = os.path.join(outside_dir, "saved-dir")
    os.rename(index_dir, backup_dir)
    os.symlink(outside_dir, index_dir)
    status, hdrs, body = request("GET", "/api/wave/index")
    check("directory symlink is refused", status == 403 and body != outside_payload,
          f"code={status}")
    status, hdrs, body = request("PUT", "/api/wave/index", body=b"{}",
                                 headers={"If-None-Match": "*"})
    check("PUT through directory symlink is refused", status == 403,
          f"code={status}")
    check("directory symlink target is unchanged",
          open(outside_target, "rb").read() == outside_payload)
    os.unlink(index_dir)
    os.rename(backup_dir, index_dir)
finally:
    if os.path.islink(index_dir):
        os.unlink(index_dir)
    saved_dir = os.path.join(outside_dir, "saved-dir")
    if not os.path.isdir(index_dir) and os.path.isdir(saved_dir):
        os.rename(saved_dir, index_dir)
    if os.path.islink(wave_path):
        os.unlink(wave_path)
    backup_file = os.path.join(index_dir, ".wave-index-test-backup")
    if os.path.exists(backup_file) and not os.path.exists(wave_path):
        os.rename(backup_file, wave_path)
    shutil.rmtree(outside_dir, ignore_errors=True)

status, hdrs, body = request("GET", "/api/wave/index")
check("index usable after symlink checks", status == 200 and body == p2,
      f"code={status}")
etag2 = hdrs.get("etag")
if clap_baseline is not None:
    with open(clap_path, "rb") as handle:
        check("wave operations leave clap bytes untouched", handle.read() == clap_baseline)
    if clap_baseline_etag:
        status, hdrs, body = request("GET", "/api/clap/index")
        check("wave operations leave clap ETag untouched",
              status == 200 and hdrs.get("etag") == clap_baseline_etag,
              f"code={status} etag={hdrs.get('etag')!r}")
check("index has an ETag after symlink checks", bool(etag2))

# ---- the two hidden index files are independent --------------------
clap_status, clap_hdrs, clap_body = request("GET", "/api/clap/index")
if clap_status == 204:
    clap_body = b'{"format":"clap-index","final":true}'
    clap_status, clap_hdrs, _ = request("PUT", "/api/clap/index", body=clap_body,
                                        headers={"If-None-Match": "*"})
check("clap index available for independence checks",
      clap_status in (200, 201) and os.path.isfile(clap_path),
      str(clap_status))
clap_etag = clap_hdrs.get("etag")
check("wave and clap files are distinct paths",
      clap_path != wave_path and os.path.isfile(clap_path) and os.path.isfile(wave_path))
check("wave and clap have distinct ETags on same bytes",
      bool(clap_etag) and bool(etag2) and clap_etag != etag2,
      f"{clap_etag!r} vs {etag2!r}")

# Writing the same bytes to the wave route does not touch clap.
status, hdrs, body = request("PUT", "/api/wave/index", body=clap_body,
                             headers={"If-Match": etag2})
wave_same_etag = hdrs.get("etag")
check("wave write of clap bytes succeeds", status == 204 and bool(wave_same_etag),
      f"code={status} etag={wave_same_etag!r}")
check("same bytes still produce different route ETags",
      wave_same_etag != clap_etag, f"{wave_same_etag!r} vs {clap_etag!r}")
with open(clap_path, "rb") as handle:
    clap_on_disk = handle.read()
check("wave write leaves clap bytes unchanged", clap_on_disk == clap_body)
status, hdrs, body = request("GET", "/api/clap/index")
check("wave write leaves clap ETag unchanged",
      status == 200 and body == clap_body and hdrs.get("etag") == clap_etag,
      f"code={status} etag={hdrs.get('etag')!r}")

# Replacing wave bytes leaves clap untouched; rewriting clap leaves wave untouched.
wave_only = b'{"format":"wave-index","only":"wave"}'
status, hdrs, body = request("PUT", "/api/wave/index", body=wave_only,
                             headers={"If-Match": wave_same_etag})
wave_only_etag = hdrs.get("etag")
check("wave replace succeeds", status == 204 and bool(wave_only_etag),
      f"code={status}")
status, hdrs, body = request("GET", "/api/clap/index")
check("wave replace leaves clap untouched",
      status == 200 and body == clap_body and hdrs.get("etag") == clap_etag,
      f"code={status} etag={hdrs.get('etag')!r}")
status, hdrs, body = request("PUT", "/api/clap/index", body=clap_body,
                             headers={"If-Match": clap_etag})
new_clap_etag = hdrs.get("etag")
check("clap rewrite succeeds", status == 204 and bool(new_clap_etag),
      f"code={status}")
status, hdrs, body = request("GET", "/api/wave/index")
check("clap rewrite leaves wave bytes and ETag untouched",
      status == 200 and body == wave_only and hdrs.get("etag") == wave_only_etag,
      f"code={status} etag={hdrs.get('etag')!r}")
status, hdrs, body = manifest()
check("independent writes leave manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)

# ---- /files stays blind to the hidden wave index -------------------
for path in ("/files/.fiio-disc-host/wave-index.json",
             "/files/%2efiio-disc-host/wave-index.json",
             "/files/.fiio-disc-host%2fwave-index.json"):
    status, hdrs, body = request("GET", path)
    check(f"GET {path} is closed", status in (400, 403, 404) and wave_only not in body,
          f"code={status}")
status, hdrs, body = request("PUT", "/files/.fiio-disc-host/wave-index.json",
                             body=b"blocked")
check("PUT through /files cannot replace the wave index",
      status in (400, 403, 404, 409) and read_wave_file() == wave_only,
      f"code={status}")

# ---- final known payload for restart/auth checks -------------------
final_payload = b'{"format":"wave-index","version":4,"final":true}'
status, hdrs, body = request("PUT", "/api/wave/index", body=final_payload,
                             headers={"If-Match": wave_only_etag})
final_etag = hdrs.get("etag")
check("final controlled replace succeeds", status == 204 and bool(final_etag),
      f"code={status} etag={final_etag!r}")
check("final wave bytes are on the card", read_wave_file() == final_payload)
status, hdrs, body = manifest()
check("all operations leave manifest unchanged",
      status == 200 and hdrs.get("etag") == manifest_etag and body == manifest_body)
check("final state leaves no temporary file", not temp_files(), repr(temp_files()))

print(f"PASS={passed} FAIL={failed}")
sys.exit(1 if failed else 0)
