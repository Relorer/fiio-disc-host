#!/usr/bin/env python3
"""Host SoundCloud HTTP API integration tests (S8).

Usage: test_soundcloud_http.py <mode> <base-url> <share-dir> <fixtures-dir>
Modes: main (no-PIN authorized flow) and auth (PIN-protected checks).
The server is expected to run with the offline mock transport from
test_servers.c and to write its upstream call count to
<share-dir>/.sc-test-mock-calls.
"""
import base64
import http.client
import json
import os
import re
import socket
import sys
import urllib.parse

mode = sys.argv[1]
base = sys.argv[2]
share = sys.argv[3]
fixtures = sys.argv[4]
parsed = urllib.parse.urlparse(base)
host = parsed.hostname or "127.0.0.1"
port = parsed.port or 80

passed = 0
failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok   soundcloud: {name}")
    else:
        failed += 1
        text = f"  FAIL soundcloud: {name}"
        if detail:
            text += f" ({detail})"
        print(text)


def fixture_bytes(name):
    with open(os.path.join(fixtures, name), "rb") as handle:
        return handle.read()


def fixture_json(name):
    with open(os.path.join(fixtures, name), "r", encoding="utf-8") as handle:
        return json.load(handle)


def calls():
    path = os.path.join(share, ".sc-test-mock-calls")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return int(handle.read().strip() or "0")
    except OSError:
        return 0


def auth_header(userpass=None):
    if not userpass:
        return {}
    token = base64.b64encode(userpass.encode("utf-8")).decode("ascii")
    return {"Authorization": "Basic " + token}


def request(method, path, userpass=None):
    connection = http.client.HTTPConnection(host, port, timeout=20)
    connection.request(method, path, headers=auth_header(userpass))
    response = connection.getresponse()
    data = response.read()
    hdrs = {key.lower(): value for key, value in response.getheaders()}
    status = response.status
    connection.close()
    return status, hdrs, data


def no_store(hdrs):
    return "no-store" in hdrs.get("cache-control", "").lower()


def expect_error(name, method, path, expected_status, expected_code,
                 retry=None, userpass=None, check_no_outbound=True):
    before = calls()
    status, hdrs, data = request(method, path, userpass)
    after = calls()
    detail = f"status={status} body={data[:120]!r} hdrs={hdrs}"
    ok = status == expected_status and no_store(hdrs)
    try:
        payload = json.loads(data.decode("utf-8"))
    except Exception:
        payload = None
    ok = ok and isinstance(payload, dict) and payload.get("code") == expected_code
    if retry is not None:
        ok = ok and payload.get("retryAfterSec") == retry
        ok = ok and hdrs.get("retry-after") == str(retry)
    if check_no_outbound:
        ok = ok and after == before
    check(name, ok, detail)
    return payload


def q(value):
    return urllib.parse.quote(value, safe="")


def path_with(base_path, params):
    pairs = []
    for key, value in params.items():
        if value is None:
            continue
        pairs.append(f"{key}={value}")
    return base_path + ("?" + "&".join(pairs) if pairs else "")


def main_mode():
    # ---- Search success and pagination ----
    before = calls()
    status, hdrs, data = request("GET", "/api/soundcloud/search?q=daylight")
    after = calls()
    check("search status 200", status == 200, f"status={status}")
    check("search JSON body matches contract",
          data == json.dumps(fixture_json("expected/search_page1.json")).encode() or
          json.loads(data.decode("utf-8")) == fixture_json("expected/search_page1.json"),
          data[:160].decode("utf-8", "replace"))
    check("search content-type JSON utf-8",
          hdrs.get("content-type", "").startswith("application/json") and
          "utf-8" in hdrs.get("content-type", "").lower(), hdrs.get("content-type"))
    check("search Cache-Control no-store", no_store(hdrs), hdrs.get("cache-control"))
    check("search used upstream transport", after > before, f"{before}->{after}")

    status, hdrs, data = request("GET", "/api/soundcloud/search?q=daylight&offset=2")
    check("search page 2",
          status == 200 and json.loads(data.decode("utf-8")) ==
          fixture_json("expected/search_page2.json"), f"status={status}")

    status, hdrs, data = request(
        "GET", "/api/soundcloud/search?q=" + q("тест мир") + "&offset=0")
    check("search UTF-8 query",
          status == 200 and json.loads(data.decode("utf-8")) ==
          fixture_json("expected/search_page1.json"), f"status={status}")

    status, hdrs, data = request(
        "GET", "/api/soundcloud/search?q=++daylight++")
    check("search plus/trimmed query",
          status == 200 and json.loads(data.decode("utf-8")) ==
          fixture_json("expected/search_page1.json"), f"status={status}")

    # ---- Rate limit mapping ----
    expect_error("search 429 rate limited with Retry-After", "GET",
                 "/api/soundcloud/search?q=ratelimit", 429, "rate_limited",
                 retry=7, check_no_outbound=False)

    # ---- Local validation before any upstream call ----
    expect_error("search missing q", "GET", "/api/soundcloud/search",
                 400, "bad_request")
    expect_error("search blank q", "GET", "/api/soundcloud/search?q=%20%20",
                 400, "bad_request")
    expect_error("search too long q", "GET",
                 "/api/soundcloud/search?q=" + "a" * 201, 400, "bad_request")
    expect_error("search invalid UTF-8 q", "GET",
                 "/api/soundcloud/search?q=%FF", 400, "bad_request")
    expect_error("search bad offset text", "GET",
                 "/api/soundcloud/search?q=daylight&offset=abc", 400, "bad_request")
    expect_error("search negative offset", "GET",
                 "/api/soundcloud/search?q=daylight&offset=-1", 400, "bad_request")
    expect_error("search offset out of range", "GET",
                 "/api/soundcloud/search?q=daylight&offset=100001", 400, "bad_request")
    expect_error("search unknown parameter", "GET",
                 "/api/soundcloud/search?q=daylight&foo=1", 400, "bad_request")
    expect_error("search duplicate parameter", "GET",
                 "/api/soundcloud/search?q=daylight&q=daylight", 400, "bad_request")
    expect_error("search malformed percent escape", "GET",
                 "/api/soundcloud/search?q=%ZZ", 400, "bad_request")
    expect_error("unknown soundcloud path", "GET",
                 "/api/soundcloud/proxy?url=https%3A%2F%2Fexample.com",
                 404, "not_found")

    # ---- Method restrictions ----
    for method, path, allow in [
        ("POST", "/api/soundcloud/search?q=daylight", "GET"),
        ("DELETE", "/api/soundcloud/search?q=daylight", "GET"),
        ("PUT", "/api/soundcloud/part?session=abc&index=0", "GET"),
        ("POST", "/api/soundcloud/cover?id=1000001", "GET"),
        ("GET", "/api/soundcloud/session?session=abc", "DELETE"),
        ("POST", "/api/soundcloud/session?session=abc", "DELETE"),
    ]:
        before = calls()
        status, hdrs, data = request(method, path)
        after = calls()
        try:
            payload = json.loads(data.decode("utf-8"))
        except Exception:
            payload = None
        check(f"{method} {path.split('?')[0]} -> 405",
              status == 405 and payload == {"code": "method_not_allowed"} and
              hdrs.get("allow") == allow and no_store(hdrs) and after == before,
              f"status={status} body={data[:100]!r} allow={hdrs.get('allow')}")

    # ---- Resolve ----
    track_url = "https://soundcloud.com/synthetic-artist/daylight-test-tone"
    status, hdrs, data = request(
        "GET", "/api/soundcloud/resolve?url=" + q(track_url))
    check("resolve track 200",
          status == 200 and json.loads(data.decode("utf-8")) ==
          fixture_json("expected/resolve_track.json") and no_store(hdrs),
          f"status={status} body={data[:120]!r}")
    status, hdrs, data = request(
        "GET", "/api/soundcloud/resolve?url=" +
        q("https://www.soundcloud.com/synthetic-artist/daylight-test-tone/"
          "?utm_source=x#frag"))
    check("resolve normalizes www/slash/query/fragment",
          status == 200 and json.loads(data.decode("utf-8")) ==
          fixture_json("expected/resolve_track.json"), f"status={status}")
    status, hdrs, data = request(
        "GET", "/api/soundcloud/resolve?url=" +
        q("https://soundcloud.com/synthetic-artist/blocked-region-track"))
    check("resolve blocked track 200",
          status == 200 and json.loads(data.decode("utf-8")) ==
          fixture_json("expected/track_blocked.json"), f"status={status}")
    expect_error("resolve missing url", "GET", "/api/soundcloud/resolve",
                 400, "bad_request")
    expect_error("resolve playlist unsupported_url", "GET",
                 "/api/soundcloud/resolve?url=" +
                 q("https://soundcloud.com/synthetic-artist/sets/synthetic-set"),
                 400, "unsupported_url")
    expect_error("resolve foreign host unsupported_url", "GET",
                 "/api/soundcloud/resolve?url=" + q("https://example.com/a/b"),
                 400, "unsupported_url")
    expect_error("resolve invalid UTF-8 url", "GET",
                 "/api/soundcloud/resolve?url=%FF", 400, "bad_request")
    expect_error("resolve upstream 404 not_found", "GET",
                 "/api/soundcloud/resolve?url=" +
                 q("https://soundcloud.com/synthetic-artist/missing-track"),
                 404, "not_found", check_no_outbound=False)

    # ---- Prepare ----
    status, hdrs, data = request("GET", "/api/soundcloud/prepare?id=1000001")
    prepared = json.loads(data.decode("utf-8")) if status == 200 else {}
    check("prepare 1000001 returns Prepared",
          status == 200 and prepared.get("quality") == "aac_160k" and
          prepared.get("partCount") == 4 and prepared.get("durationMs") == 25000 and
          prepared.get("hasInit") is True and
          re.fullmatch(r"[0-9a-f]{32}", prepared.get("session", "")) is not None and
          set(prepared.keys()) == {"session", "quality", "partCount", "durationMs", "hasInit"} and
          no_store(hdrs), f"status={status} body={data[:200]!r}")
    session = prepared.get("session", "")

    status, hdrs, data = request("GET", "/api/soundcloud/prepare?id=1000010")
    prepared96 = json.loads(data.decode("utf-8")) if status == 200 else {}
    check("prepare 1000010 picks aac_96k",
          status == 200 and prepared96.get("quality") == "aac_96k" and
          prepared96.get("partCount") == 4 and prepared96.get("hasInit") is True,
          f"status={status} body={data[:200]!r}")
    session96 = prepared96.get("session", "")

    expect_error("prepare blocked -> 422 unavailable", "GET",
                 "/api/soundcloud/prepare?id=1000003", 422, "unavailable",
                 check_no_outbound=False)
    expect_error("prepare snipped -> 422 unavailable", "GET",
                 "/api/soundcloud/prepare?id=1000012", 422, "unavailable",
                 check_no_outbound=False)
    expect_error("prepare unknown track -> 404", "GET",
                 "/api/soundcloud/prepare?id=9999999", 404, "not_found",
                 check_no_outbound=False)
    expect_error("prepare upstream 503 -> 503", "GET",
                 "/api/soundcloud/prepare?id=1000005", 503, "upstream_unavailable",
                 check_no_outbound=False)
    for label, value in [("missing", None), ("non-numeric", "abc"),
                         ("leading zero", "01"), ("too long", "1" * 21)]:
        expect_error(f"prepare {label} id -> 400", "GET",
                     path_with("/api/soundcloud/prepare", {"id": value}),
                     400, "bad_request")

    # ---- Cover ----
    status, hdrs, data = request("GET", "/api/soundcloud/cover?id=1000001")
    check("cover 1000001 returns JPEG bytes",
          status == 200 and data == fixture_bytes("cover.jpg") and
          hdrs.get("content-type") == "image/jpeg" and no_store(hdrs),
          f"status={status} type={hdrs.get('content-type')} len={len(data)}")
    expect_error("cover without artwork -> 404 no_cover", "GET",
                 "/api/soundcloud/cover?id=1000010", 404, "no_cover",
                 check_no_outbound=False)
    expect_error("cover corrupt image -> 502", "GET",
                 "/api/soundcloud/cover?id=1000022", 502, "upstream_error",
                 check_no_outbound=False)
    expect_error("cover unknown track -> 404", "GET",
                 "/api/soundcloud/cover?id=9999999", 404, "not_found",
                 check_no_outbound=False)
    expect_error("cover malformed id -> 400", "GET",
                 "/api/soundcloud/cover?id=x", 400, "bad_request")

    # ---- Part streaming ----
    part_files = ["part_init_160k.mp4", "part_data000_160k.m4s",
                  "part_data001_160k.m4s", "part_data002_160k.m4s"]
    for index, name in enumerate(part_files):
        status, hdrs, data = request(
            "GET", f"/api/soundcloud/part?session={session}&index={index}")
        check(f"part {index} streams exact bytes",
              status == 200 and data == fixture_bytes(name) and
              hdrs.get("content-type") == "application/octet-stream" and
              no_store(hdrs) and "chunked" in hdrs.get("transfer-encoding", ""),
              f"status={status} len={len(data)} type={hdrs.get('content-type')}")

    before = calls()
    status, hdrs, data = request(
        "GET", f"/api/soundcloud/part?session={session}&index=4")
    after = calls()
    check("part out-of-range index -> 400 without upstream",
          status == 400 and json.loads(data.decode()) == {"code": "bad_request"} and
          after == before, f"status={status}")
    expect_error("part malformed index -> 400", "GET",
                 f"/api/soundcloud/part?session={session}&index=abc",
                 400, "bad_request")
    expect_error("part missing index -> 400", "GET",
                 f"/api/soundcloud/part?session={session}", 400, "bad_request")
    expect_error("part unknown session -> 404", "GET",
                 "/api/soundcloud/part?session=" + "0" * 32 + "&index=0",
                 404, "session_not_found")
    expect_error("part short malformed session -> 404", "GET",
                 "/api/soundcloud/part?session=abc&index=0",
                 404, "session_not_found")
    expect_error("part missing session -> 400", "GET",
                 "/api/soundcloud/part?index=0", 400, "bad_request")

    # ---- 410 session_expired drops session ----
    marker410 = os.path.join(share, ".sc-test-part-410")
    with open(marker410, "w", encoding="utf-8") as handle:
        handle.write("1\n")
    status, hdrs, data = request(
        "GET", f"/api/soundcloud/part?session={session}&index=2")
    try:
        payload = json.loads(data.decode("utf-8"))
    except Exception:
        payload = None
    check("part upstream 410 -> 410 session_expired",
          status == 410 and payload == {"code": "session_expired"} and no_store(hdrs),
          f"status={status} body={data[:120]!r}")
    status, hdrs, data = request(
        "GET", f"/api/soundcloud/part?session={session}&index=1")
    check("expired session dropped -> 404",
          status == 404 and json.loads(data.decode()) == {"code": "session_not_found"},
          f"status={status} body={data[:120]!r}")
    os.remove(marker410)

    # ---- Truncated upstream after partial bytes aborts HTTP response ----
    status, hdrs, data = request("GET", "/api/soundcloud/prepare?id=1000001")
    prepared = json.loads(data.decode("utf-8")) if status == 200 else {}
    session = prepared.get("session", "")
    check("prepare new session before truncation test", status == 200, f"status={status}")
    marker = os.path.join(share, ".sc-test-part-truncate")
    with open(marker, "w", encoding="utf-8") as handle:
        handle.write("1\n")
    try:
        sock = socket.create_connection((host, port), timeout=10)
        sock.sendall(
            f"GET /api/soundcloud/part?session={session}&index=1 HTTP/1.1\r\n"
            f"Host: {host}\r\nConnection: close\r\n\r\n".encode())
        received = b""
        sock.settimeout(5)
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            received += chunk
        sock.close()
    finally:
        os.remove(marker)
    head, _, body = received.partition(b"\r\n\r\n")
    head_text = head.decode("latin1")
    check("truncated part starts 200 chunked",
          head_text.startswith("HTTP/1.1 200") and
          "transfer-encoding: chunked" in head_text.lower(),
          head_text[:200])
    check("truncated part carries partial bytes",
          b"partial" in body, repr(body[:80]))
    check("truncated part is not completed as success (no final chunk)",
          not body.endswith(b"0\r\n\r\n"), repr(body[-40:]))
    status, hdrs, data = request(
        "GET", f"/api/soundcloud/part?session={session}&index=0")
    check("session still usable after retryable part failure",
          status == 200 and data == fixture_bytes("part_init_160k.mp4"),
          f"status={status}")

    # ---- DELETE session ----
    before = calls()
    status, hdrs, data = request(
        "DELETE", f"/api/soundcloud/session?session={session}")
    after = calls()
    check("DELETE session -> 204 no-store without upstream",
          status == 204 and data == b"" and no_store(hdrs) and after == before,
          f"status={status} body={data[:80]!r}")
    status, hdrs, data = request(
        "DELETE", f"/api/soundcloud/session?session={session}")
    check("repeated DELETE session -> 204", status == 204, f"status={status}")
    status, hdrs, data = request(
        "DELETE", "/api/soundcloud/session?session=" + "0" * 32)
    check("DELETE unknown session -> 204", status == 204, f"status={status}")
    status, hdrs, data = request(
        "GET", f"/api/soundcloud/part?session={session}&index=0")
    check("part after DELETE -> 404 session_not_found",
          status == 404 and json.loads(data.decode()) == {"code": "session_not_found"},
          f"status={status} body={data[:120]!r}")
    expect_error("DELETE missing session -> 400", "DELETE",
                 "/api/soundcloud/session", 400, "bad_request")
    expect_error("DELETE unknown parameter -> 400", "DELETE",
                 "/api/soundcloud/session?session=abc&foo=1", 400, "bad_request")
    expect_error("DELETE oversized session -> 400", "DELETE",
                 "/api/soundcloud/session?session=" + "a" * 129, 400, "bad_request")
    status, hdrs, data = request(
        "DELETE", f"/api/soundcloud/session?session={session96}")
    check("DELETE 96k session -> 204", status == 204, f"status={status}")


def auth_mode():
    # No credentials: local Basic challenge only, no upstream calls.
    before = calls()
    for method, path in [
        ("GET", "/api/soundcloud/search?q=daylight"),
        ("GET", "/api/soundcloud/resolve?url=" +
         q("https://soundcloud.com/synthetic-artist/daylight-test-tone")),
        ("GET", "/api/soundcloud/prepare?id=1000001"),
        ("GET", "/api/soundcloud/part?session=" + "0" * 32 + "&index=0"),
        ("GET", "/api/soundcloud/cover?id=1000001"),
        ("DELETE", "/api/soundcloud/session?session=" + "0" * 32),
    ]:
        status, hdrs, data = request(method, path)
        check(f"unauthenticated {method} {path.split('?')[0]} -> 401 Basic",
              status == 401 and "basic" in hdrs.get("www-authenticate", "").lower() and
              b"code" not in data, f"status={status} hdrs={hdrs} body={data[:80]!r}")
    check("unauthenticated SoundCloud requests made no upstream calls",
          calls() == before, f"calls {before}->{calls()}")

    for method, path in [
        ("GET", "/api/soundcloud/search?q=daylight"),
        ("GET", "/api/soundcloud/prepare?id=1000001"),
    ]:
        status, hdrs, data = request(method, path, "pin:wrong")
        check(f"wrong password {method} {path.split('?')[0]} -> 401",
              status == 401, f"status={status}")
    check("wrong password made no upstream calls",
          calls() == before, f"calls {before}->{calls()}")

    # Authorized flow with Basic auth works behind the PIN.
    status, hdrs, data = request(
        "GET", "/api/soundcloud/search?q=daylight", "pin:4321")
    check("authorized search 200",
          status == 200 and json.loads(data.decode("utf-8")) ==
          fixture_json("expected/search_page1.json"), f"status={status}")
    status, hdrs, data = request(
        "GET", "/api/soundcloud/prepare?id=1000001", "pin:4321")
    prepared = json.loads(data.decode("utf-8")) if status == 200 else {}
    session = prepared.get("session", "")
    check("authorized prepare 200", status == 200 and bool(session), f"status={status}")
    status, hdrs, data = request(
        "GET", f"/api/soundcloud/part?session={session}&index=0", "pin:4321")
    check("authorized part 0 200",
          status == 200 and data == fixture_bytes("part_init_160k.mp4"),
          f"status={status}")
    status, hdrs, data = request(
        "GET", "/api/soundcloud/cover?id=1000001", "pin:4321")
    check("authorized cover 200",
          status == 200 and data == fixture_bytes("cover.jpg"), f"status={status}")
    status, hdrs, data = request(
        "DELETE", f"/api/soundcloud/session?session={session}", "pin:4321")
    check("authorized DELETE session 204", status == 204, f"status={status}")
    status, hdrs, data = request(
        "GET", f"/api/soundcloud/part?session={session}&index=0", "pin:4321")
    check("authorized part after DELETE 404",
          status == 404 and json.loads(data.decode()) == {"code": "session_not_found"},
          f"status={status}")


if mode == "main":
    main_mode()
elif mode == "auth":
    auth_mode()
else:
    print(f"unknown mode {mode}", file=sys.stderr)
    sys.exit(2)

print(f"PASS={passed} FAIL={failed}")
sys.exit(1 if failed else 0)
