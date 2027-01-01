"""Tests for cp1252-safe stdout/stderr in the preview CLI entry points."""

from __future__ import annotations

import io
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
PREVIEW_SCRIPTS = HERE.parent
sys.path.insert(0, str(PREVIEW_SCRIPTS))

import cli_io  # noqa: E402
import publish  # noqa: E402
import readme_assets as assets  # noqa: E402
import stage_ci  # noqa: E402


class Cp1252Streams:
    """Strict cp1252 stdout/stderr like a redirected Windows runner."""

    def __enter__(self):
        self.raw_out = io.BytesIO()
        self.raw_err = io.BytesIO()
        self.out = io.TextIOWrapper(self.raw_out, encoding="cp1252", errors="strict")
        self.err = io.TextIOWrapper(self.raw_err, encoding="cp1252", errors="strict")
        self._stdout = mock.patch.object(sys, "stdout", self.out)
        self._stderr = mock.patch.object(sys, "stderr", self.err)
        self._stdout.start()
        self._stderr.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            self.out.flush()
            self.err.flush()
        finally:
            self._stderr.stop()
            self._stdout.stop()
            self.out.detach()
            self.err.detach()
        return False

    def stdout_text(self) -> str:
        self.out.flush()
        return self.raw_out.getvalue().decode("ascii")

    def stderr_text(self) -> str:
        self.err.flush()
        return self.raw_err.getvalue().decode("ascii")


class ConfigureStdioTests(unittest.TestCase):
    def test_escapes_unencodable_characters_without_raising(self):
        with Cp1252Streams() as streams:
            cli_io.configure_stdio()
            self.assertEqual(sys.stdout.encoding, "cp1252")
            self.assertEqual(sys.stderr.errors, "backslashreplace")
            print("firmware font rejected: missing CJK glyphs: 简体中文")
            print("pinned open font failed: Ошибка", file=sys.stderr)
            stdout = streams.stdout_text()
            stderr = streams.stderr_text()
        self.assertIn("missing CJK glyphs:", stdout)
        self.assertIn("\\u7b80", stdout)
        self.assertIn("pinned open font failed:", stderr)
        self.assertIn("\\u041e", stderr)

    def test_tolerates_streams_without_reconfigure(self):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", err):
            cli_io.configure_stdio()
            print("missing CJK glyphs: 简体中文")
        self.assertIn("简体中文", out.getvalue())


class CliCp1252Tests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.temp, True)

    def test_readme_assets_reports_non_ascii_path_on_cp1252_stderr(self):
        missing = self.temp / "預覽-превью"
        with Cp1252Streams() as streams:
            code = assets.main(["verify", "--dir", str(missing)])
            stderr = streams.stderr_text()
        self.assertEqual(code, 1)
        self.assertIn("preview directory does not exist", stderr)
        self.assertIn("\\u9810", stderr)

    def test_stage_ci_reports_non_ascii_path_on_cp1252_stderr(self):
        source = self.temp / "исходник-预览"
        out = self.temp / "out"
        with Cp1252Streams() as streams:
            code = stage_ci.main(["en", "--source", str(source), "--out", str(out)])
            stderr = streams.stderr_text()
        self.assertEqual(code, 1)
        self.assertIn("source directory does not exist", stderr)
        self.assertIn("\\u0438", stderr)

    def test_publish_reports_non_ascii_path_on_cp1252_stderr(self):
        missing = self.temp / "预览-preview"
        with Cp1252Streams() as streams:
            code = publish.main([
                "--preview-dir", str(missing),
                "--remote", str(self.temp / "remote.git"),
                "--source-sha", "a" * 40,
                "--main-sha", "b" * 40,
            ])
            stderr = streams.stderr_text()
        self.assertEqual(code, 1)
        self.assertIn("publish:", stderr)
        self.assertIn("preview directory does not exist", stderr)
        self.assertIn("\\u9884", stderr)


if __name__ == "__main__":
    unittest.main()
