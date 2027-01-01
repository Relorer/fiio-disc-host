"""Tests for selecting the managed preview files into CI artifacts."""

from __future__ import annotations

import io
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
PREVIEW_SCRIPTS = HERE.parent
sys.path.insert(0, str(PREVIEW_SCRIPTS))

import readme_assets as assets  # noqa: E402
import stage_ci  # noqa: E402


def make_png(size=None, color=(24, 64, 96, 255)):
    size = size or assets.PNG_SIZE
    image = Image.new("RGBA", size, color)
    alpha = Image.new("L", size, 0)
    ImageDraw.Draw(alpha).ellipse((0, 0, size[0] - 1, size[1] - 1), fill=255)
    image.putalpha(alpha)
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()


def make_jpeg(color=(90, 40, 20)):
    image = Image.new("RGB", (64, 48), color)
    buffer = io.BytesIO()
    image.save(buffer, "JPEG")
    return buffer.getvalue()


def write_group(source: Path, group: str, extra: bool = True) -> list:
    names = []
    for manifest_path in stage_ci.GROUPS[group]:
        name = stage_ci._relative_name(manifest_path, group)
        target = source / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(make_png() if name.endswith(".png") else make_jpeg())
        names.append(name)
    if extra:
        (source / "99-extra-frame.png").write_bytes(make_png())
    return names


class StageTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.temp)

    def test_groups_have_expected_counts(self):
        self.assertEqual(len(stage_ci.GROUPS["en"]), 21)
        self.assertEqual(len(stage_ci.GROUPS["ru"]), 17)
        self.assertEqual(len(stage_ci.GROUPS["web"]), 7)

    def test_stage_en_ru_web_copy_only_manifest_files(self):
        for group, count in (("en", 21), ("ru", 17), ("web", 7)):
            with self.subTest(group=group):
                source = self.temp / group / "frames"
                out = self.temp / group / "out"
                names = write_group(source, group)
                staged = stage_ci.stage(group, source, out)
                self.assertEqual(len(staged), count)
                self.assertEqual(sorted(os.listdir(out)), sorted(names))
                self.assertNotIn("99-extra-frame.png", os.listdir(out))

    def test_staged_groups_assemble_into_verified_set(self):
        en_source = self.temp / "frames-en"
        ru_source = self.temp / "frames-ru" / "ru"
        web_source = self.temp / "web"
        en_out = self.temp / "stage-en"
        ru_out = self.temp / "stage-ru"
        web_out = self.temp / "stage-web"
        write_group(en_source, "en")
        write_group(ru_source, "ru")
        write_group(web_source, "web")
        stage_ci.stage("en", en_source, en_out)
        stage_ci.stage("ru", ru_source, ru_out)
        stage_ci.stage("web", web_source, web_out)
        # The verifying job combines the EN PNGs and web JPEGs in one dir.
        combined = self.temp / "render-en"
        combined.mkdir()
        for item in list(en_out.iterdir()) + list(web_out.iterdir()):
            shutil.copyfile(str(item), str(combined / item.name))
        preview = self.temp / "preview"
        assets.assemble_preview(combined, ru_out, preview)
        assets.verify_preview_dir(preview)
        self.assertEqual(len([p for p in preview.rglob("*") if p.is_file()]), 45)

    def test_missing_or_invalid_file_fails_without_partial_output(self):
        source = self.temp / "frames"
        out = self.temp / "out"
        write_group(source, "en")
        (source / "01-main-idle.png").unlink()
        with self.assertRaises(assets.PreviewError):
            stage_ci.stage("en", source, out)
        self.assertFalse(out.exists())

        write_group(source, "en", extra=False)
        (source / "01-main-idle.png").write_bytes(b"not a png")
        with self.assertRaises(assets.PreviewError):
            stage_ci.stage("en", source, out)
        self.assertFalse(out.exists())

    def test_symlink_source_is_rejected(self):
        source = self.temp / "frames"
        out = self.temp / "out"
        write_group(source, "en")
        real = self.temp / "real.png"
        real.write_bytes(make_png())
        (source / "01-main-idle.png").unlink()
        os.symlink(str(real), str(source / "01-main-idle.png"))
        with self.assertRaises(assets.PreviewError):
            stage_ci.stage("en", source, out)

    def test_non_empty_output_is_rejected(self):
        source = self.temp / "frames"
        out = self.temp / "out"
        write_group(source, "en")
        out.mkdir()
        (out / "stale.txt").write_text("x", encoding="utf-8")
        with self.assertRaises(assets.PreviewError):
            stage_ci.stage("en", source, out)


if __name__ == "__main__":
    unittest.main()
