"""Tests for preview environment and external path resolution."""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
PREVIEW_SCRIPTS = HERE.parent
sys.path.insert(0, str(PREVIEW_SCRIPTS))

import build  # noqa: E402
import preview_env as env  # noqa: E402


class PreviewEnvTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.temp)


class DefaultsTests(PreviewEnvTestCase):
    def test_defaults_without_environment(self):
        root = self.temp / "repo"
        self.assertEqual(env.resolve_sdk_root({}, root=root), root / "sdk")
        self.assertEqual(env.resolve_preview_out({}, root=root), root / "preview")
        self.assertEqual(env.resolve_shots_dir({}, root=root), root / "preview")
        self.assertEqual(env.resolve_shots_dir({}, ru=True, root=root),
                         root / "preview" / "ru")
        with mock.patch.object(env, "DEFAULT_PREVIEW_CC",
                               self.temp / "missing-gcc.exe"):
            self.assertEqual(env.resolve_cc({}, root=root, which=lambda _: None),
                             self.temp / "missing-gcc.exe")

    def test_default_preview_roots_match_repository(self):
        self.assertEqual(env.resolve_preview_out({}), env.ROOT / "preview")
        self.assertEqual(env.resolve_shots_dir({}, ru=True),
                         env.ROOT / "preview" / "ru")
        self.assertEqual(env.resolve_sdk_root({}), env.ROOT / "sdk")

    def test_default_fonts_do_not_reference_soft(self):
        candidates = env.default_font_candidates({})
        names = [p.as_posix().lower() for p in candidates]
        self.assertFalse(any("soft" in name for name in names), names)
        self.assertTrue(any(name.endswith("msyh.ttc") for name in names), names)
        self.assertTrue(any(name.endswith("simsun.ttc") for name in names), names)
        self.assertTrue(any(name.endswith("segoeui.ttf") for name in names), names)
        windir = env.default_font_candidates({"WINDIR": str(self.temp / "Win")})
        self.assertEqual(windir[-1], self.temp / "Win" / "Fonts/segoeui.ttf")


class ExternalSdkTests(PreviewEnvTestCase):
    def test_sdk_root_with_spaces_and_defaults(self):
        sdk = self.temp / "external SDK" / "with spaces" / "sdk"
        envvars = {"FIO_DISC_HOST_SDK": str(sdk)}
        self.assertEqual(env.resolve_sdk_root(envvars, root=self.temp), sdk)
        self.assertEqual(env.resolve_sdk_root(
            {"FIO_DISC_HOST_SDK": "deps/My SDK"}, root=self.temp),
            self.temp / "deps" / "My SDK")

    def test_include_paths_use_external_sdk(self):
        repo = self.temp / "repo"
        sdk = self.temp / "SDK root with spaces"
        dirs = build.include_dirs(sdk_root=sdk, src=repo / "app/src")
        self.assertEqual(dirs, [
            repo / "app/src",
            sdk / "third_party/freetype/source/include",
            sdk / "third_party/lvgl/source/src",
            sdk / "third_party/lvgl/include",
            sdk / "include",
        ])
        self.assertNotIn(repo / "sdk/include", dirs)

    def test_sdk_objects_have_separate_prefix(self):
        repo = self.temp / "repo"
        sdk = self.temp / "SDK with spaces"
        out = repo / "app/build/preview"
        sdk_src = sdk / "third_party/lvgl/source/src/lv_obj.c"
        app_src = repo / "app/src/ui.c"
        self.assertEqual(
            build.object_path(sdk_src, root=repo, sdk_root=sdk, out=out),
            out / "sdk_third_party_lvgl_source_src_lv_obj.c.o")
        self.assertEqual(
            build.object_path(app_src, root=repo, sdk_root=sdk, out=out),
            out / "app_src_ui.c.o")
        local_src = repo / "sdk/third_party/freetype/source/src/base/ftsystem.c"
        self.assertEqual(
            build.object_path(local_src, root=repo, sdk_root=repo / "sdk", out=out),
            out / "sdk_third_party_freetype_source_src_base_ftsystem.c.o")


class PreviewCompatTests(PreviewEnvTestCase):
    def test_windows_detection(self):
        self.assertTrue(build.is_windows("win32"))
        for name in ("darwin", "linux", "linux2", "cygwin", "msys"):
            self.assertFalse(build.is_windows(name), name)

    def test_win32_flags_put_compat_first(self):
        repo = self.temp / "repo"
        sdk = self.temp / "SDK root"
        flags = build.preview_flags("win32", sdk_root=sdk, src=repo / "app/src")
        self.assertEqual(flags[:5], ["-std=gnu11", "-O1", "-DLV_CONF_INCLUDE_SIMPLE",
                                     "-DPREVIEW", "-DDISC_USB"])
        self.assertEqual(flags[5], "-I" + str(build.COMPAT))
        self.assertEqual(flags[6], "-I" + str(repo / "app/src"))
        self.assertTrue((build.COMPAT / "sys/ioctl.h").is_file())
        self.assertTrue((build.COMPAT / "preview_win_compat.h").is_file())

    def test_non_windows_flags_do_not_add_compat(self):
        repo = self.temp / "repo"
        sdk = self.temp / "SDK root"
        flags = build.preview_flags("darwin", sdk_root=sdk, src=repo / "app/src")
        expected = build.preview_flags("linux", sdk_root=sdk, src=repo / "app/src")
        self.assertEqual(flags, expected)
        self.assertNotIn("-I" + str(build.COMPAT), flags)
        self.assertEqual(flags[5], "-I" + str(repo / "app/src"))
        self.assertNotIn("-DO_CLOEXEC=0", flags)

    def test_compat_header_defines_missing_win32_symbols(self):
        ioctl = (build.COMPAT / "sys/ioctl.h").read_text()
        compat = (build.COMPAT / "preview_win_compat.h").read_text()
        self.assertIn("ioctl", ioctl)
        self.assertIn("ENOTTY", ioctl)
        self.assertIn("errno", ioctl)
        for token in ("_IO", "O_CLOEXEC", "errno.h"):
            self.assertIn(token, compat)
        # mingw-w64 UCRT64 already declares nanosleep via <time.h>.
        self.assertNotRegex(compat, r"\bnanosleep\s*\(")
        self.assertNotIn("#include <time.h>", compat)

    def test_compat_headers_are_build_dependencies(self):
        paths = build.compat_headers()
        self.assertIn(build.COMPAT / "preview_win_compat.h", paths)
        self.assertIn(build.COMPAT / "sys/ioctl.h", paths)
        self.assertEqual(build.compat_headers(self.temp / "missing"), [])


class CompilerTests(PreviewEnvTestCase):
    def test_explicit_compiler_with_spaces_is_used(self):
        gcc = self.temp / "Program Files" / "MSYS2" / "bin" / "gcc.exe"
        called = []
        resolved = env.resolve_cc({"PREVIEW_CC": str(gcc)}, root=self.temp,
                                  which=lambda name: called.append(name))
        self.assertEqual(resolved, gcc)
        self.assertEqual(called, [])

    def test_relative_compiler_is_resolved_from_root(self):
        resolved = env.resolve_cc(
            {"PREVIEW_CC": "tools/My GCC/bin/gcc.exe"}, root=self.temp)
        self.assertEqual(resolved,
                         self.temp / "tools/My GCC/bin/gcc.exe")

    def test_compiler_falls_back_to_path_without_explicit_env(self):
        found = self.temp / "msys64" / "ucrt64" / "bin" / "gcc.exe"
        calls = []

        def which(name):
            calls.append(name)
            return str(found)

        with mock.patch.object(env, "DEFAULT_PREVIEW_CC",
                               self.temp / "missing-gcc.exe"):
            resolved = env.resolve_cc({}, root=self.temp, which=which)
        self.assertEqual(resolved, found)
        self.assertEqual(calls, ["gcc"])


class PreviewOutTests(PreviewEnvTestCase):
    def test_shared_root_keeps_en_root_and_ru_subdir(self):
        out = self.temp / "frames with spaces"
        envvars = {"PREVIEW_OUT": str(out)}
        self.assertEqual(env.resolve_preview_out(envvars, root=self.temp), out)
        en_dir = env.resolve_shots_dir(envvars, ru=False, root=self.temp)
        ru_dir = env.resolve_shots_dir(envvars, ru=True, root=self.temp)
        self.assertEqual(en_dir, out)
        self.assertEqual(ru_dir, out / "ru")
        self.assertEqual(ru_dir.parent, en_dir)
        self.assertNotEqual(en_dir, env.ROOT / "preview")

    def test_relative_preview_out_is_resolved_from_root(self):
        self.assertEqual(
            env.resolve_preview_out({"PREVIEW_OUT": "ci frames/render"},
                                    root=self.temp),
            self.temp / "ci frames/render")


class FontTests(PreviewEnvTestCase):
    def setUp(self):
        super().setUp()
        self.font = self.temp / "fonts with spaces" / "Preview Font.ttc"
        self.font.parent.mkdir()
        self.font.write_bytes(b"font")

    def test_valid_explicit_font(self):
        self.assertEqual(
            env.resolve_font({"HOST_PREVIEW_FONT": str(self.font)}, root=self.temp),
            self.font)
        self.assertEqual(
            env.resolve_font({"CI": "true", "HOST_PREVIEW_FONT": str(self.font)},
                             root=self.temp),
            self.font)

    def test_missing_explicit_font_fails(self):
        missing = self.temp / "missing.ttf"
        with self.assertRaisesRegex(env.PreviewEnvError, "HOST_PREVIEW_FONT"):
            env.resolve_font({"HOST_PREVIEW_FONT": str(missing)}, root=self.temp)

    def test_ci_requires_explicit_font_and_ignores_fallbacks(self):
        for envvars in ({"CI": "true"}, {"GITHUB_ACTIONS": "true"}):
            with self.subTest(envvars=envvars):
                with self.assertRaisesRegex(env.PreviewEnvError,
                                            "HOST_PREVIEW_FONT"):
                    env.resolve_font(envvars, candidates=[self.font], root=self.temp)

    def test_local_fallback_uses_first_existing_candidate(self):
        missing = self.temp / "missing.ttc"
        self.assertEqual(
            env.resolve_font({}, candidates=[missing, self.font], root=self.temp),
            self.font)
        with self.assertRaisesRegex(env.PreviewEnvError, "No font found"):
            env.resolve_font({}, candidates=[missing], root=self.temp)

    def test_ci_detection(self):
        for value in ("1", "true", "TRUE", "yes"):
            self.assertTrue(env.is_ci({"CI": value}), value)
        self.assertTrue(env.is_ci({"GITHUB_ACTIONS": "true"}))
        for value in ("", "0", "false", "no", "off"):
            self.assertFalse(env.is_ci({"CI": value}), value)
        self.assertFalse(env.is_ci({}))


if __name__ == "__main__":
    unittest.main()
