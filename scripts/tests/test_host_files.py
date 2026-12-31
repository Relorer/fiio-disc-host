#!/usr/bin/env python3
"""Native Host /files API integration tests.

Usage: test_host_files.py <base-url> <share-dir>
Uses temporary fixtures only. Exits nonzero when any check fails.
"""
import http.client
import json
import os
import socket
import sys
import time
import urllib.parse

base = sys.argv[1]
share = sys.argv[2]
parsed = urllib.parse.urlparse(base)
host = parsed.hostname or "127.0.0.1"
port = parsed.port or 80

passed = 0
failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok   files: {name}")
    else:
        failed += 1
        text = f"  FAIL files: {name}"
        if detail:
            text += f" ({detail})"
        print(text)


def enc_seg(value):
    return urllib.parse.quote(value, safe="")


def card_url(path):
    if path == "/":
        return "/files/"
    return "/files" + "/".join(enc_seg(part) for part in path.split("/"))


def request(method, path, body=None, headers=None):
    connection = http.client.HTTPConnection(host, port, timeout=20)
    if isinstance(body, str):
        body = body.encode("utf-8")
    connection.request(method, path, body=body, headers=headers or {})
    response = connection.getresponse()
    data = response.read()
    hdrs = {key.lower(): value for key, value in response.getheaders()}
    status = response.status
    connection.close()
    return status, hdrs, data


def raw_put(path, body, headers=None):
    """Send a PUT with a body on a keep-alive connection and report whether
    the server closed the connection, as required for early rejections."""
    sock = socket.create_connection((host, port), timeout=10)
    lines = [f"PUT {path} HTTP/1.1", f"Host: {host}", "Connection: keep-alive",
             f"Content-Length: {len(body.encode('utf-8'))}"]
    for key, value in (headers or {}).items():
        lines.append(f"{key}: {value}")
    payload = ("\r\n".join(lines) + "\r\n\r\n" + body).encode("utf-8")
    sock.sendall(payload)
    received = b""
    closed = False
    sock.settimeout(2)
    try:
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                closed = True
                break
            received += chunk
    except socket.timeout:
        closed = False
    sock.close()
    head, _, response_body = received.partition(b"\r\n\r\n")
    return head.decode("latin1", "replace"), response_body, closed


def listing(path):
    status, hdrs, data = request("GET", card_url(path).rstrip("/") + "/?list=1")
    try:
        parsed_body = json.loads(data.decode("utf-8")) if data else None
    except Exception:
        parsed_body = None
    return status, hdrs, parsed_body, data


def names(payload):
    return [entry.get("name") for entry in payload.get("entries", [])]


def put(path, body, headers=None):
    return request("PUT", card_url(path), body=body, headers=headers)


api = "/ApiFiles"
api_full = os.path.join(share, "ApiFiles")
os.makedirs(os.path.join(api_full, "Sub"), exist_ok=True)
with open(os.path.join(api_full, "File.txt"), "w", encoding="utf-8") as f:
    f.write("visible file\n")
with open(os.path.join(api_full, "Sub", "Deep.txt"), "w", encoding="utf-8") as f:
    f.write("deep\n")
with open(os.path.join(api_full, ".secret"), "w", encoding="utf-8") as f:
    f.write("secret\n")
with open(os.path.join(api_full, "System Volume Information"), "w", encoding="utf-8") as f:
    f.write("system\n")
with open(os.path.join(api_full, "$RECYCLE.BIN"), "w", encoding="utf-8") as f:
    f.write("system\n")
with open(os.path.join(share, "outside-secret.txt"), "w", encoding="utf-8") as f:
    f.write("outside\n")
has_symlink = True
try:
    os.symlink("../outside-secret.txt", os.path.join(api_full, "out-link"))
except OSError:
    has_symlink = False

# ---- shallow listing and ETag ----------------------------------------
status, hdrs, payload, raw = listing(api)
check("shallow listing status 200", status == 200, str(status))
check("shallow listing JSON content type", "application/json" in hdrs.get("content-type", ""))
check("shallow listing has ETag", bool(hdrs.get("etag")))
if payload:
    check("shallow listing names only visible immediate entries",
          names(payload) == ["Sub", "File.txt"], repr(names(payload)))
    entries = {entry["name"]: entry for entry in payload["entries"]}
    file_entry = entries.get("File.txt", {})
    check("listing entry has manifest shape",
          set(file_entry.keys()) == {"name", "path", "is_dir", "size", "mtime"},
          repr(file_entry))
    check("listing path absolute without trailing slash",
          file_entry.get("path") == "/ApiFiles/File.txt", repr(file_entry.get("path")))
    check("listing file metadata",
          file_entry.get("is_dir") == 0 and
          file_entry.get("size") == len("visible file\n") and
          isinstance(file_entry.get("mtime"), int) and file_entry.get("mtime") > 0)
    sub_entry = entries.get("Sub", {})
    check("listing dir flag and path",
          sub_entry.get("is_dir") == 1 and sub_entry.get("path") == "/ApiFiles/Sub",
          repr(sub_entry))
else:
    check("shallow listing parses JSON", False, raw[:120])

root_status, _, root_payload, _ = listing("/")
check("root listing status 200", root_status == 200)
if root_payload:
    root_names = names(root_payload)
    check("root listing includes ApiFiles shallowly", "ApiFiles" in root_names)
    apientry = next((e for e in root_payload["entries"] if e["name"] == "ApiFiles"), {})
    check("root entry path lacks trailing slash", apientry.get("path") == "/ApiFiles")

html_status, html_headers, html = request("GET", "/files/ApiFiles/")
html_text = html.decode("utf-8", "replace")
check("ordinary GET still renders HTML", html_status == 200 and "<html" in html_text.lower() and
      "text/html" in html_headers.get("content-type", ""))
check("HTML listing hides hidden entries and keeps visible ones",
      "File.txt" in html_text and "Sub" in html_text and ".secret" not in html_text and
      "Deep.txt" not in html_text)

status, hdrs, payload, raw = listing(api)
etag1 = hdrs.get("etag", "")
status304, hdrs304, body304 = request("GET", card_url(api).rstrip("/") + "/?list=1",
                                      headers={"If-None-Match": etag1})
check("listing conditional 304 on matching ETag",
      status304 == 304 and body304 == b"" and hdrs304.get("etag") == etag1,
      f"{status304} {hdrs304.get('etag')}")
status_bad, _, body_bad = request("GET", card_url(api).rstrip("/") + "/?list=1",
                                  headers={"If-None-Match": '"not-the-etag"'})
check("listing conditional ignores non-matching ETag",
      status_bad == 200 and b"File.txt" in body_bad)

# ---- guarded PUT create/edit -----------------------------------------
notes = api + "/notes.txt"
status, _, _ = put(notes, "one", {"If-None-Match": "*"})
check("conditional create with If-None-Match *", status == 201, str(status))
status, _, _ = put(notes, "two", {"If-None-Match": "*"})
check("conditional create conflict returns 412", status == 412, str(status))
with open(os.path.join(api_full, "notes.txt"), encoding="utf-8") as f:
    check("conflicting create left file unchanged", f.read() == "one")
status, hdrs, data = request("GET", card_url(notes))
etag_one = hdrs.get("etag", "")
check("GET file returns strong ETag", status == 200 and etag_one.startswith('"') and
      not etag_one.startswith("W/"), etag_one)
status, saved, _ = put(notes, "two", {"If-Match": etag_one})
check("guarded edit with matching ETag", status == 204, str(status))
status, hdrs, data = request("GET", card_url(notes))
etag_two = hdrs.get("etag", "")
check("edit response allows another conditional save without reloading",
      saved.get("etag") == etag_two and bool(etag_two))
check("same-size quick edit changes ETag",
      data == b"two" and etag_two and etag_two != etag_one, f"{etag_one} -> {etag_two}")
status304, _, _ = request("GET", card_url(notes), headers={"If-None-Match": etag_two})
check("file conditional 304 on new ETag", status304 == 304, str(status304))
status200, _, data = request("GET", card_url(notes), headers={"If-None-Match": etag_one})
check("stale file validator returns 200", status200 == 200 and data == b"two")
status, _, _ = put(notes, "bad", {"If-Match": etag_one})
check("guarded edit with stale ETag returns 412", status == 412, str(status))
with open(os.path.join(api_full, "notes.txt"), encoding="utf-8") as f:
    check("stale edit left file unchanged", f.read() == "two")
status, _, _ = put(api + "/missing.txt", "x", {"If-Match": etag_two})
check("If-Match on missing file fails 412", status == 412, str(status))
check("failed guarded edit created no file", not os.path.exists(os.path.join(api_full, "missing.txt")))
status, _, _ = put(notes, "plain")
check("plain PUT edit remains available", status == 204, str(status))
status, hdrs, data = request("GET", card_url(notes))
etag_plain = hdrs.get("etag", "")
check("plain same-size edit changes ETag", data == b"plain" and etag_plain != etag_two,
      f"{etag_two} -> {etag_plain}")
status, _, _ = put(notes, "three")
check("plain PUT create missing parent conflict", put(api + "/NoParent/f.txt", "x")[0] == 409)

leftover_temps = [name for name in os.listdir(api_full)
                  if name.startswith(".fiio-put-") or name.startswith(".fiio-copy-")]
check("failed and successful PUTs leave no temporary files", not leftover_temps,
      repr(leftover_temps))

# Listing ETag changes when a child is edited in place/same-size.
_, list_hdrs_before, list_payload_before, _ = listing(api)
list_etag_before = list_hdrs_before.get("etag", "")
put(notes, "other")
status_changed, list_hdrs_after, _ = request(
    "GET", card_url(api).rstrip("/") + "/?list=1",
    headers={"If-None-Match": list_etag_before})
check("listing ETag changes after child edit",
      status_changed == 200 and list_hdrs_after.get("etag") != list_etag_before,
      f"{status_changed} {list_etag_before} -> {list_hdrs_after.get('etag')}")

# Guard is rechecked at publication, not only before the body is read.
put(api + "/race.txt", "base")
_, race_headers, _ = request("GET", card_url(api + "/race.txt"))
race_etag = race_headers.get("etag", "")
race_sock = socket.create_connection((host, port), timeout=10)
race_sock.sendall(
    (f"PUT {card_url(api + '/race.txt')} HTTP/1.1\r\n"
     f"Host: {host}\r\n"
     "Content-Length: 4\r\n"
     f"If-Match: {race_etag}\r\n"
     "Connection: close\r\n\r\n"
     "s").encode())
time.sleep(0.2)
status_race, _, _ = put(api + "/race.txt", "fast", {"If-Match": race_etag})
try:
    race_sock.sendall(b"low")
except OSError:
    pass
race_response = b""
try:
    while True:
        chunk = race_sock.recv(4096)
        if not chunk:
            break
        race_response += chunk
except OSError:
    pass
race_sock.close()
with open(os.path.join(api_full, "race.txt"), encoding="utf-8") as f:
    race_content = f.read()
check("conditional publication rejects stale in-flight edit",
      status_race == 204 and b" 412 " in race_response and race_content == "fast",
      f"second={status_race} first={race_response[:40]!r} content={race_content!r}")
put(api + "/sub-race.txt", "old")
_, sub_headers, _ = request("GET", card_url(api + "/sub-race.txt"))
sub_etag = sub_headers.get("etag", "")
sub_sock = socket.create_connection((host, port), timeout=10)
sub_sock.sendall(
    (f"PUT {card_url(api + '/sub-race.txt')} HTTP/1.1\r\n"
     f"Host: {host}\r\n"
     "Content-Length: 4\r\n"
     f"If-Match: {sub_etag}\r\n"
     "Connection: close\r\n\r\n"
     "n").encode())
time.sleep(0.2)
# Delete the target while the conditional upload is streaming.
status_del, _, _ = request("DELETE", card_url(api + "/sub-race.txt"))
try:
    sub_sock.sendall(b"ew!")
except OSError:
    pass
sub_response = b""
try:
    while True:
        chunk = sub_sock.recv(4096)
        if not chunk:
            break
        sub_response += chunk
except OSError:
    pass
sub_sock.close()
check("conditional publication fails if target disappears",
      status_del == 204 and b" 412 " in sub_response and
      not os.path.exists(os.path.join(api_full, "sub-race.txt")),
      sub_response[:60].decode("latin1", "replace"))

# ---- MKCOL -----------------------------------------------------------
status, _, _ = request("MKCOL", card_url(api + "/NewDir"))
check("MKCOL creates directory", status == 201 and os.path.isdir(os.path.join(api_full, "NewDir")),
      str(status))
status, _, _ = request("MKCOL", card_url(api + "/NewDir"))
check("MKCOL conflict is a failure", status == 405, str(status))
status, _, _ = request("MKCOL", card_url(api + "/DoesNotExist/Child"))
check("MKCOL missing parent returns 409", status == 409, str(status))
status, _, _ = request("MKCOL", card_url(api + "/.hidden-dir"))
check("MKCOL rejects hidden name", status == 403 and
      not os.path.exists(os.path.join(api_full, ".hidden-dir")), str(status))
status, _, _ = request("MKCOL", card_url("/"))
check("MKCOL rejects share root", status == 403, str(status))
status, _, _ = request("MKCOL", card_url(api + "/TrailingDir") + "/")
check("MKCOL accepts trailing slash", status == 201 and
      os.path.isdir(os.path.join(api_full, "TrailingDir")), str(status))

# ---- names with non-ASCII and URL delimiters ------------------------
special_name = "Song #1 ? % ü.flac"
status, _, _ = put(api + "/" + special_name, "tune")
check("PUT accepts encoded unicode and delimiters", status == 201, str(status))
_, _, special_payload, _ = listing(api)
check("listing reports unicode/delimiter name verbatim",
      special_payload and special_name in names(special_payload))
status, _, data = request("GET", card_url(api + "/" + special_name))
check("GET returns unicode/delimiter file", status == 200 and data == b"tune", str(status))
copy_name = "Copy ü.flac"
status, _, _ = request("COPY", card_url(api + "/" + special_name),
                       headers={"Destination": card_url(api + "/" + copy_name),
                                "Overwrite": "F"})
check("COPY destination URL segments decoded", status == 201 and
      os.path.exists(os.path.join(api_full, copy_name)), str(status))
move_name = "Moved #ü.flac"
status, _, _ = request("MOVE", card_url(api + "/" + copy_name),
                       headers={"Destination": card_url(api + "/" + move_name),
                                "Overwrite": "F"})
check("MOVE destination URL segments decoded", status == 201 and
      os.path.exists(os.path.join(api_full, move_name)) and
      not os.path.exists(os.path.join(api_full, copy_name)), str(status))
status, _, _ = request("DELETE", card_url(api + "/" + move_name))
check("DELETE unicode/delimiter file", status == 204, str(status))

# ---- path safety -----------------------------------------------------
for label, path in [
    ("encoded slash", "/files/ApiFiles/a%2Fb"),
    ("encoded backslash", "/files/ApiFiles/a%5Cb"),
    ("dot segment", "/files/ApiFiles/./x"),
    ("dotdot segment", "/files/ApiFiles/../escape"),
    ("encoded dotdot", "/files/ApiFiles/%2e%2e/escape"),
    ("double slash", "/files/ApiFiles//double"),
    ("hidden file", "/files/ApiFiles/.secret"),
    ("system file", "/files/ApiFiles/System%20Volume%20Information"),
]:
    status, _, _ = request("PUT", path, body="x")
    check(f"PUT rejects ambiguous/protected path: {label}", status in (400, 403), str(status))
check("ambiguous PUTs created nothing", not os.path.exists(os.path.join(share, "escape")))
check("outside secret untouched", open(os.path.join(share, "outside-secret.txt"), encoding="utf-8").read() == "outside\n")
status, _, _ = request("GET", card_url(api + "/.secret"))
check("hidden file cannot be fetched directly", status in (403, 404), str(status))
status, _, _ = request("DELETE", card_url(api + "/.secret"))
check("hidden file cannot be deleted directly", status in (403, 404) and
      os.path.exists(os.path.join(api_full, ".secret")), str(status))
status, _, _ = request("GET", card_url(api + "/Sub/Deep.txt") + "/../File.txt")
check("literal dotdot request rejected", status in (400, 403, 404), str(status))

# ---- MOVE ------------------------------------------------------------
put(api + "/MoveMe.txt", "move content")
status, _, _ = request("MOVE", card_url(api + "/MoveMe.txt"),
                       headers={"Destination": card_url(api + "/NewDir/Renamed.txt"),
                                "Overwrite": "F"})
check("MOVE file to new leaf name", status == 201 and
      os.path.exists(os.path.join(api_full, "NewDir", "Renamed.txt")) and
      not os.path.exists(os.path.join(api_full, "MoveMe.txt")), str(status))
put(api + "/MoveSource.txt", "source")
put(api + "/Collision.txt", "destination")
status, _, _ = request("MOVE", card_url(api + "/MoveSource.txt"),
                       headers={"Destination": card_url(api + "/Collision.txt"),
                                "Overwrite": "F"})
check("MOVE collision returns 412 without overwrite", status == 412 and
      open(os.path.join(api_full, "MoveSource.txt"), encoding="utf-8").read() == "source" and
      open(os.path.join(api_full, "Collision.txt"), encoding="utf-8").read() == "destination",
      str(status))
put(api + "/CaseSource.txt", "casesource")
put(api + "/TargetCase.txt", "casetarget")
status, _, _ = request("MOVE", card_url(api + "/CaseSource.txt"),
                       headers={"Destination": card_url(api + "/targetcase.txt"),
                                "Overwrite": "F"})
check("MOVE detects case-insensitive collision", status == 412 and
      os.path.exists(os.path.join(api_full, "CaseSource.txt")) and
      open(os.path.join(api_full, "TargetCase.txt"), encoding="utf-8").read() == "casetarget",
      str(status))
os.makedirs(os.path.join(api_full, "DirMove"), exist_ok=True)
put(api + "/DirMove/Child.txt", "child")
status, _, _ = request("MOVE", card_url(api + "/DirMove"),
                       headers={"Destination": card_url(api + "/NewDir/DirMoved"),
                                "Overwrite": "F"})
check("MOVE directory to new leaf name", status == 201 and
      os.path.exists(os.path.join(api_full, "NewDir", "DirMoved", "Child.txt")) and
      not os.path.exists(os.path.join(api_full, "DirMove")), str(status))
os.makedirs(os.path.join(api_full, "Tree", "Sub"), exist_ok=True)
put(api + "/Tree/Sub/keep.txt", "keep")
status, _, _ = request("MOVE", card_url(api + "/Tree"),
                       headers={"Destination": card_url(api + "/Tree/Sub/InsideTree"),
                                "Overwrite": "F"})
check("MOVE rejects destination inside source", status == 409 and
      os.path.exists(os.path.join(api_full, "Tree", "Sub", "keep.txt")), str(status))
status, _, _ = request("MOVE", card_url(api + "/Tree"),
                       headers={"Destination": card_url(api + "/tree/Sub/InsideTree"),
                                "Overwrite": "F"})
check("MOVE rejects case-insensitive descendant destination", status == 409, str(status))
status, _, _ = request("MOVE", card_url(api + "/Tree"),
                       headers={"Destination": "/files/../escape", "Overwrite": "F"})
check("MOVE rejects traversal destination", status == 403, str(status))
status, _, _ = request("MOVE", card_url(api + "/Tree"),
                       headers={"Destination": "/other/escape", "Overwrite": "F"})
check("MOVE rejects destination outside /files", status in (400, 403), str(status))
status, _, _ = request("MOVE", card_url(api + "/Tree"),
                       headers={"Destination": "/files/", "Overwrite": "F"})
check("MOVE rejects root destination", status == 403, str(status))
status, _, _ = request("MOVE", "/files/",
                       headers={"Destination": card_url(api + "/RootMove"), "Overwrite": "F"})
check("MOVE rejects share root source", status == 403, str(status))
if has_symlink:
    status, _, _ = request("MOVE", card_url(api + "/out-link"),
                           headers={"Destination": card_url(api + "/link-moved"),
                                    "Overwrite": "F"})
    check("MOVE rejects symlink source", status == 403 and
          os.path.islink(os.path.join(api_full, "out-link")) and
          not os.path.exists(os.path.join(api_full, "link-moved")) and
          open(os.path.join(share, "outside-secret.txt"), encoding="utf-8").read() == "outside\n",
          str(status))
    os.makedirs(os.path.join(api_full, "link-dir-target"), exist_ok=True)
    try:
        os.symlink("link-dir-target", os.path.join(api_full, "link-dir"))
    except OSError:
        pass
    status, _, _ = put(api + "/link-dir/through.txt", "bad")
    check("PUT through symlink directory rejected", status == 403 and
          not os.path.exists(os.path.join(api_full, "link-dir-target", "through.txt")), str(status))
    try:
        os.unlink(os.path.join(api_full, "link-dir"))
    except OSError:
        pass
status, _, _ = request("MOVE", card_url(api + "/MoveSource.txt"),
                       headers={"Destination": card_url(api + "/OverwriteT.txt"),
                                "Overwrite": "T"})
check("MOVE rejects Overwrite: T", status == 400 and
      os.path.exists(os.path.join(api_full, "MoveSource.txt")), str(status))
status, _, _ = request("MOVE", card_url(api + "/missing-move.txt"),
                       headers={"Destination": card_url(api + "/x.txt"), "Overwrite": "F"})
check("MOVE missing source returns 404", status == 404, str(status))

# ---- COPY ------------------------------------------------------------
put(api + "/CopySource.txt", "copy content")
status, _, _ = request("COPY", card_url(api + "/CopySource.txt"),
                       headers={"Destination": card_url(api + "/CopyDest.txt"),
                                "Overwrite": "F"})
check("COPY file creates independent copy", status == 201 and
      os.path.exists(os.path.join(api_full, "CopySource.txt")) and
      open(os.path.join(api_full, "CopyDest.txt"), encoding="utf-8").read() == "copy content",
      str(status))
put(api + "/CopySource.txt", "changed")
check("COPY file content independent of later source edit",
      open(os.path.join(api_full, "CopyDest.txt"), encoding="utf-8").read() == "copy content")
status, _, _ = request("COPY", card_url(api + "/CopySource.txt"),
                       headers={"Destination": card_url(api + "/CopyDest.txt"),
                                "Overwrite": "F"})
check("COPY collision returns 412 and keeps destination", status == 412 and
      open(os.path.join(api_full, "CopyDest.txt"), encoding="utf-8").read() == "copy content",
      str(status))
status, _, _ = request("COPY", card_url(api + "/CopySource.txt"),
                       headers={"Destination": card_url(api + "/CopySource.txt"),
                                "Overwrite": "F"})
check("COPY onto itself returns 412", status == 412, str(status))
copy_tree = os.path.join(api_full, "CopyTree")
os.makedirs(os.path.join(copy_tree, "Nested", "Empty"), exist_ok=True)
with open(os.path.join(copy_tree, "Root.txt"), "w", encoding="utf-8") as f:
    f.write("root\n")
with open(os.path.join(copy_tree, "Nested", "Two.txt"), "w", encoding="utf-8") as f:
    f.write("two\n")
with open(os.path.join(copy_tree, ".hidden"), "w", encoding="utf-8") as f:
    f.write("hidden\n")
os.makedirs(os.path.join(copy_tree, "System Volume Information"), exist_ok=True)
with open(os.path.join(copy_tree, "System Volume Information", "x"), "w", encoding="utf-8") as f:
    f.write("system\n")
status, _, _ = request("COPY", card_url(api + "/CopyTree"),
                       headers={"Destination": card_url(api + "/CopiedTree"),
                                "Overwrite": "F"})
copied_tree = os.path.join(api_full, "CopiedTree")
check("COPY directory tree recursively", status == 201 and
      open(os.path.join(copied_tree, "Root.txt"), encoding="utf-8").read() == "root\n" and
      open(os.path.join(copied_tree, "Nested", "Two.txt"), encoding="utf-8").read() == "two\n" and
      os.path.isdir(os.path.join(copied_tree, "Nested", "Empty")), str(status))
check("COPY directory skips hidden/system descendants",
      not os.path.exists(os.path.join(copied_tree, ".hidden")) and
      not os.path.exists(os.path.join(copied_tree, "System Volume Information")))
status, _, _ = request("COPY", card_url(api + "/Tree"),
                       headers={"Destination": card_url(api + "/tree/CopyInside"),
                                "Overwrite": "F"})
check("COPY rejects case-insensitive descendant destination", status == 409, str(status))
status, _, _ = request("COPY", "/files/",
                       headers={"Destination": card_url(api + "/RootCopy"), "Overwrite": "F"})
check("COPY rejects share root source", status == 403, str(status))
if has_symlink:
    link_tree = os.path.join(api_full, "LinkTree")
    os.makedirs(link_tree, exist_ok=True)
    with open(os.path.join(link_tree, "ok.txt"), "w", encoding="utf-8") as f:
        f.write("ok\n")
    os.symlink("../outside-secret.txt", os.path.join(link_tree, "bad-link"))
    status, _, _ = request("COPY", card_url(api + "/LinkTree"),
                           headers={"Destination": card_url(api + "/LinkCopy"),
                                    "Overwrite": "F"})
    check("COPY directory containing symlink fails without partial destination",
          status >= 500 and not os.path.exists(os.path.join(api_full, "LinkCopy")),
          str(status))
temps = [name for name in os.listdir(api_full)
         if name.startswith(".fiio-copy-") or name.startswith(".fiio-put-")]
check("COPY leaves no temporary files", not temps, repr(temps))

# ---- DELETE ----------------------------------------------------------
put(api + "/DeleteFile.txt", "bye")
status, _, _ = request("DELETE", card_url(api + "/DeleteFile.txt"))
check("DELETE file removes it", status == 204 and
      not os.path.exists(os.path.join(api_full, "DeleteFile.txt")), str(status))
os.makedirs(os.path.join(api_full, "EmptyDelete"))
status, _, _ = request("DELETE", card_url(api + "/EmptyDelete"))
check("DELETE empty folder without Depth", status == 204 and
      not os.path.exists(os.path.join(api_full, "EmptyDelete")), str(status))
os.makedirs(os.path.join(api_full, "NonEmpty", "Nested"))
with open(os.path.join(api_full, "NonEmpty", "Nested", "file.txt"), "w", encoding="utf-8") as f:
    f.write("nested\n")
with open(os.path.join(api_full, "NonEmpty", ".hidden-inside"), "w", encoding="utf-8") as f:
    f.write("hidden\n")
status, _, _ = request("DELETE", card_url(api + "/NonEmpty"))
check("DELETE nonempty folder without Depth returns 409",
      status == 409 and os.path.exists(os.path.join(api_full, "NonEmpty", "Nested", "file.txt")),
      str(status))
status, _, _ = request("DELETE", card_url(api + "/NonEmpty"), headers={"Depth": "0"})
check("DELETE nonempty folder with Depth 0 returns 409",
      status == 409 and os.path.exists(os.path.join(api_full, "NonEmpty")), str(status))
status, _, _ = request("DELETE", card_url(api + "/NonEmpty"), headers={"Depth": "infinity"})
check("DELETE nonempty folder with Depth infinity removes tree",
      status == 204 and not os.path.exists(os.path.join(api_full, "NonEmpty")), str(status))
if has_symlink:
    sym_tree = os.path.join(api_full, "SymDelete")
    os.makedirs(sym_tree)
    with open(os.path.join(sym_tree, "keep.txt"), "w", encoding="utf-8") as f:
        f.write("keep\n")
    os.symlink("../outside-secret.txt", os.path.join(sym_tree, "link"))
    status, _, _ = request("DELETE", card_url(api + "/SymDelete"), headers={"Depth": "infinity"})
    check("recursive DELETE never follows links",
          status == 204 and not os.path.exists(sym_tree) and
          open(os.path.join(share, "outside-secret.txt"), encoding="utf-8").read() == "outside\n",
          str(status))
    status, _, _ = request("DELETE", card_url(api + "/out-link"))
    check("DELETE rejects top-level symlink", status == 403 and
          os.path.islink(os.path.join(api_full, "out-link")), str(status))
status, _, _ = request("DELETE", "/files/", headers={"Depth": "infinity"})
check("DELETE rejects share root even with Depth infinity",
      status == 403 and os.path.isdir(api_full), str(status))
status, _, _ = request("DELETE", card_url(api + "/missing-delete"))
check("DELETE missing path returns 404", status == 404, str(status))

# ---- resource limits -------------------------------------------------
long_segment = "a" * 300
status, _, _ = put(api + "/" + long_segment, "x")
check("overlong path segment rejected", status in (400, 403, 414), str(status))
long_path = api + "/" + "/".join(["segment"] * 140)
status, _, _ = request("PUT", "/files" + "/".join(enc_seg(p) for p in long_path.split("/")),
                       body="x")
check("overlong total path rejected", status in (400, 403, 414), str(status))
deep_root = os.path.join(api_full, "Deep")
os.makedirs(deep_root, exist_ok=True)
current = deep_root
for index in range(40):
    current = os.path.join(current, f"d{index}")
    os.makedirs(current, exist_ok=True)
with open(os.path.join(current, "end.txt"), "w", encoding="utf-8") as f:
    f.write("end\n")
status, _, _ = request("DELETE", card_url(api + "/Deep"), headers={"Depth": "infinity"})
check("deep recursive DELETE reports incomplete instead of crashing",
      status >= 400 and os.path.exists(os.path.join(api_full, "Deep")), str(status))
# Server must remain responsive after the incomplete operation.
check("server remains healthy after incomplete DELETE", listing(api)[0] == 200)
import shutil
shutil.rmtree(deep_root, ignore_errors=True)

# ---- early PUT rejections close keep-alive ---------------------------
raw_cases = [
    ("hidden path", "/files/ApiFiles/.secret", "blocked", {}, 403),
    ("encoded traversal", "/files/ApiFiles/%2e%2e/escape", "blocked", {}, 403),
    ("missing parent", "/files/ApiFiles/NoParent/blocked.txt", "blocked", {}, 409),
    ("directory target", "/files/ApiFiles/Sub", "blocked", {}, 409),
    ("root target", "/files", "blocked", {}, 403),
    ("stale validator", card_url(api + "/File.txt"), "blocked", {"If-Match": '"stale"'}, 412),
    ("disallowed thumbnail type", "/files/.fiio-disc-host/thumbs/bad.txt", "blocked", {}, 403),
]
for label, path, body, extra_headers, expected in raw_cases:
    head, resp_body, closed = raw_put(path, body, extra_headers)
    status_ok = f"HTTP/1.1 {expected} " in head
    close_header = "connection: close" in head.lower()
    check(f"early PUT rejection closes keep-alive: {label}",
          status_ok and close_header and closed,
          f"{head.splitlines()[:1]} close={close_header} eof={closed}")
with open(os.path.join(api_full, "File.txt"), encoding="utf-8") as f:
    check("early rejected PUTs changed no file", f.read() == "visible file\n")

# ---- narrow photo thumbnail cache allowlist --------------------------
manifest_status, manifest_headers, _ = request("GET", "/api/manifest")
manifest_etag = manifest_headers.get("etag", "")
status, _, _ = request("MKCOL", "/files/.fiio-disc-host/")
check("thumbnail root MKCOL allowed", status == 201 and
      os.path.isdir(os.path.join(share, ".fiio-disc-host")), str(status))
status, _, _ = request("MKCOL", "/files/.fiio-disc-host/thumbs/")
thumbs_dir = os.path.join(share, ".fiio-disc-host", "thumbs")
check("thumbnail dir MKCOL allowed", status == 201 and os.path.isdir(thumbs_dir), str(status))
status, _, _ = request("MKCOL", "/files/.fiio-disc-host/thumbs/")
check("thumbnail dir MKCOL conflict remains a failure", status == 405, str(status))
thumb_path = "/files/.fiio-disc-host/thumbs/abc123_42.jpg"
status, _, _ = request("PUT", thumb_path, body=b"thumb-bytes",
                       headers={"Content-Type": "image/jpeg"})
check("thumbnail PUT allowed", status == 201 and
      open(os.path.join(thumbs_dir, "abc123_42.jpg"), "rb").read() == b"thumb-bytes",
      str(status))
status, _, data = request("GET", thumb_path)
check("thumbnail GET allowed", status == 200 and data == b"thumb-bytes", str(status))
status, hdrs, data = request("HEAD", thumb_path)
check("thumbnail HEAD allowed", status == 200 and data == b"", str(status))
status, _, _ = request("GET", "/files/.fiio-disc-host/thumbs/missing_1.jpg")
check("missing thumbnail returns 404", status == 404, str(status))

for label, method, path, headers, expected in [
    ("hidden root listing", "GET", "/files/.fiio-disc-host/?list=1", {}, 403),
    ("hidden root HTML", "GET", "/files/.fiio-disc-host/", {}, 403),
    ("hidden thumbs listing", "GET", "/files/.fiio-disc-host/thumbs/?list=1", {}, 403),
    ("hidden thumbs HTML", "GET", "/files/.fiio-disc-host/thumbs/", {}, 403),
    ("hidden state file", "GET", "/files/.fiio-disc-host/state.json", {}, 403),
    ("other hidden MKCOL", "MKCOL", "/files/.fiio-disc-host/other/", {}, 403),
    ("nested thumb MKCOL", "MKCOL", "/files/.fiio-disc-host/thumbs/sub/", {}, 403),
    ("thumbnail wrong extension", "GET", "/files/.fiio-disc-host/thumbs/abc123_42.txt", {}, 403),
    ("thumbnail nested path", "GET", "/files/.fiio-disc-host/thumbs/sub/abc.jpg", {}, 403),
    ("thumbnail DELETE", "DELETE", thumb_path, {}, 403),
    ("thumbnail MOVE", "MOVE", thumb_path,
     {"Destination": "/files/.fiio-disc-host/thumbs/moved.jpg", "Overwrite": "F"}, 403),
    ("thumbnail COPY", "COPY", thumb_path,
     {"Destination": "/files/.fiio-disc-host/thumbs/copied.jpg", "Overwrite": "F"}, 403),
]:
    status, _, _ = request(method, path, headers=headers)
    check(f"thumbnail allowlist denies {label}", status == expected, str(status))
status, _, _ = request("PUT", "/files/.fiio-disc-host/state.json", body="bad")
check("thumbnail allowlist denies hidden state PUT", status == 403 and
      not os.path.exists(os.path.join(share, ".fiio-disc-host", "state.json")), str(status))
status, _, bad_thumb = request("PUT", "/files/.fiio-disc-host/thumbs/bad%20name.jpg", body="bad")
check("thumbnail allowlist rejects unsafe thumbnail name", status == 403, str(status))
root_after_thumb, _, root_thumb_payload, _ = listing("/")
check("hidden thumbnail folder is never listed",
      root_after_thumb == 200 and root_thumb_payload and
      ".fiio-disc-host" not in names(root_thumb_payload))

check("denied thumbnail DELETE leaves file intact",
      os.path.exists(os.path.join(thumbs_dir, "abc123_42.jpg")))
status, _, _ = request("PUT", "/files/.fiio-disc-host/thumbs/second_7.jpg", body=b"second")
status2, _, _ = request("MKCOL", "/files/.fiio-disc-host/thumbs/extra/")
manifest_after, after_headers, after_body = request(
    "GET", "/api/manifest", headers={"If-None-Match": manifest_etag})
check("thumbnail writes do not invalidate the music manifest",
      manifest_status == 200 and bool(manifest_etag) and status == 201 and
      status2 == 403 and manifest_after == 304 and after_body == b"" and
      after_headers.get("etag") == manifest_etag,
      f"warm={manifest_status} etag={manifest_etag!r} put={status} mkcol={status2} "
      f"after={manifest_after} newetag={after_headers.get('etag')!r} body={after_body[:80]!r}")

# ---- large shallow listing supports the 20000-entry manifest limit --
many_dir = os.path.join(api_full, "Many")
os.makedirs(many_dir, exist_ok=True)
for index in range(20000):
    fd = os.open(os.path.join(many_dir, f"f{index:05d}.txt"), os.O_WRONLY | os.O_CREAT, 0o644)
    os.close(fd)
many_status, many_headers, many_payload, _ = listing(api + "/Many")
many_names = names(many_payload) if many_payload else []
check("shallow listing supports 20000 entries",
      many_status == 200 and len(many_names) == 20000 and
      many_names[0] == "f00000.txt" and many_names[-1] == "f19999.txt" and
      bool(many_headers.get("etag")),
      f"status={many_status} count={len(many_names)}")
extra_file = os.path.join(many_dir, "f20000.txt")
fd = os.open(extra_file, os.O_WRONLY | os.O_CREAT, 0o644)
os.close(fd)
over_status, _, over_payload, over_raw = listing(api + "/Many")
check("shallow listing rejects an incomplete over-limit listing",
      over_status == 500 and over_payload is None, f"{over_status} {over_raw[:80]!r}")
os.unlink(extra_file)
shutil.rmtree(many_dir, ignore_errors=True)

print(f"PASS={passed} FAIL={failed}")
sys.exit(1 if failed else 0)
