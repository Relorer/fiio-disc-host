#!/usr/bin/env python3
"""Integration checks for the Host Books API and OPDS 1.2 server.

Usage: test_books.py <test_servers-binary>
Creates fictional fixtures in temporary shares, starts the real native server
on custom ports, and exercises catalog scanning, metadata/covers, editing,
grouping, persistence across restart, rescans, OPDS XML navigation/pagination,
byte-for-byte downloads and Basic-auth/access control.
"""
import base64
import io
import json
import os
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
import zlib

BIN = os.path.abspath(sys.argv[1])
DATA_DIR = "/tmp/sdcard/apps/fiio-disc-host/data"
LINK_SETTINGS = os.path.join(DATA_DIR, "link_settings")
ATOM = "{http://www.w3.org/2005/Atom}"

passed = 0
failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print("  ok   " + name)
    else:
        failed += 1
        print("  FAIL " + name + ((" (" + str(detail) + ")") if detail else ""))


def png_bytes():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(
            ">I", zlib.crc32(kind + data) & 0xFFFFFFFF
        )

    raw = b"\x00\x00\x80\x00\xff"
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


PNG = png_bytes()
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"


def write_epub(path, title, authors, series=None, index=None, language="en",
               description=None, cover=None, cover_media="image/png",
               extra_metadata="", malformed=False):
    if malformed:
        with open(path, "wb") as f:
            f.write(b"this is not a zip archive")
        return
    metadata = [
        "<dc:title>%s</dc:title>" % title,
    ]
    for author in authors:
        metadata.append("<dc:creator>%s</dc:creator>" % author)
    if language:
        metadata.append("<dc:language>%s</dc:language>" % language)
    if description is not None:
        metadata.append("<dc:description>%s</dc:description>" % description)
    if series is not None:
        metadata.append('<meta name="calibre:series" content="%s"/>' % series)
        if index is not None:
            metadata.append('<meta name="calibre:series_index" content="%s"/>' % index)
    metadata.append(extra_metadata)
    manifest = [
        '<item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>'
    ]
    if cover is not None:
        ext = "jpg" if cover_media == "image/jpeg" else "png"
        manifest.append(
            '<item id="cover-img" href="images/cover.%s" media-type="%s" properties="cover-image"/>'
            % (ext, cover_media)
        )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
        "<metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\">"
        + "".join(metadata)
        + "</metadata><manifest>"
        + "".join(manifest)
        + '</manifest><spine><itemref idref="ch1"/></spine></package>'
    )
    container = (
        '<?xml version="1.0"?>'
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" '
        'media-type="application/oebps-package+xml"/></rootfiles></container>'
    )
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        z.writestr(
            "META-INF/container.xml", container, compress_type=zipfile.ZIP_DEFLATED
        )
        z.writestr(
            "OEBPS/content.opf", opf, compress_type=zipfile.ZIP_DEFLATED
        )
        z.writestr(
            "OEBPS/text/ch1.xhtml",
            "<html><body>Fictional text</body></html>",
            compress_type=zipfile.ZIP_DEFLATED,
        )
        if cover is not None:
            ext = "jpg" if cover_media == "image/jpeg" else "png"
            z.writestr(
                "OEBPS/images/cover." + ext,
                cover,
                compress_type=zipfile.ZIP_DEFLATED,
            )


def write_fb2(path, title, author, series=None, index=None, language="ru",
              description=None, cover=None, encoding="utf-8"):
    if encoding == "windows-1251":
        # ASCII markup, Cyrillic text bytes in cp1251.
        text_template = (
            '<?xml version="1.0" encoding="windows-1251"?>'
            '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" '
            'xmlns:l="http://www.w3.org/1999/xlink"><description><title-info>'
            "<author><first-name>{first}</first-name><last-name>{last}</last-name></author>"
            "<book-title>{title}</book-title><lang>ru</lang>"
            "{extra}</title-info></description><body><section><p>x</p></section></body>"
            "{binary}</FictionBook>"
        )
        extra = ""
        if series:
            extra += '<sequence name="{series}" number="{index}"/>'
        if cover is not None:
            extra += '<coverpage><image l:href="#cover.jpg"/></coverpage>'
        binary = ""
        if cover is not None:
            binary = (
                '<binary id="cover.jpg" content-type="image/jpeg">'
                + base64.b64encode(cover).decode("ascii")
                + "</binary>"
            )
        xml = text_template.format(
            first=author[0], last=author[1], title=title, extra=extra, binary=binary
        )
        with open(path, "wb") as f:
            f.write(xml.replace("{series}", series or "").replace("{index}", str(index or "")).encode("windows-1251"))
        return
    extra = ""
    if series is not None:
        extra += '<sequence name="%s" number="%s"/>' % (series, index)
    if cover is not None:
        extra += '<coverpage><image l:href="#cover.jpg"/></coverpage>'
    annotation = ""
    if description:
        annotation = "<annotation><p>%s</p></annotation>" % description
    binary = ""
    if cover is not None:
        binary = (
            '<binary id="cover.jpg" content-type="image/jpeg">'
            + base64.b64encode(cover).decode("ascii")
            + "</binary>"
        )
    xml = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" '
        'xmlns:l="http://www.w3.org/1999/xlink"><description><title-info>'
        "<author><first-name>%s</first-name><last-name>%s</last-name></author>"
        "<book-title>%s</book-title>%s%s<lang>%s</lang>%s</title-info></description>"
        "<body><section><p>Fictional text</p></section></body>%s</FictionBook>"
        % (author[0], author[1], title, annotation, extra, language, "", binary)
    )
    with open(path, "w", encoding="utf-8") as f:
        f.write(xml)


class Server:
    def __init__(self, share, port, logpath):
        self.share = share
        self.port = port
        self.logpath = logpath
        self.proc = None

    def start(self):
        log = open(self.logpath, "w")
        self.proc = subprocess.Popen(
            [BIN, self.share, str(self.port)], stdout=log, stderr=subprocess.STDOUT
        )
        for _ in range(80):
            time.sleep(0.05)
            if os.path.exists(self.logpath):
                with open(self.logpath) as f:
                    if "READY" in f.read():
                        return
            if self.proc.poll() is not None:
                break
        raise RuntimeError("server did not start: " + open(self.logpath).read())

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=3)
        self.proc = None


def request(port, path, method="GET", body=None, headers=None, auth=None):
    url = "http://127.0.0.1:%d%s" % (port, path)
    data = None
    if body is not None:
        if isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = body
    req = urllib.request.Request(url, data=data, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    if auth:
        token = base64.b64encode(auth.encode("utf-8")).decode("ascii")
        req.add_header("Authorization", "Basic " + token)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


def json_get(port, path, auth=None):
    status, headers, body = request(port, path, auth=auth)
    if status != 200:
        raise AssertionError("GET %s -> %s %s" % (path, status, body[:200]))
    return json.loads(body.decode("utf-8"))


def link_href(entry, rel):
    for link in entry.findall(ATOM + "link"):
        if link.attrib.get("rel") == rel:
            return link.attrib.get("href")
    return None


def parse_xml(body):
    return ET.fromstring(body)


def make_share():
    share = tempfile.mkdtemp(prefix="fiio-books-share-")
    books = os.path.join(share, "Books")
    other = os.path.join(share, "Other")
    os.makedirs(books)
    os.makedirs(other)
    os.makedirs(os.path.join(share, ".fiio-disc-host"))
    with open(os.path.join(share, ".fiio-disc-host", "state.json"), "w") as f:
        json.dump({"version": 1, "settings": {"bookFolders": ["/Books"]}}, f)
    # EPUB + PDF under matching stems group as one book (two formats).
    write_epub(
        os.path.join(books, "Quiet Meridian.epub"),
        "The Quiet &amp; Meridian",
        ["Ada Examples", "Boris Example"],
        series="Meridian",
        index=2,
        language="en",
        description="A &lt;quiet&gt; tale &amp; more.",
        cover=PNG,
        cover_media="image/png",
    )
    with open(os.path.join(books, "Quiet Meridian.pdf"), "wb") as f:
        f.write(b"%PDF-1.4\n% fictional pdf\n")
    # Different edition with a different stem stays separate.
    with open(os.path.join(books, "Quiet Meridian (2nd ed).pdf"), "wb") as f:
        f.write(b"%PDF-1.4\n% second edition\n")
    # Cyrillic FB2 with XML punctuation and JPEG cover.
    write_fb2(
        os.path.join(books, "Тихий берег.fb2"),
        "Тихий &amp; берег &lt;1&gt;",
        ("Иван", "Петров"),
        series="Берег",
        index=3,
        language="ru",
        description="Описание книги.",
        cover=JPEG,
    )
    # Windows-1251 FB2, missing art.
    write_fb2(
        os.path.join(books, "Old Encoding.fb2"),
        "Старая книга",
        ("Анна", "Иванова"),
        encoding="windows-1251",
    )
    # Valid EPUB without art.
    write_epub(
        os.path.join(books, "No Art.epub"),
        "No Art Book",
        ["Case Writer"],
        language="en",
    )
    # Malformed EPUB and a plain PDF fall back to filename titles.
    write_epub(os.path.join(books, "Broken.epub"), "", [], malformed=True)
    with open(os.path.join(books, "Plain.pdf"), "wb") as f:
        f.write(b"%PDF-1.4\n% plain\n")
    # Book file outside the configured book folder is not discovered.
    write_epub(
        os.path.join(other, "Secret.epub"),
        "Outside Scope",
        ["Hidden Author"],
        language="en",
    )
    return share


def find_book(books, title):
    return next((b for b in books if b["title"] == title), None)


def find_file(book, fmt):
    return next((f for f in book["files"] if f["format"] == fmt), None)


def main():
    original_settings = None
    if os.path.exists(LINK_SETTINGS):
        original_settings = open(LINK_SETTINGS).read()
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(LINK_SETTINGS, "w") as f:
        f.write("http=1\nmdns=0\npin_on=0\n")

    share = make_share()
    port = 18140
    logpath = os.path.join(tempfile.mkdtemp(prefix="fiio-books-log-"), "server.log")
    server = Server(share, port, logpath)
    empty_share = None
    paged_share = None
    trunc_share = None
    servers = []
    try:
        server.start()
        servers.append(server)

        # ---- Stage 1: catalog discovery and metadata ----
        print("== books catalog ==")
        catalog = json_get(port, "/api/books")
        books = catalog["books"]
        check("catalog lists books", len(books) >= 7, len(books))
        check("configured folder reported", catalog["folders"] == ["/Books"], catalog["folders"])
        check("truncated false", catalog["truncated"] is False)
        quiet = find_book(books, "The Quiet & Meridian")
        check("EPUB metadata title/entities", quiet is not None)
        if quiet:
            check("EPUB authors", quiet["authors"] == ["Ada Examples", "Boris Example"], quiet["authors"])
            check("EPUB series/index", quiet["series"] == "Meridian" and quiet["seriesIndex"] == 2)
            check("EPUB language/description", quiet["language"] == "en" and quiet["description"] == "A <quiet> tale & more.")
            check("cover url present", quiet["hasCover"] and quiet["coverUrl"].endswith("/cover"))
            check("matching stem groups two formats", len(quiet["files"]) == 2, [f["format"] for f in quiet["files"]])
            epub_file = find_file(quiet, "epub")
            pdf_file = find_file(quiet, "pdf")
            check("file IDs/types/sizes", epub_file and pdf_file and epub_file["mediaType"] == "application/epub+zip" and pdf_file["mediaType"] == "application/pdf" and epub_file["size"] == os.path.getsize(os.path.join(share, "Books", "Quiet Meridian.epub")) and pdf_file["size"] == os.path.getsize(os.path.join(share, "Books", "Quiet Meridian.pdf")))
            check("IDs text-independent format", quiet["id"].startswith("bk-") and epub_file["id"].startswith("bf-"))
            check("download urls use IDs", epub_file["downloadUrl"] == "/api/books/files/%s/download" % epub_file["id"])
        edition = find_book(books, "Quiet Meridian (2nd ed)")
        check("different edition stays separate", edition is not None and len(edition["files"]) == 1)
        fb2 = find_book(books, "Тихий & берег <1>")
        check("FB2 Cyrillic + XML punctuation", fb2 is not None)
        if fb2:
            check("FB2 author/series/lang", fb2["authors"] == ["Иван Петров"] and fb2["series"] == "Берег" and fb2["seriesIndex"] == 3 and fb2["language"] == "ru")
            check("FB2 description", fb2["description"] == "Описание книги.", fb2["description"])
            check("FB2 cover advertised", fb2["hasCover"] is True)
        cp1251 = find_book(books, "Старая книга")
        check("windows-1251 FB2 parsed", cp1251 is not None and cp1251["authors"] == ["Анна Иванова"], cp1251)
        if cp1251:
            check("missing art is not advertised", cp1251["hasCover"] is False and "coverUrl" not in cp1251)
        no_art = find_book(books, "No Art Book")
        check("EPUB without art has no cover", no_art is not None and no_art["hasCover"] is False)
        broken = find_book(books, "Broken")
        check("malformed file falls back to stem", broken is not None and broken["authors"] == [] and broken["hasCover"] is False)
        plain = find_book(books, "Plain")
        check("PDF fallback title", plain is not None and plain["files"][0]["format"] == "pdf")
        check("file outside book folder omitted", find_book(books, "Outside Scope") is None)
        check("catalog has no secret path", all("/Other/" not in f["path"] for b in books for f in b["files"]))

        # Covers byte-for-byte
        if quiet:
            status, headers, body = request(port, quiet["coverUrl"])
            check("EPUB cover served", status == 200 and body == PNG and headers.get("Content-Type", "").startswith("image/png"), (status, headers.get("Content-Type"), len(body)))
        if fb2:
            status, headers, body = request(port, "/api/books/book/%s/cover" % fb2["id"])
            check("FB2 cover served", status == 200 and body == JPEG and headers.get("Content-Type", "").startswith("image/jpeg"), (status, len(body)))

        # Downloads byte-for-byte and HEAD / Range
        if quiet:
            for fmt, filename in (("epub", "Quiet Meridian.epub"), ("pdf", "Quiet Meridian.pdf")):
                file = find_file(quiet, fmt)
                status, headers, body = request(port, file["downloadUrl"])
                expected = open(os.path.join(share, "Books", filename), "rb").read()
                check("download %s byte-for-byte" % fmt, status == 200 and body == expected and "attachment" in headers.get("Content-Disposition", ""), (status, len(body)))
            status, headers, body = request(port, quiet["files"][0]["downloadUrl"], method="HEAD")
            check("download HEAD content-type/length", status == 200 and body == b"" and headers.get("Content-Type") == "application/epub+zip" and int(headers.get("Content-Length", "0")) == os.path.getsize(os.path.join(share, "Books", "Quiet Meridian.epub")))
            status, headers, body = request(port, quiet["files"][0]["downloadUrl"], headers={"Range": "bytes=0-8"})
            check("download Range 206", status == 206 and body == open(os.path.join(share, "Books", "Quiet Meridian.epub"), "rb").read(9), (status, len(body)))

        # ---- Stage 3: OPDS 1.2 ----
        print("== OPDS 1.2 ==")
        status, headers, body = request(port, "/opds/")
        root = parse_xml(body) if status == 200 else None
        check("OPDS root navigation XML", status == 200 and root is not None and "kind=navigation" in headers.get("Content-Type", ""), headers.get("Content-Type"))
        if root is not None:
            entries = {e.findtext(ATOM + "title"): e for e in root.findall(ATOM + "entry")}
            check("OPDS root links all/authors/series", {"All books", "Authors", "Series"} <= set(entries), list(entries))
            all_href = link_href(entries["All books"], "subsection")
            check("OPDS root link encoded/relative", all_href and all_href.startswith("/opds/all"))
            status, headers, body = request(port, all_href)
            feed = parse_xml(body) if status == 200 else None
            check("OPDS all acquisition feed", status == 200 and feed is not None and "kind=acquisition" in headers.get("Content-Type", ""))
            if feed is not None:
                opds_entries = feed.findall(ATOM + "entry")
                titles = {e.findtext(ATOM + "title"): e for e in opds_entries}
                check("OPDS one entry per book with stable IDs", "The Quiet & Meridian" in titles and "Тихий & берег <1>" in titles and all((e.findtext(ATOM + "id") or "").startswith("urn:fiio-disc-host:book:") for e in opds_entries))
                check("OPDS entries have updated timestamp", all((e.findtext(ATOM + "updated") or "").endswith("Z") for e in opds_entries))
                qentry = titles.get("The Quiet & Meridian")
                if quiet and qentry is not None:
                    acqs = [l for l in qentry.findall(ATOM + "link") if l.attrib.get("rel") == "http://opds-spec.org/acquisition"]
                    check("OPDS one acquisition per format", len(acqs) == 2, len(acqs))
                    check("OPDS acquisition type + length", {l.attrib.get("type") for l in acqs} == {"application/epub+zip", "application/pdf"} and all(int(l.attrib.get("length", "0")) > 0 for l in acqs))
                    check("OPDS available image links", link_href(qentry, "http://opds-spec.org/image") == "/opds/cover/%s" % quiet["id"] and link_href(qentry, "http://opds-spec.org/image/thumbnail") is not None)
                    for link in acqs:
                        href = link.attrib["href"]
                        s2, h2, b2 = request(port, href)
                        fmt = "epub" if link.attrib["type"] == "application/epub+zip" else "pdf"
                        filename = "Quiet Meridian.epub" if fmt == "epub" else "Quiet Meridian.pdf"
                        check("OPDS download %s byte-for-byte" % fmt, s2 == 200 and b2 == open(os.path.join(share, "Books", filename), "rb").read())
                fb2entry = titles.get("Тихий & берег <1>")
                if fb2 and fb2entry is not None:
                    check("OPDS FB2 entry slash type + cover", any(l.attrib.get("type") == "application/fb2+xml" for l in fb2entry.findall(ATOM + "link")) and link_href(fb2entry, "http://opds-spec.org/image") == "/opds/cover/%s" % fb2["id"])
                cpentry = titles.get("Старая книга")
                check("OPDS entry without art has no image link", cpentry is not None and link_href(cpentry, "http://opds-spec.org/image") is None)
                check("OPDS entry XML escaped text", "Тихий &amp; берег &lt;1&gt;" in body.decode("utf-8"))

            # Authors navigation + percent-encoded Cyrillic link
            authors_href = link_href(entries["Authors"], "subsection")
            status, headers, body = request(port, authors_href)
            authors_feed = parse_xml(body) if status == 200 else None
            check("OPDS authors navigation feed", status == 200 and authors_feed is not None)
            if authors_feed is not None:
                ae = {e.findtext(ATOM + "title"): e for e in authors_feed.findall(ATOM + "entry")}
                check("OPDS author listed", "Иван Петров" in ae and "Ada Examples" in ae, list(ae))
                href = link_href(ae.get("Иван Петров"), "subsection") if ae.get("Иван Петров") is not None else None
                check("OPDS author link percent-encoded", href and "%D0%98" in href and href.startswith("/opds/author?name="), href)
                if href:
                    s2, h2, b2 = request(port, href)
                    feed2 = parse_xml(b2) if s2 == 200 else None
                    check("OPDS author acquisition feed", s2 == 200 and feed2 is not None and any(e.findtext(ATOM + "title") == "Тихий & берег <1>" for e in feed2.findall(ATOM + "entry")))

            series_href = link_href(entries["Series"], "subsection")
            status, headers, body = request(port, series_href)
            series_feed = parse_xml(body) if status == 200 else None
            check("OPDS series navigation feed", status == 200 and series_feed is not None)
            if series_feed is not None:
                se = {e.findtext(ATOM + "title"): e for e in series_feed.findall(ATOM + "entry")}
                check("OPDS series listed", "Берег" in se and "Meridian" in se, list(se))
                href = link_href(se.get("Берег"), "subsection") if se.get("Берег") is not None else None
                check("OPDS series link percent-encoded", href and "%D0%91" in href and href.startswith("/opds/series-books?name="), href)
                if href:
                    s2, h2, b2 = request(port, href)
                    feed2 = parse_xml(b2) if s2 == 200 else None
                    check("OPDS series acquisition feed", s2 == 200 and feed2 is not None and any(e.findtext(ATOM + "title") == "Тихий & берег <1>" for e in feed2.findall(ATOM + "entry")))

            # Cover via OPDS and read-only enforcement
            if quiet:
                s2, h2, b2 = request(port, "/opds/cover/%s" % quiet["id"])
                check("OPDS cover bytes", s2 == 200 and b2 == PNG)
            s2, h2, b2 = request(port, "/opds/", method="POST", body="{}")
            check("OPDS routes read-only", s2 == 405, s2)
            s2, h2, b2 = request(port, "/opds/all?page=0")
            check("OPDS invalid page 400", s2 == 400, s2)
            s2, h2, b2 = request(port, "/opds/all?page=99")
            check("OPDS out-of-range page is empty valid feed", s2 == 200 and len(parse_xml(b2).findall(ATOM + "entry")) == 0)

        # ---- Stage 2/4: edits, persistence, grouping, rescans ----
        print("== edits and grouping ==")
        if quiet:
            edit = {
                "title": "Edited Quiet & Co",
                "authors": ["Ada Edited", "New Author"],
                "series": "Edited Series",
                "seriesIndex": 7.5,
                "language": "en",
                "description": "Updated <desc> & more",
            }
            status, headers, body = request(port, "/api/books/book/%s" % quiet["id"], method="PUT", body=json.dumps(edit), headers={"Content-Type": "application/json"})
            check("PUT edit 200", status == 200, status)
            updated = json.loads(body) if status == 200 else {}
            check("edit response updated", updated.get("title") == edit["title"] and updated.get("authors") == edit["authors"] and updated.get("series") == edit["series"] and updated.get("seriesIndex") == 7.5, updated)
            reread = json_get(port, "/api/books/book/%s" % quiet["id"])
            check("edit read back from Host API", reread["title"] == edit["title"] and reread["series"] == edit["series"] and reread["description"] == edit["description"])
            status, headers, body = request(port, "/api/books/book/%s" % quiet["id"], method="PUT", body="{bad json", headers={"Content-Type": "application/json"})
            check("invalid edit JSON 400", status == 400, status)
            status, headers, body = request(port, "/api/books/book/nope", method="PUT", body=json.dumps({"title": "x"}), headers={"Content-Type": "application/json"})
            check("unknown book edit 404", status == 404, status)
            status, headers, body = request(port, "/api/books/book/%s" % quiet["id"], method="PUT", body=json.dumps({"title": ""}), headers={"Content-Type": "application/json"})
            check("empty title rejected 400", status == 400, status)
            status, headers, body = request(port, "/api/books/book/%s" % quiet["id"], method="DELETE")
            check("DELETE book route not allowed", status in (404, 405), status)
            # OPDS reflects edit
            status, headers, body = request(port, "/opds/all")
            text = body.decode("utf-8")
            check("web edit reaches OPDS title/author", "Edited Quiet &amp; Co" in text and "<name>Ada Edited</name>" in text and "Edited Series" in text)
            # Detach and re-attach the PDF variant
            pdf_file = find_file(quiet, "pdf")
            epub_file = find_file(quiet, "epub")
            status, headers, body = request(port, "/api/books/book/%s/detach" % quiet["id"], method="POST", body=json.dumps({"fileId": pdf_file["id"]}), headers={"Content-Type": "application/json"})
            check("detach 200", status == 200, status)
            source = json.loads(body) if status == 200 else {}
            check("detach leaves source book with one file", len(source.get("files", [])) == 1 and source["files"][0]["id"] == epub_file["id"], source.get("files"))
            after_detach = json_get(port, "/api/books")
            detached = next((b for b in after_detach["books"] if any(f["id"] == pdf_file["id"] for f in b["files"])), None)
            check("detached file is its own book without deleting file", detached is not None and detached["id"] != quiet["id"] and os.path.exists(os.path.join(share, "Books", "Quiet Meridian.pdf")), detached)
            status, headers, body = request(port, "/api/books/book/%s/attach" % quiet["id"], method="POST", body=json.dumps({"fileId": pdf_file["id"]}), headers={"Content-Type": "application/json"})
            check("attach back 200", status == 200 and len(json.loads(body).get("files", [])) == 2 if status == 200 else False, status)
            attached_catalog = json_get(port, "/api/books")
            reattached = find_book(attached_catalog["books"], "Edited Quiet & Co")
            check("attach restores two formats and edited metadata", reattached is not None and len(reattached["files"]) == 2 and reattached["id"] == quiet["id"] and find_book(attached_catalog["books"], "Quiet Meridian") is None)
            status, headers, body = request(port, "/api/books/book/%s/detach" % quiet["id"], method="POST", body=json.dumps({"fileId": "bf-nope"}), headers={"Content-Type": "application/json"})
            check("detach unknown file 404", status == 404, status)

            # Restart persistence
            server.stop()
            server.start()
            after_restart = json_get(port, "/api/books")
            persisted = find_book(after_restart["books"], "Edited Quiet & Co")
            check("edit + IDs persist across restart", persisted is not None and persisted["id"] == quiet["id"] and persisted["series"] == "Edited Series" and len(persisted["files"]) == 2)
            check("files IDs stable across restart", persisted is not None and {f["id"] for f in persisted["files"]} == {epub_file["id"], pdf_file["id"]})
            status, headers, body = request(port, "/opds/all")
            check("edited title still in OPDS after restart", "Edited Quiet &amp; Co" in body.decode("utf-8"))

            # Rescan: new file appears, missing download omitted and 404
            write_epub(os.path.join(share, "Books", "New Arrival.epub"), "New Arrival", ["Fresh Author"], language="en")
            refreshed = json_get(port, "/api/books?refresh=1")
            check("refresh discovers new book", find_book(refreshed["books"], "New Arrival") is not None)
            status, headers, body = request(port, "/files/Books/Plain.pdf", method="DELETE")
            check("delete source file through Host", status in (200, 204), status)
            rescanned = json_get(port, "/api/books")
            check("rescan omits missing file/book", find_book(rescanned["books"], "Plain") is None)
            plain_href = None
            # dangling old id from earlier catalog
            old_plain = find_book(books, "Plain")
            if old_plain:
                s2, h2, b2 = request(port, "/api/books/files/%s/download" % old_plain["files"][0]["id"])
                check("missing download ID 404", s2 == 404, s2)
                s2, h2, b2 = request(port, "/opds/download/%s" % old_plain["files"][0]["id"])
                check("missing OPDS download 404", s2 == 404, s2)

        # Access-control and traversal-style requests
        print("== access checks ==")
        status, headers, body = request(port, "/api/books/files/bf-0000000000000000/download")
        check("unknown file ID 404", status == 404, status)
        status, headers, body = request(port, "/opds/download/bf-0000000000000000")
        check("unknown OPDS download ID 404", status == 404, status)
        status, headers, body = request(port, "/opds/cover/bk-0000000000000000")
        check("unknown OPDS cover ID 404", status == 404, status)
        status, headers, body = request(port, "/api/books/files/../Other/Secret.epub/download")
        check("path traversal in file ID rejected", status in (400, 403, 404), status)
        status, headers, body = request(port, "/opds/../../etc/passwd")
        check("path traversal under /opds rejected", status in (400, 403, 404), status)
        status, headers, body = request(port, "/files/../../etc/passwd")
        check("path traversal under /files rejected", status in (400, 403, 404), status)

        # ---- Auth phase (PIN on) ----
        print("== password and custom port ==")
        server.stop()
        with open(LINK_SETTINGS, "w") as f:
            f.write("http=1\nmdns=0\npin_on=1\npin=4321\n")
        server.start()
        for path in ("/api/books", "/opds/", "/api/books/book/%s/cover" % quiet["id"] if quiet else "/opds/all", "/api/books/files/%s/download" % quiet["files"][0]["id"] if quiet else "/opds/all"):
            status, headers, body = request(port, path)
            check("401 without credentials: " + path.split("/")[1], status == 401 and "Basic" in headers.get("WWW-Authenticate", ""), status)
            status, headers, body = request(port, path, auth="pin:wrong")
            check("401 wrong password: " + path.split("/")[1], status == 401, status)
            status, headers, body = request(port, path, auth="pin:4321")
            check("200 with password: " + path.split("/")[1], status == 200, status)
        status, headers, body = request(port, "/opds/", method="PUT", body="{}", auth="pin:4321")
        check("OPDS remains read-only with auth", status == 405, status)
        if quiet:
            status, headers, body = request(port, "/opds/cover/%s" % quiet["id"], auth="pin:4321")
            check("cover bytes with password", status == 200 and body == PNG)
            status, headers, body = request(port, "/api/books/files/%s/download" % quiet["files"][0]["id"], auth="pin:4321")
            check("download bytes with password", status == 200 and body == open(os.path.join(share, "Books", "Quiet Meridian.epub"), "rb").read())

        # ---- Empty collection and pagination on a second port ----
        print("== empty collection and pagination ==")
        server.stop()
        with open(LINK_SETTINGS, "w") as f:
            f.write("http=1\nmdns=0\npin_on=0\n")
        empty_share = tempfile.mkdtemp(prefix="fiio-books-empty-")
        os.makedirs(os.path.join(empty_share, "Books"))
        os.makedirs(os.path.join(empty_share, ".fiio-disc-host"))
        with open(os.path.join(empty_share, ".fiio-disc-host", "state.json"), "w") as f:
            json.dump({"version": 1, "settings": {"bookFolders": ["/Books"]}}, f)
        empty_port = port + 1
        empty_server = Server(empty_share, empty_port, logpath + ".empty")
        empty_server.start()
        servers.append(empty_server)
        empty_catalog = json_get(empty_port, "/api/books")
        check("empty collection catalog", empty_catalog["books"] == [] and empty_catalog["truncated"] is False)
        status, headers, body = request(empty_port, "/opds/")
        check("empty collection OPDS root valid", status == 200 and len(parse_xml(body).findall(ATOM + "entry")) == 3)
        status, headers, body = request(empty_port, "/opds/all")
        empty_feed = parse_xml(body) if status == 200 else None
        check("empty collection OPDS acquisition feed", status == 200 and empty_feed is not None and len(empty_feed.findall(ATOM + "entry")) == 0)
        status, headers, body = request(empty_port, "/opds/authors")
        check("empty authors nav feed valid", status == 200 and len(parse_xml(body).findall(ATOM + "entry")) == 0)

        paged_share = tempfile.mkdtemp(prefix="fiio-books-paged-")
        os.makedirs(os.path.join(paged_share, "Books"))
        os.makedirs(os.path.join(paged_share, ".fiio-disc-host"))
        with open(os.path.join(paged_share, ".fiio-disc-host", "state.json"), "w") as f:
            json.dump({"version": 1, "settings": {"bookFolders": ["/Books"]}}, f)
        for i in range(55):
            with open(os.path.join(paged_share, "Books", "Book %02d.pdf" % i), "wb") as f:
                f.write(b"%PDF-1.4\n% page test\n")
        paged_port = port + 2
        paged_server = Server(paged_share, paged_port, logpath + ".paged")
        paged_server.start()
        servers.append(paged_server)
        s2, h2, b2 = request(paged_port, "/opds/all")
        page1 = parse_xml(b2)
        check("pagination first page holds 50 entries", len(page1.findall(ATOM + "entry")) == 50, len(page1.findall(ATOM + "entry")))
        next_href = link_href(page1, "next")
        check("pagination next link present", next_href is not None)
        if next_href:
            s3, h3, b3 = request(paged_port, next_href.replace("&amp;", "&"))
            page2 = parse_xml(b3) if s3 == 200 else None
            check("pagination second page holds 5 entries", s3 == 200 and page2 is not None and len(page2.findall(ATOM + "entry")) == 5, s3)
            check("pagination last/previous links", page2 is not None and link_href(page2, "previous") is not None and link_href(page2, "last") is not None)
        status, headers, body = request(paged_port, "/opds/authors")
        check("empty authors on unnamed books feed valid", status == 200 and len(parse_xml(body).findall(ATOM + "entry")) == 0)

        trunc_share = tempfile.mkdtemp(prefix="fiio-books-truncated-")
        os.makedirs(os.path.join(trunc_share, "Books"))
        os.makedirs(os.path.join(trunc_share, ".fiio-disc-host"))
        with open(os.path.join(trunc_share, ".fiio-disc-host", "state.json"), "w") as f:
            json.dump({"version": 1, "settings": {"bookFolders": ["/Books"]}}, f)
        for i in range(1001):
            with open(os.path.join(trunc_share, "Books", "Limit %04d.pdf" % i), "wb") as f:
                f.write(b"%PDF-1.4\n")
        trunc_port = port + 3
        trunc_server = Server(trunc_share, trunc_port, logpath + ".truncated")
        trunc_server.start()
        servers.append(trunc_server)
        truncated_catalog = json_get(trunc_port, "/api/books")
        check("scan caps at 1000 book files and reports truncation", len(truncated_catalog["books"]) == 1000 and truncated_catalog["truncated"] is True, (len(truncated_catalog["books"]), truncated_catalog["truncated"]))

    finally:
        for srv in servers:
            srv.stop()
        for path in (share, empty_share, paged_share, trunc_share):
            if path and os.path.exists(path):
                shutil.rmtree(path, ignore_errors=True)
        if original_settings is not None:
            with open(LINK_SETTINGS, "w") as f:
                f.write(original_settings)
        else:
            try:
                os.remove(LINK_SETTINGS)
            except OSError:
                pass
        shutil.rmtree(os.path.dirname(logpath), ignore_errors=True)
    print("\nPASS=%d FAIL=%d" % (passed, failed))
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
