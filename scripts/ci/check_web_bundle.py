#!/usr/bin/env python3
"""Check the release fiio-disc-host-web.tar asset before publishing.

The device installs this archive with app/src/web_bundle.c, which accepts only
plain ustar regular files/folders under its card limits and requires
index.html. The model package lives outside web/ (models/ next to web/ in the
card package), so the web archive must never contain it.
"""

import argparse
import os
import re
import stat
import sys
import tarfile

MAX_ENTRIES = 512
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_TOTAL_BYTES = 32 * 1024 * 1024
MAX_PARTS = 6
ALLOWED_PART = re.compile(r"^[A-Za-z0-9_.-]+$")


class BundleError(Exception):
    pass


def fail(message):
    raise BundleError(message)


def normalize(name):
    while name.startswith("./"):
        name = name[2:]
    if name in ("", "."):
        return None
    return name.rstrip("/")


def check_name(name):
    parts = name.split("/")
    if len(parts) > MAX_PARTS:
        fail("web archive entry %r is nested too deep" % name)
    for part in parts:
        if not part or part.startswith(".") or not ALLOWED_PART.match(part):
            fail("web archive entry %r has a name the card does not allow" % name)
    if "models" in parts:
        fail("web archive must not contain models (%r)" % name)


def check_ustar_headers(path):
    with open(path, "rb") as handle:
        while True:
            block = handle.read(512)
            if len(block) != 512:
                fail("web archive is truncated or has no end marker")
            if not any(block):
                return
            if block[257:263] != b"ustar\x00" or block[263:265] != b"00":
                fail("web archive is not plain ustar")
            if block[156:157] not in (b"0", b"\x00", b"5"):
                fail("web archive contains an entry that is not a regular file or folder")
            field = block[124:136].rstrip(b"\x00 ").lstrip(b" ")
            try:
                size = int(field or b"0", 8)
            except ValueError:
                fail("web archive has an unreadable entry size")
            handle.seek(((size + 511) // 512) * 512, 1)


def verify_web_bundle(path, max_entries=MAX_ENTRIES, max_file=MAX_FILE_BYTES, max_total=MAX_TOTAL_BYTES):
    try:
        info = os.stat(path)
    except OSError as error:
        fail("%s: %s" % (path, error))
    if not stat.S_ISREG(info.st_mode):
        fail("%s: not a regular file" % path)
    check_ustar_headers(path)

    entries = 0
    total = 0
    saw_index = False
    files = []
    try:
        with tarfile.open(path, "r:") as archive:
            for member in archive:
                name = normalize(member.name)
                if not member.isdir() and not member.isfile():
                    fail("web archive entry %r is not a regular file or folder" % member.name)
                if name is None:
                    if member.isdir():
                        continue
                    fail("web archive has a file with the root folder name")
                check_name(name)
                entries += 1
                if entries > max_entries:
                    fail("web archive has more than %d entries" % max_entries)
                if member.isdir():
                    continue
                if member.size > max_file:
                    fail("web archive entry %r is %d bytes, over the %d-byte file limit" % (name, member.size, max_file))
                total += member.size
                if total > max_total:
                    fail("web archive total %d bytes is over the %d-byte bundle limit" % (total, max_total))
                files.append((name, member.size))
                if name == "index.html" and member.size > 0:
                    saw_index = True
    except (OSError, tarfile.TarError) as error:
        fail("web archive: %s" % error)
    if not saw_index:
        fail("web archive has no non-empty index.html")
    return {"entries": entries, "files": len(files), "bytes": total}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Validate the release web bundle tar archive")
    parser.add_argument("tar", help="path to fiio-disc-host-web.tar")
    args = parser.parse_args(argv)
    try:
        summary = verify_web_bundle(args.tar)
        print(
            "Web archive verified: %d entries, %d files, %d bytes (limits: %d entries, %d bytes/file, %d bytes total)"
            % (
                summary["entries"],
                summary["files"],
                summary["bytes"],
                MAX_ENTRIES,
                MAX_FILE_BYTES,
                MAX_TOTAL_BYTES,
            )
        )
        return 0
    except BundleError as error:
        print("web bundle: %s" % error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
