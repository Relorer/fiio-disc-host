"""Tests for the README preview manifest, selector and strict verifier."""

from __future__ import annotations

import contextlib
import io
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
PREVIEW_SCRIPTS = HERE.parent
REPO_ROOT = PREVIEW_SCRIPTS.parents[1]
sys.path.insert(0, str(PREVIEW_SCRIPTS))

import readme_assets as assets  # noqa: E402


def make_png_bytes(size=None, mode="RGBA", mask=True, color=(24, 64, 96, 255)):
    size = size or assets.PNG_SIZE
    image = Image.new(mode, size, color if mode == "RGBA" else color[:3])
    if mode == "RGBA" and mask:
        alpha = Image.new("L", size, 0)
        ImageDraw.Draw(alpha).ellipse((0, 0, size[0] - 1, size[1] - 1), fill=255)
        image.putalpha(alpha)
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()


def make_jpeg_bytes(size=(64, 48), orientation=None, color=(90, 40, 20)):
    image = Image.new("RGB", size, color)
    buffer = io.BytesIO()
    if orientation is None:
        image.save(buffer, "JPEG")
    else:
        exif = Image.Exif()
        exif[274] = orientation
        image.save(buffer, "JPEG", exif=exif)
    return buffer.getvalue()


def managed_bytes(relative):
    if relative.endswith(".png"):
        return make_png_bytes()
    return make_jpeg_bytes()


def write_readme(root: Path, style: str = "local", drop=None, swap=None):
    if swap is None:
        swap = {}
    for lang, filename in assets.READMES.items():
        paths = list(assets.EXPECTED_BY_LANG[lang])
        if drop and drop.get(lang):
            paths.remove(drop[lang])
        paths = [swap.get(path, path) for path in paths]
        lines = ["# Preview", ""]
        for index, path in enumerate(paths):
            target = path if style == "local" else assets.RAW_REPO_ROOT + path
            if index % 2:
                lines.append(f"![Shot {index}]({target})")
            else:
                lines.append(f'<img src="{target}" alt="Shot {index}" />')
        lines.extend([
            "",
            '<img src="preview/icon.svg" alt="Logo" />',
            f'<img src="preview/hero-device.jpg" alt="Device" />',
            "",
        ])
        (root / filename).write_text("\n".join(lines), encoding="utf-8")


def write_manifest_files(root: Path):
    for relative in assets.EXPECTED_PATHS:
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"present")
    for ignored in ("preview/icon.svg", "preview/hero-device.jpg"):
        (root / ignored).write_bytes(b"present")


class ManifestTests(unittest.TestCase):
    def test_manifest_has_45_unique_paths(self):
        self.assertEqual(len(assets.EXPECTED_BY_LANG["en"]), 28)
        self.assertEqual(len(assets.EXPECTED_BY_LANG["ru"]), 28)
        self.assertEqual(len(assets.EXPECTED_PATHS), 45)
        pngs = [p for p in assets.EXPECTED_PATHS if p.endswith(".png")]
        ru_pngs = [p for p in pngs if p.startswith("preview/ru/")]
        root_pngs = [p for p in pngs if not p.startswith("preview/ru/")]
        jpgs = [p for p in assets.EXPECTED_PATHS if p.endswith(".jpg")]
        self.assertEqual(len(root_pngs), 21)
        self.assertEqual(len(ru_pngs), 17)
        self.assertEqual(len(jpgs), 7)
        for shared in ("preview/01-main-idle.png", "preview/02-main-speed.png",
                       "preview/18-pin-hidden.png", "preview/19-qr.png"):
            self.assertIn(shared, assets.EXPECTED_BY_LANG["ru"])
        for skipped in ("preview/icon.svg", "preview/icon.png", "preview/hero-device.jpg",
                        "preview/03-main-other-ip.png", "preview/12-drawer-closed.png",
                        "preview/ru/11b-drawer-theme.png",
                        "preview/ru/19-podcast-downloads.png"):
            self.assertNotIn(skipped, assets.EXPECTED_PATHS)


class ReferenceParsingTests(unittest.TestCase):
    def test_extracts_markdown_and_html_with_future_prefix(self):
        text = "\n".join([
            "![One](preview/01-main-idle.png)",
            '<img src="preview/web-card.jpg" alt="Card" />',
            "<IMG SRC='https://raw.githubusercontent.com/Relorer/fiio-disc-host/"
            "readme-previews/preview/ru/20-menu.png'>",
            '<img src=preview/icon.svg alt=Icon>',
            "![Badge](https://img.shields.io/badge/x)",
        ])
        refs = assets.parse_readme_references(text)
        self.assertEqual([(r.style, r.path, r.ignored) for r in refs], [
            ("local", "preview/01-main-idle.png", False),
            ("local", "preview/web-card.jpg", False),
            ("published", "preview/ru/20-menu.png", False),
            ("local", "preview/icon.svg", True),
        ])

    def test_rejects_wrong_branch_and_path_escape(self):
        for target in (
            "https://raw.githubusercontent.com/Relorer/fiio-disc-host/main/preview/01-main-idle.png",
            "preview/../secret.png",
            "./preview/../../secret.png",
            "preview/01-main-idle.png?raw=1",
            "/preview/01-main-idle.png",
        ):
            with self.subTest(target=target):
                with self.assertRaises(assets.PreviewError):
                    assets.classify_target(target)

    def test_safe_relative_path(self):
        self.assertEqual(assets.validate_relative_path("preview/ru/20-menu.png"),
                         "preview/ru/20-menu.png")
        for bad in ("", "../x.png", "preview/../x.png", "/abs/x.png",
                    "preview\\x.png", "preview//x.png", "C:/x.png"):
            with self.subTest(bad=bad):
                with self.assertRaises(assets.PreviewError):
                    assets.validate_relative_path(bad)


class CheckReadmesTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.temp)

    def test_repository_readmes_match_manifest(self):
        self.assertEqual(assets.check_readmes(REPO_ROOT), [])
        self.assertEqual(assets.check_readmes(REPO_ROOT, "published"), [])
        self.assertEqual(assets.check_readmes(REPO_ROOT, "any"), [])
        errors = assets.check_readmes(REPO_ROOT, "local")
        self.assertTrue(errors)
        self.assertTrue(all("uses published link, expected local" in e for e in errors),
                        errors)

    def test_local_and_published_links_pass(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "local")
        self.assertEqual(assets.check_readmes(self.temp, "local"), [])
        write_readme(self.temp, "published")
        self.assertEqual(assets.check_readmes(self.temp, "published"), [])
        self.assertEqual(assets.check_readmes(self.temp, "any"), [])
        self.assertTrue(assets.check_readmes(self.temp, "local"))

    def test_default_check_requires_published_links(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "local")
        errors = assets.check_readmes(self.temp)
        self.assertTrue(errors)
        self.assertTrue(any("uses local link, expected published" in e
                            for e in errors), errors)
        write_readme(self.temp, "published")
        self.assertEqual(assets.check_readmes(self.temp), [])
        self.assertTrue(assets.check_readmes(self.temp, "local"))

    def test_published_mode_rejects_local_managed_link(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "published")
        readme = self.temp / "README.md"
        text = readme.read_text(encoding="utf-8")
        local = "preview/01-main-idle.png"
        published = assets.RAW_REPO_ROOT + local
        self.assertIn(published, text)
        readme.write_text(text.replace(published, local), encoding="utf-8")
        errors = assets.check_readmes(self.temp)
        self.assertTrue(any(local in e and "uses local link, expected published" in e
                            for e in errors), errors)

    def test_exact_published_url_is_required_for_each_managed_frame(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "published")
        # Simulate a Reference whose target differs from the canonical URL.
        original = assets.classify_target

        def spoofed(target):
            reference = original(target)
            if reference.path == "preview/web-card.jpg":
                return assets.Reference(reference.style, reference.path,
                                        reference.ignored,
                                        reference.target + "?v=1")
            return reference

        with mock.patch.object(assets, "classify_target", side_effect=spoofed):
            errors = assets.check_readmes(self.temp)
        self.assertTrue(any("exact published URL" in e and "preview/web-card.jpg" in e
                            for e in errors), errors)

    def test_missing_reference_is_reported(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "local",
                     drop={"en": "preview/27-usb.png"})
        errors = assets.check_readmes(self.temp, "local")
        self.assertTrue(any("missing managed preview reference: preview/27-usb.png" in e
                            for e in errors), errors)

    def test_substituted_reference_is_reported(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "local", swap={
            "preview/19-qr.png": "preview/03-main-other-ip.png",
        })
        errors = assets.check_readmes(self.temp, "local")
        self.assertTrue(any("missing managed preview reference: preview/19-qr.png" in e
                            for e in errors), errors)
        self.assertTrue(any("unexpected managed preview reference: preview/03-main-other-ip.png" in e
                            for e in errors), errors)

    def test_missing_local_file_is_reported(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "local")
        (self.temp / "preview/web-card.jpg").unlink()
        errors = assets.check_readmes(self.temp, "local")
        self.assertTrue(any("local preview file is missing: preview/web-card.jpg" in e
                            for e in errors), errors)

    def test_wrong_raw_url_is_reported(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "local", swap={
            "preview/ru/20-menu.png": "https://raw.githubusercontent.com/Relorer/"
                                      "fiio-disc-host/main/preview/ru/20-menu.png",
        })
        errors = assets.check_readmes(self.temp, "local")
        self.assertTrue(any("unsupported raw URL" in e for e in errors), errors)

    def test_published_non_managed_asset_is_rejected_in_all_modes(self):
        write_manifest_files(self.temp)
        write_readme(self.temp, "local")
        readme = self.temp / "README.ru.md"
        text = readme.read_text(encoding="utf-8")
        text = text.replace(
            '<img src="preview/icon.svg"',
            f'<img src="{assets.RAW_REPO_ROOT}preview/icon.svg"',
        ).replace(
            '<img src="preview/hero-device.jpg"',
            f'<img src="{assets.RAW_REPO_ROOT}preview/hero-device.jpg"',
        )
        readme.write_text(text, encoding="utf-8")
        for mode in ("any", "local", "published"):
            with self.subTest(mode=mode):
                errors = assets.check_readmes(self.temp, mode)
                for ignored in ("preview/icon.svg", "preview/hero-device.jpg"):
                    self.assertTrue(
                        any(f"non-managed asset must stay local: {ignored}" in e
                            for e in errors),
                        errors,
                    )


class ValidationTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.temp)

    def write(self, name, data):
        path = self.temp / name
        path.write_bytes(data)
        return path

    def test_valid_png_and_jpeg(self):
        assets.validate_managed_file(self.write("good.png", make_png_bytes()),
                                     "preview/good.png")
        assets.validate_managed_file(self.write("good.jpg", make_jpeg_bytes()),
                                     "preview/good.jpg")

    def test_broken_files_are_rejected(self):
        with self.assertRaisesRegex(assets.PreviewError, "invalid PNG"):
            assets.validate_managed_file(self.write("bad.png", b"not a png"),
                                         "preview/bad.png")
        with self.assertRaisesRegex(assets.PreviewError, "invalid JPEG"):
            assets.validate_managed_file(self.write("bad.jpg", b"not a jpeg"),
                                         "preview/bad.jpg")

    def test_wrong_png_size_is_rejected(self):
        path = self.write("small.png", make_png_bytes(size=(359, 359)))
        with self.assertRaisesRegex(assets.PreviewError, "360x360"):
            assets.validate_managed_file(path, "preview/small.png")

    def test_png_mask_and_mode_are_rejected(self):
        no_mask = self.write("no-mask.png", make_png_bytes(mask=False))
        with self.assertRaisesRegex(assets.PreviewError, "mask"):
            assets.validate_managed_file(no_mask, "preview/no-mask.png")
        rgb = self.write("rgb.png", make_png_bytes(mode="RGB"))
        with self.assertRaisesRegex(assets.PreviewError, "RGBA"):
            assets.validate_managed_file(rgb, "preview/rgb.png")

    def test_jpeg_orientation_must_be_normal(self):
        rotated = self.write("rotated.jpg", make_jpeg_bytes(orientation=6))
        with self.assertRaisesRegex(assets.PreviewError, "orientation"):
            assets.validate_managed_file(rotated, "preview/rotated.jpg")
        normal = self.write("normal.jpg", make_jpeg_bytes(orientation=1))
        assets.validate_managed_file(normal, "preview/normal.jpg")


class AssembleTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())
        self.en = self.temp / "render-en"
        self.ru = self.temp / "render-ru"
        self.out = self.temp / "preview"
        self.en.mkdir()
        self.ru.mkdir()
        for relative in assets.EXPECTED_PATHS:
            if relative.startswith("preview/ru/"):
                target = self.ru / Path(relative).name
            else:
                target = self.en / Path(relative).name
            target.write_bytes(managed_bytes(relative))
        # Extra capture frames and non-managed assets must not interfere.
        (self.en / "03-main-other-ip.png").write_bytes(make_png_bytes())
        (self.en / "extra-frame.png").write_bytes(make_png_bytes())
        (self.en / "icon.svg").write_text("<svg/>", encoding="utf-8")
        (self.en / "hero-device.jpg").write_bytes(make_jpeg_bytes())
        (self.ru / "11b-drawer-theme.png").write_bytes(make_png_bytes())
        (self.ru / "19-podcast-downloads.png").write_bytes(make_png_bytes())

    def tearDown(self):
        shutil.rmtree(self.temp)

    def test_selects_only_managed_files_from_clean_render_dirs(self):
        assets.assemble_preview(self.en, self.ru, self.out)
        assets.verify_preview_dir(self.out)
        present = sorted(p.relative_to(self.out).as_posix()
                         for p in self.out.rglob("*") if p.is_file())
        self.assertEqual(present, list(assets.EXPECTED_INSIDE_PATHS))
        self.assertFalse((self.out / "icon.svg").exists())
        self.assertFalse((self.out / "hero-device.jpg").exists())
        self.assertFalse((self.out / "03-main-other-ip.png").exists())
        self.assertFalse((self.out / "ru/11b-drawer-theme.png").exists())

    def test_replaces_existing_output_and_removes_stale_files(self):
        self.out.mkdir()
        (self.out / "stale.png").write_bytes(make_png_bytes())
        assets.assemble_preview(self.en, self.ru, self.out)
        assets.verify_preview_dir(self.out)
        self.assertFalse((self.out / "stale.png").exists())

    def test_missing_source_file_is_rejected(self):
        (self.en / "01-main-idle.png").unlink()
        with self.assertRaisesRegex(assets.PreviewError, "missing render file"):
            assets.assemble_preview(self.en, self.ru, self.out)
        self.assertFalse(self.out.exists())

    def test_symlinked_source_file_is_rejected(self):
        outside = self.temp / "outside.png"
        outside.write_bytes(make_png_bytes())
        target = self.en / "01-main-idle.png"
        target.unlink()
        os.symlink(outside, target)
        with self.assertRaisesRegex(assets.PreviewError, "symlinks are not allowed"):
            assets.assemble_preview(self.en, self.ru, self.out)
        self.assertFalse(self.out.exists())

    def test_broken_or_wrong_size_source_is_rejected(self):
        (self.en / "01-main-idle.png").write_bytes(b"broken")
        with self.assertRaisesRegex(assets.PreviewError, "invalid PNG"):
            assets.assemble_preview(self.en, self.ru, self.out)
        (self.en / "01-main-idle.png").write_bytes(make_png_bytes(size=(360, 240)))
        with self.assertRaisesRegex(assets.PreviewError, "360x360"):
            assets.assemble_preview(self.en, self.ru, self.out)
        self.assertFalse(self.out.exists())

    def test_failed_swap_keeps_existing_output_and_cleans_up(self):
        self.out.mkdir()
        (self.out / "old-marker.png").write_bytes(b"old")
        real_replace = os.replace
        calls = []

        def failing_replace(src, dst):
            calls.append((src, dst))
            if len(calls) == 2:
                raise OSError("simulated swap failure")
            return real_replace(src, dst)

        with mock.patch.object(assets.os, "replace", side_effect=failing_replace):
            with self.assertRaises(OSError):
                assets.assemble_preview(self.en, self.ru, self.out)
        self.assertEqual((self.out / "old-marker.png").read_bytes(), b"old")
        self.assertEqual(
            sorted(p.name for p in self.temp.iterdir()),
            ["preview", "render-en", "render-ru"],
        )

    def test_output_must_be_separate_from_sources(self):
        with self.assertRaisesRegex(assets.PreviewError, "separate"):
            assets.assemble_preview(self.en, self.ru, self.en)


class VerifyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = Path(tempfile.mkdtemp())
        for relative in assets.EXPECTED_INSIDE_PATHS:
            path = cls.template / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(managed_bytes(relative))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.template)

    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())
        self.preview = self.temp / "preview"
        shutil.copytree(self.template, self.preview)

    def tearDown(self):
        shutil.rmtree(self.temp)

    def test_valid_set_passes(self):
        assets.verify_preview_dir(self.preview)

    def test_missing_file_is_rejected(self):
        (self.preview / "ru/20-menu.png").unlink()
        with self.assertRaisesRegex(assets.PreviewError, "missing from preview set"):
            assets.verify_preview_dir(self.preview)

    def test_broken_file_is_rejected(self):
        (self.preview / "01-main-idle.png").write_bytes(b"broken")
        with self.assertRaisesRegex(assets.PreviewError, "invalid PNG"):
            assets.verify_preview_dir(self.preview)
        (self.preview / "web-card.jpg").write_bytes(b"broken")
        with self.assertRaisesRegex(assets.PreviewError, "invalid JPEG"):
            assets.verify_preview_dir(self.preview)

    def test_wrong_size_is_rejected(self):
        (self.preview / "01-main-idle.png").write_bytes(make_png_bytes(size=(300, 300)))
        with self.assertRaisesRegex(assets.PreviewError, "360x360"):
            assets.verify_preview_dir(self.preview)

    def test_extra_file_or_directory_is_rejected(self):
        (self.preview / "extra.png").write_bytes(make_png_bytes())
        with self.assertRaisesRegex(assets.PreviewError, "unexpected file"):
            assets.verify_preview_dir(self.preview)
        (self.preview / "extra.png").unlink()
        (self.preview / "extra").mkdir()
        with self.assertRaisesRegex(assets.PreviewError, "unexpected directory"):
            assets.verify_preview_dir(self.preview)

    def test_symlink_substitution_is_rejected(self):
        outside = self.temp / "outside.png"
        outside.write_bytes(make_png_bytes())
        target = self.preview / "01-main-idle.png"
        target.unlink()
        os.symlink(outside, target)
        with self.assertRaisesRegex(assets.PreviewError, "symlinks are not allowed"):
            assets.verify_preview_dir(self.preview)

    def test_symlink_preview_directory_is_rejected(self):
        link = self.temp / "linked"
        os.symlink(self.preview, link)
        with self.assertRaisesRegex(assets.PreviewError, "must not be a symlink"):
            assets.verify_preview_dir(link)

    def test_cli_verify_and_check(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(assets.main(["verify", "--dir", str(self.preview)]), 0)
            self.assertEqual(assets.main(["check", "--root", str(REPO_ROOT)]), 0)
            self.assertEqual(assets.main(["check", "--root", str(REPO_ROOT),
                                          "--links", "published"]), 0)
            self.assertEqual(assets.main(["check", "--root", str(REPO_ROOT),
                                          "--links", "any"]), 0)
            self.assertEqual(assets.main(["check", "--root", str(REPO_ROOT),
                                          "--links", "local"]), 1)
        (self.preview / "01-main-idle.png").unlink()
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(assets.main(["verify", "--dir", str(self.preview)]), 1)
        self.assertIn("missing from preview set", err.getvalue())


if __name__ == "__main__":
    unittest.main()
