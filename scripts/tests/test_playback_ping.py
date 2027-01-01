#!/usr/bin/env python3
"""Contract and activity-classification checks for POST /api/playback/ping.

Usage: test_playback_ping.py BASE_URL [--auth USER:PASS]

Without --auth it runs against the passwordless server: ping 204/no body,
wrong methods 405, repeat success, /files Range still active, polls and
/api/media 404s inactive. With --auth it checks 401 and authorized ping,
including that unauthorized requests do not move the activity timestamp.
"""
import base64
import http.client
import json
import sys
import time
import urllib.parse

results = []
failed = 0


def check(name, cond, detail=""):
    global failed
    results.append((name, bool(cond), detail))
    if not cond:
        failed = 1


def encode_auth(value):
    return "Basic " + base64.b64encode(value.encode()).decode()


def call(host, port, method, path, headers=None, body=None, auth=None):
    conn = http.client.HTTPConnection(host, port, timeout=10)
    hdrs = dict(headers or {})
    if auth:
        hdrs["Authorization"] = encode_auth(auth)
    conn.request(method, path, body=body, headers=hdrs)
    response = conn.getresponse()
    data = response.read()
    headers_out = {k.lower(): v for k, v in response.getheaders()}
    status = response.status
    conn.close()
    return status, headers_out, data


def snapshot(host, port, auth=None):
    status, _, data = call(host, port, "GET", "/api/debug/power", auth=auth)
    if status != 200:
        raise RuntimeError("debug/power status %s" % status)
    return json.loads(data.decode())


def activity_fields(snap):
    return (snap["networkActivityCount"], snap["lastNetworkMs"], snap["lastInputMs"])


def unchanged(before, after):
    return activity_fields(before) == activity_fields(after)


def run_no_auth(host, port):
    # Success ping: 204 without body, both deadlines anchored by lastNetworkMs.
    before = snapshot(host, port)
    time.sleep(0.05)
    status, headers, body = call(host, port, "POST", "/api/playback/ping")
    check("POST ping returns 204", status == 204, "got %s" % status)
    check("POST ping has empty body", body == b"", repr(body))
    check("POST ping has no Content-Length", "content-length" not in headers,
          repr(headers))
    after = snapshot(host, port)
    check("ping records exactly one activity", after["networkActivityCount"] == before["networkActivityCount"] + 1,
          "%s -> %s" % (before["networkActivityCount"], after["networkActivityCount"]))
    check("ping moves lastNetworkMs", after["lastNetworkMs"] > before["lastNetworkMs"],
          "%s -> %s" % (before["lastNetworkMs"], after["lastNetworkMs"]))
    check("ping leaves lastInputMs unchanged", after["lastInputMs"] == before["lastInputMs"],
          "%s -> %s" % (before["lastInputMs"], after["lastInputMs"]))

    # Repeat ping must refresh the shared countdown again.
    before = snapshot(host, port)
    time.sleep(0.05)
    status, _, body = call(host, port, "POST", "/api/playback/ping")
    after = snapshot(host, port)
    check("repeat ping returns 204 without body", status == 204 and body == b"",
          "status %s body %r" % (status, body))
    check("repeat ping records exactly one activity",
          after["networkActivityCount"] == before["networkActivityCount"] + 1 and
          after["lastNetworkMs"] > before["lastNetworkMs"],
          "count %s->%s ts %s->%s" % (before["networkActivityCount"], after["networkActivityCount"],
                                      before["lastNetworkMs"], after["lastNetworkMs"]))

    # Non-POST methods are rejected before general non-GET classification.
    for method in ("GET", "HEAD", "PUT", "DELETE"):
        before = snapshot(host, port)
        status, _, _ = call(host, port, method, "/api/playback/ping", body=b"")
        after = snapshot(host, port)
        check("%s ping returns 405 without activity" % method,
              status == 405 and unchanged(before, after),
              "status %s activity %s->%s" % (status, activity_fields(before),
                                             activity_fields(after)))

    # A ping is bodyless; a body is rejected and does not count as activity.
    before = snapshot(host, port)
    status, _, _ = call(host, port, "POST", "/api/playback/ping", body=b"x")
    after = snapshot(host, port)
    check("POST ping with body returns 400 without activity",
          status == 400 and unchanged(before, after),
          "status %s activity %s->%s" % (status, activity_fields(before),
                                         activity_fields(after)))

    # /files Range still works and still counts as real user transfer activity.
    before = snapshot(host, port)
    time.sleep(0.05)
    status, headers, body = call(host, port, "GET", "/files/hello.txt",
                                 headers={"Range": "bytes=6-9"})
    after = snapshot(host, port)
    check("/files Range serves 206 bytes", status == 206 and body == b"fiio",
          "status %s body %r" % (status, body))
    check("/files Range updates activity",
          after["networkActivityCount"] > before["networkActivityCount"] and
          after["lastNetworkMs"] > before["lastNetworkMs"],
          "count %s->%s ts %s->%s" % (before["networkActivityCount"], after["networkActivityCount"],
                                      before["lastNetworkMs"], after["lastNetworkMs"]))

    # Read-only status/library/queue/USB/debug polls stay unattended, twice,
    # for both GET and HEAD. Missing Host routes (402/404) must not count either.
    polls = [
        ("status", "/api/library/status", (200,), (200,)),
        ("library", "/api/library/index", (200, 404), (200, 404)),
        ("queue", "/api/host/state", (200, 404), (200, 404)),
        ("stock-status", "/api/stock-db/status", (200,), (200,)),
        ("playlists", "/api/stock-db/playlists", (200,), (200,)),
        ("favorites", "/api/stock-db/favorites", (200,), (200,)),
        ("usb", "/api/usb", (200, 404), (200, 404)),
        ("debug", "/api/debug/power", (200,), (200,)),
        ("power", "/api/power", (200,), (405,)),
        ("shares", "/api/shares", (200,), (405,)),
        ("manifest", "/api/manifest", (200,), (200,)),
        ("metrics", "/api/metrics", (200,), (200,)),
    ]
    for label, path, expected_get, expected_head in polls:
        before = snapshot(host, port)
        codes = []
        valid = True
        for _ in range(2):
            status, _, _ = call(host, port, "GET", path)
            codes.append(status)
            valid = valid and status in expected_get
            status, _, _ = call(host, port, "HEAD", path)
            codes.append(status)
            valid = valid and status in expected_head
        after = snapshot(host, port)
        check("repeated GET/HEAD %s poll leaves activity unchanged" % label,
              valid and unchanged(before, after),
              "codes %s activity %s->%s" % (codes, activity_fields(before),
                                            activity_fields(after)))

    # Host has no media server route: /api/media/audio 404 is not playback.
    for method in ("GET", "HEAD"):
        before = snapshot(host, port)
        status, _, _ = call(host, port, method, "/api/media/audio/hello.txt")
        after = snapshot(host, port)
        check("%s /api/media/audio 404 does not count as playback" % method,
              status == 404 and unchanged(before, after),
              "status %s activity %s->%s" % (status, activity_fields(before),
                                             activity_fields(after)))

    # Neighbouring path is not the exact ping route.
    before = snapshot(host, port)
    status, _, _ = call(host, port, "GET", "/api/playback/ping/extra")
    after = snapshot(host, port)
    check("neighbouring GET path is not ping and does not update activity",
          status == 404 and unchanged(before, after),
          "status %s activity %s->%s" % (status, activity_fields(before),
                                         activity_fields(after)))


def run_auth(host, port, auth):
    # Unauthorized ping is rejected before any route classification/activity.
    before = snapshot(host, port, auth=auth)
    time.sleep(0.05)
    status, _, _ = call(host, port, "POST", "/api/playback/ping")
    after = snapshot(host, port, auth=auth)
    check("unauthenticated ping returns 401 without activity",
          status == 401 and unchanged(before, after),
          "status %s activity %s->%s" % (status, activity_fields(before),
                                         activity_fields(after)))

    before = snapshot(host, port, auth=auth)
    status, _, _ = call(host, port, "POST", "/api/playback/ping", auth="pin:wrong")
    after = snapshot(host, port, auth=auth)
    check("ping with wrong password returns 401 without activity",
          status == 401 and unchanged(before, after),
          "status %s activity %s->%s" % (status, activity_fields(before),
                                         activity_fields(after)))

    before = snapshot(host, port, auth=auth)
    status, _, _ = call(host, port, "GET", "/api/library/status")
    after = snapshot(host, port, auth=auth)
    check("unauthenticated status poll returns 401 without activity",
          status == 401 and unchanged(before, after),
          "status %s activity %s->%s" % (status, activity_fields(before),
                                         activity_fields(after)))

    # Authorized wrong methods are still 405 and do not refresh deadlines.
    for method in ("GET", "HEAD", "PUT", "DELETE"):
        before = snapshot(host, port, auth=auth)
        status, _, _ = call(host, port, method, "/api/playback/ping", body=b"", auth=auth)
        after = snapshot(host, port, auth=auth)
        check("authorized %s ping returns 405 without activity" % method,
              status == 405 and unchanged(before, after),
              "status %s activity %s->%s" % (status, activity_fields(before),
                                             activity_fields(after)))

    # Authorized ping: 204 without body and exactly one shared activity mark.
    before = snapshot(host, port, auth=auth)
    time.sleep(0.05)
    status, headers, body = call(host, port, "POST", "/api/playback/ping", auth=auth)
    after = snapshot(host, port, auth=auth)
    check("authorized ping returns 204 without body",
          status == 204 and body == b"" and "content-length" not in headers,
          "status %s body %r headers %r" % (status, body, headers))
    check("authorized ping records exactly one activity",
          after["networkActivityCount"] == before["networkActivityCount"] + 1 and
          after["lastNetworkMs"] > before["lastNetworkMs"] and
          after["lastInputMs"] == before["lastInputMs"],
          "before %s after %s" % (activity_fields(before), activity_fields(after)))

    # Authorized polls and media 404s remain inactive.
    for label, path, expected in (
        ("library status", "/api/library/status", (200,)),
        ("debug power", "/api/debug/power", (200,)),
        ("media audio 404", "/api/media/audio/hello.txt", (404,)),
    ):
        before = snapshot(host, port, auth=auth)
        codes = []
        for _ in range(2):
            for method in ("GET", "HEAD"):
                status, _, _ = call(host, port, method, path, auth=auth)
                codes.append(status)
        after = snapshot(host, port, auth=auth)
        check("authorized repeated %s GET/HEAD leaves activity unchanged" % label,
              all(code in expected for code in codes) and unchanged(before, after),
              "codes %s activity %s->%s" % (codes, activity_fields(before),
                                            activity_fields(after)))

    # Range under auth still serves bytes and updates activity.
    before = snapshot(host, port, auth=auth)
    time.sleep(0.05)
    status, _, body = call(host, port, "GET", "/files/hello.txt",
                           headers={"Range": "bytes=6-9"}, auth=auth)
    after = snapshot(host, port, auth=auth)
    check("authorized /files Range works and updates activity",
          status == 206 and body == b"fiio" and
          after["networkActivityCount"] > before["networkActivityCount"] and
          after["lastNetworkMs"] > before["lastNetworkMs"],
          "status %s body %r activity %s->%s" % (status, body,
                                                 activity_fields(before),
                                                 activity_fields(after)))


def main():
    if len(sys.argv) < 2:
        print("usage: test_playback_ping.py BASE_URL [--auth USER:PASS]")
        return 2
    parsed = urllib.parse.urlparse(sys.argv[1])
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 80
    auth = None
    if len(sys.argv) == 4 and sys.argv[2] == "--auth":
        auth = sys.argv[3]
    elif len(sys.argv) != 2:
        print("usage: test_playback_ping.py BASE_URL [--auth USER:PASS]")
        return 2

    try:
        if auth:
            run_auth(host, port, auth)
        else:
            run_no_auth(host, port)
    except Exception as exc:  # noqa: BLE001 - report as a test failure
        check("test harness completed", False, str(exc))

    for name, ok, detail in results:
        suffix = "" if ok or not detail else " (" + detail + ")"
        print(("  ok   " if ok else "  FAIL ") + name + suffix)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
