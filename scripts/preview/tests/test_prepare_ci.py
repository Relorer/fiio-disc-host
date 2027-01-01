"""Tests for safe CI preview environment preparation and font coverage."""

from __future__ import annotations

import hashlib
import io
import os
import shutil
import struct
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
PREVIEW_SCRIPTS = HERE.parent
sys.path.insert(0, str(PREVIEW_SCRIPTS))

import prepare_ci as ci  # noqa: E402


def make_ttf_format12(codepoints) -> bytes:
    """Build a minimal single-face TrueType file with a format 12 cmap."""
    points = sorted(codepoints)
    groups = b"".join(struct.pack(">III", cp, cp, index + 1)
                      for index, cp in enumerate(points))
    subtable = struct.pack(">HHIII", 12, 0, 16 + len(groups), 0, len(points)) + groups
    cmap = struct.pack(">HHHHI", 0, 1, 3, 10, 12) + subtable
    offset = 12 + 16
    header = struct.pack(">IHHHH", 0x00010000, 1, 16, 0, 0)
    record = struct.pack(">4sIII", b"cmap", 0, offset, len(cmap))
    return header + record + cmap


def make_ttf_format4(mapping) -> bytes:
    """Build a minimal font with one format 4 segment per mapping item."""
    # Each segment maps one codepoint to glyph (index + 1) with idDelta.
    items = sorted(mapping.items())
    if not items:
        items = [(0xFFFF, 0)]
    segments = []
    for code, glyph in items:
        delta = (glyph - code) & 0xFFFF
        if delta >= 0x8000:
            delta -= 0x10000
        segments.append((code, code, delta))
    segments.append((0xFFFF, 0xFFFF, 1))
    seg_count = len(segments)
    seg_x2 = seg_count * 2
    ends = b"".join(struct.pack(">H", end) for _, end, _ in segments)
    starts = b"".join(struct.pack(">H", start) for start, _, _ in segments)
    deltas = b"".join(struct.pack(">h", delta) for _, _, delta in segments)
    ranges = b"\x00\x00" * seg_count
    length = 14 + seg_x2 + 2 + seg_x2 + seg_x2 + seg_x2
    search_range = 2 * (1 << (seg_count.bit_length() - 1))
    entry_selector = seg_count.bit_length() - 1
    range_shift = seg_x2 - search_range
    subtable = (struct.pack(">HHHHHHH", 4, length, 0, seg_x2,
                            search_range, entry_selector, range_shift)
                + ends + b"\x00\x00" + starts + deltas + ranges)
    cmap = struct.pack(">HHHHI", 0, 1, 3, 1, 12) + subtable
    header = struct.pack(">IHHHH", 0x00010000, 1, 16, 0, 0)
    record = struct.pack(">4sIII", b"cmap", 0, 28, len(cmap))
    return header + record + cmap


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def make_tar(path: Path, entries) -> None:
    with tarfile.open(str(path), "w:gz") as archive:
        for entry in entries:
            if entry[0] == "dir":
                info = tarfile.TarInfo(entry[1])
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                archive.addfile(info)
            elif entry[0] == "file":
                data = entry[2]
                info = tarfile.TarInfo(entry[1])
                info.type = tarfile.REGTYPE
                info.mode = 0o644
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
            elif entry[0] == "symlink":
                info = tarfile.TarInfo(entry[1])
                info.type = tarfile.SYMTYPE
                info.linkname = entry[2]
                archive.addfile(info)
            elif entry[0] == "fifo":
                info = tarfile.TarInfo(entry[1])
                info.type = tarfile.FIFOTYPE
                archive.addfile(info)
            else:
                raise AssertionError(entry)


class Sha256SumsTests(unittest.TestCase):
    def test_parses_comments_and_binary_markers(self):
        text = (
            "# comment\n"
            + "a" * 64 + "  deps.tar.gz\n"
            + "\n"
            + "B" * 64 + " *sdk.tar.gz\n"
        )
        self.assertEqual(ci.parse_sha256sums(text), {
            "deps.tar.gz": "a" * 64,
            "sdk.tar.gz": "b" * 64,
        })

    def test_rejects_malformed_and_unsafe_names(self):
        for text in ("not a line\n", "a" * 63 + "  deps.tar.gz\n"):
            with self.assertRaises(ci.PrepareError):
                ci.parse_sha256sums(text)
        for name in ("../deps.tar.gz", "dir/deps.tar.gz", "C:\\deps.tar.gz"):
            with self.assertRaises(ci.PrepareError):
                ci.parse_sha256sums("a" * 64 + "  " + name + "\n")

    def test_rejects_conflicting_duplicates(self):
        text = ("a" * 64 + "  deps.tar.gz\n" + "b" * 64 + "  deps.tar.gz\n")
        with self.assertRaises(ci.PrepareError):
            ci.parse_sha256sums(text)

    def test_verify_file(self):
        temp = Path(tempfile.mkdtemp())
        try:
            target = temp / "archive"
            target.write_bytes(b"payload")
            ci.verify_file(target, sha256(b"payload"))
            with self.assertRaises(ci.PrepareError):
                ci.verify_file(target, sha256(b"other"))
            with self.assertRaises(ci.PrepareError):
                ci.verify_file(temp / "missing", sha256(b"payload"))
        finally:
            shutil.rmtree(temp)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.temp)

    def archive(self, entries, name="test.tar.gz"):
        path = self.temp / name
        make_tar(path, entries)
        return path

    def test_rejects_unsafe_member_names_everywhere(self):
        for bad in ("../evil", "/tmp/evil", "C:/evil", "a\\b", "a/../b"):
            with self.subTest(bad=bad):
                path = self.archive([("file", bad, b"x")], f"bad-{abs(hash(bad))}.tar.gz")
                with self.assertRaises(ci.PrepareError):
                    ci.inspect_archive(path, prefixes=("include",))

    def test_rejects_escaping_symlinks_and_special_files(self):
        for entry in (
            ("symlink", "include/link", "../../outside"),
            ("symlink", "include/link", "/etc/passwd"),
            ("fifo", "include/fifo"),
        ):
            with self.subTest(entry=entry):
                path = self.archive([entry], f"bad-{len(list(self.temp.iterdir()))}.tar.gz")
                with self.assertRaises(ci.PrepareError):
                    ci.inspect_archive(path, prefixes=("include",))

    def test_inspect_records_safe_selected_links_and_required_members(self):
        path = self.archive([
            ("dir", "include/"),
            ("file", "include/a.h", b"a"),
            ("file", "toolchain/tool", b"t"),
            ("symlink", "include/link.h", "a.h"),
            ("symlink", "toolchain/other", "tool"),
        ])
        manifest = ci.inspect_archive(path, prefixes=("include",),
                                      required=("include/a.h",))
        self.assertEqual(manifest.skipped_links, ("include/link.h",))
        self.assertIn("include/a.h", manifest.regular_files)
        with self.assertRaises(ci.PrepareError):
            ci.inspect_archive(path, prefixes=("include",),
                               required=("include/missing.h",))
        with self.assertRaises(ci.PrepareError):
            ci.inspect_archive(path, prefixes=("nothing",))

    def test_extract_selected_skips_links_and_unselected_entries(self):
        path = self.archive([
            ("dir", "include/"),
            ("file", "include/a.h", b"a"),
            ("file", "include/sub/b.c", b"b"),
            ("symlink", "include/link.h", "a.h"),
            ("file", "toolchain/secret", b"s"),
        ])
        dest = self.temp / "out"
        result = ci.extract_selected(path, dest, ("include",))
        self.assertEqual(result.extracted_files, 2)
        self.assertEqual(result.skipped_links, ("include/link.h",))
        self.assertEqual((dest / "include/a.h").read_bytes(), b"a")
        self.assertEqual((dest / "include/sub/b.c").read_bytes(), b"b")
        self.assertFalse(os.path.lexists(dest / "include/link.h"))
        self.assertFalse((dest / "toolchain").exists())

    def test_extract_refuses_symlinked_parent_inside_destination(self):
        path = self.archive([
            ("file", "include/a.h", b"a"),
            ("file", "third_party/x.h", b"x"),
        ])
        dest = self.temp / "out"
        outside = self.temp / "outside"
        outside.mkdir()
        dest.mkdir()
        os.symlink(str(outside), str(dest / "include"))
        with self.assertRaises(ci.PrepareError):
            ci.extract_selected(path, dest, ("include",))
        self.assertEqual(list(outside.iterdir()), [])


class FontTests(unittest.TestCase):
    def test_format12_font_covers_required_glyphs(self):
        temp = Path(tempfile.mkdtemp())
        try:
            font = temp / "full.ttf"
            font.write_bytes(make_ttf_format12([ord(ch) for ch in ci.REQUIRED_GLYPHS]))
            self.assertEqual(ci.check_font_coverage(font), [])
        finally:
            shutil.rmtree(temp)

    def test_format4_font_reports_missing_cjk(self):
        temp = Path(tempfile.mkdtemp())
        try:
            font = temp / "cyrillic.ttf"
            font.write_bytes(make_ttf_format4({ord(ch): i + 1
                                               for i, ch in enumerate(ci.CYRILLIC)}))
            points = ci.font_codepoints(font)
            self.assertTrue(all(ord(ch) in points for ch in ci.CYRILLIC))
            missing = ci.missing_glyphs(points)
            self.assertEqual(missing["cyrillic"], "")
            self.assertTrue(missing["cjk"])
            errors = ci.check_font_coverage(font)
            self.assertEqual(len(errors), 1)
            self.assertIn("CJK", errors[0])
        finally:
            shutil.rmtree(temp)

    def test_not_a_font_is_reported_not_raised(self):
        temp = Path(tempfile.mkdtemp())
        try:
            bogus = temp / "font.ttc"
            bogus.write_bytes(b"not a font at all")
            self.assertEqual(len(ci.check_font_coverage(bogus)), 1)
        finally:
            shutil.rmtree(temp)


class PrepareEnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())
        self.workspace = self.temp / "workspace"
        (self.workspace / "ci").mkdir(parents=True)
        self.env_root = self.temp / "env"
        self.full_font = make_ttf_format12([ord(ch) for ch in ci.REQUIRED_GLYPHS])
        self.stub_font = make_ttf_format4({ord(ch): i + 1
                                           for i, ch in enumerate(ci.CYRILLIC)})

    def tearDown(self):
        shutil.rmtree(self.temp)

    def build_archives(self, font_bytes):
        sdk_entries = [
            ("dir", "include/"),
            ("file", "include/disc_hw.h", b"hw"),
            ("file", "toolchain/bin/gcc", b"tool"),
            ("symlink", "third_party/tinyalsa/lib/libtinyalsa.so", "libtinyalsa.so.1"),
        ]
        for name, payload in (
            ("third_party/lvgl/source/lvgl.h", b"lvgl"),
            ("third_party/lvgl/source/src/lv_conf.h", b"conf"),
            ("third_party/lvgl/include/lvgl/lvgl.h", b"lvgl2"),
            ("third_party/freetype/source/CMakeLists.txt", b"cmake"),
            ("third_party/freetype/source/src/base/ftsystem.c", b"ft"),
            ("third_party/freetype/include/freetype2/freetype/freetype.h", b"fth"),
        ):
            sdk_entries.append(("file", name, payload))
        sdk = self.temp / "sdk.tar.gz"
        make_tar(sdk, sdk_entries)
        deps_entries = []
        if font_bytes is not None:
            deps_entries.append(("file", ci.DEPS_FONT_MEMBER, font_bytes))
        deps_entries.append(("file", "v273/lib/libc.so.6", b"lib"))
        deps = self.temp / "deps.tar.gz"
        make_tar(deps, deps_entries)
        return deps, sdk

    def write_sums(self, deps, sdk):
        (self.workspace / "ci" / "SHA256SUMS").write_text(
            f"{sha256(deps.read_bytes())}  deps.tar.gz\n"
            f"{sha256(sdk.read_bytes())}  sdk.tar.gz\n",
            encoding="utf-8")

    def test_extracts_selected_paths_and_uses_covering_deps_font(self):
        deps, sdk = self.build_archives(self.full_font)
        self.write_sums(deps, sdk)
        env_file = self.temp / "github_env"
        environment = ci.prepare_environment(
            self.workspace, self.env_root,
            deps_archive=deps, sdk_archive=sdk,
            env_file=env_file, log=lambda *_: None)
        sdk_root = self.env_root / "sdk"
        self.assertTrue((sdk_root / "include/disc_hw.h").is_file())
        self.assertTrue((sdk_root / "third_party/lvgl/source/lvgl.h").is_file())
        self.assertFalse((self.env_root / "toolchain").exists())
        self.assertFalse(os.path.lexists(
            sdk_root / "third_party/tinyalsa/lib/libtinyalsa.so"))
        font = Path(environment["HOST_PREVIEW_FONT"])
        self.assertEqual(font, self.env_root / "deps" / ci.DEPS_FONT_MEMBER)
        self.assertEqual(environment["FIO_DISC_HOST_SDK"], sdk_root.as_posix())
        # Only the selected font file is extracted from deps.tar.gz.
        self.assertFalse((self.env_root / "deps/v273/lib/libc.so.6").exists())
        lines = env_file.read_text(encoding="utf-8").splitlines()
        self.assertIn(f"HOST_PREVIEW_FONT={font.as_posix()}", lines)
        self.assertIn(f"FIO_DISC_HOST_SDK={sdk_root.as_posix()}", lines)
        self.assertFalse((self.env_root / "fonts").exists())

    def test_stub_font_falls_back_to_pinned_open_font(self):
        deps, sdk = self.build_archives(self.stub_font)
        self.write_sums(deps, sdk)
        open_font = self.temp / "pinned.ttc"
        open_font.write_bytes(self.full_font)
        environment = ci.prepare_environment(
            self.workspace, self.env_root,
            deps_archive=deps, sdk_archive=sdk,
            font_file=open_font, open_font_sha256=sha256(self.full_font),
            log=lambda *_: None)
        font = Path(environment["HOST_PREVIEW_FONT"])
        self.assertEqual(font, self.env_root / "fonts" / ci.OPEN_FONT_FILENAME)
        self.assertEqual(font.read_bytes(), self.full_font)

    def test_missing_deps_font_also_falls_back(self):
        deps, sdk = self.build_archives(None)
        self.write_sums(deps, sdk)
        open_font = self.temp / "pinned.ttc"
        open_font.write_bytes(self.full_font)
        environment = ci.prepare_environment(
            self.workspace, self.env_root,
            deps_archive=deps, sdk_archive=sdk,
            font_file=open_font, open_font_sha256=sha256(self.full_font),
            log=lambda *_: None)
        self.assertEqual(Path(environment["HOST_PREVIEW_FONT"]).name,
                         ci.OPEN_FONT_FILENAME)

    def test_pinned_font_hash_mismatch_fails(self):
        deps, sdk = self.build_archives(self.stub_font)
        self.write_sums(deps, sdk)
        open_font = self.temp / "pinned.ttc"
        open_font.write_bytes(self.full_font)
        with self.assertRaises(ci.PrepareError):
            ci.prepare_environment(
                self.workspace, self.env_root,
                deps_archive=deps, sdk_archive=sdk,
                font_file=open_font, open_font_sha256="0" * 64,
                log=lambda *_: None)

    def test_archive_hash_mismatch_fails_before_extraction(self):
        deps, sdk = self.build_archives(self.full_font)
        (self.workspace / "ci" / "SHA256SUMS").write_text(
            f"{'0' * 64}  deps.tar.gz\n{sha256(sdk.read_bytes())}  sdk.tar.gz\n",
            encoding="utf-8")
        with self.assertRaises(ci.PrepareError):
            ci.prepare_environment(
                self.workspace, self.env_root,
                deps_archive=deps, sdk_archive=sdk,
                log=lambda *_: None)
        self.assertFalse((self.env_root / "sdk/include").exists())

    def test_limit_rejects_pinned_font_without_cjk(self):
        deps, sdk = self.build_archives(self.stub_font)
        self.write_sums(deps, sdk)
        open_font = self.temp / "pinned.ttc"
        open_font.write_bytes(self.stub_font)
        with self.assertRaisesRegex(ci.PrepareError, "coverage"):
            ci.prepare_environment(
                self.workspace, self.env_root,
                deps_archive=deps, sdk_archive=sdk,
                font_file=open_font, open_font_sha256=sha256(self.stub_font),
                log=lambda *_: None)

    def test_cli_logs_rejected_font_under_cp1252_stdout(self):
        deps, sdk = self.build_archives(self.stub_font)
        self.write_sums(deps, sdk)
        open_font = self.temp / ci.OPEN_FONT_FILENAME
        open_font.write_bytes(self.full_font)
        original_sha256_file = ci.sha256_file

        def fake_sha256_file(path):
            if Path(path).name == ci.OPEN_FONT_FILENAME:
                return ci.OPEN_FONT_SHA256
            return original_sha256_file(path)

        raw_out, raw_err = io.BytesIO(), io.BytesIO()
        out = io.TextIOWrapper(raw_out, encoding="cp1252", errors="strict")
        err = io.TextIOWrapper(raw_err, encoding="cp1252", errors="strict")
        with mock.patch.object(ci, "sha256_file", side_effect=fake_sha256_file), \
                mock.patch.object(sys, "stdout", out), \
                mock.patch.object(sys, "stderr", err):
            code = ci.main([
                "--workspace", str(self.workspace),
                "--env-root", str(self.env_root),
                "--deps-archive", str(deps),
                "--sdk-archive", str(sdk),
                "--font-file", str(open_font),
            ])
            out.flush()
            err.flush()
        self.assertEqual(code, 0, raw_err.getvalue().decode("ascii"))
        stdout = raw_out.getvalue().decode("ascii")
        self.assertIn("firmware font from deps.tar.gz rejected: missing CJK glyphs:", stdout)
        self.assertIn("\\u7b80", stdout)
        self.assertIn("using pinned open font:", stdout)


if __name__ == "__main__":
    unittest.main()
