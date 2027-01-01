"""Environment and path resolution for the Windows LVGL preview scripts.

Kept free of Windows-only imports so the resolution rules can be tested on
macOS/Linux and imported by build.py, capture.py and the unit tests.
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_PREVIEW_CC = Path("C:/msys64/ucrt64/bin/gcc.exe")
SYSTEM_FONTS = (
    Path("C:/Windows/Fonts/msyh.ttc"),
    Path("C:/Windows/Fonts/simsun.ttc"),
)


class PreviewEnvError(ValueError):
    """Raised when an explicit preview environment value is invalid."""


def _env(env):
    return os.environ if env is None else env


def _resolve_path(value, root):
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = Path(root) / path
    return Path(os.path.normpath(str(path)))


def is_ci(env=None):
    env = _env(env)
    ci = env.get("CI", "").strip().lower()
    if ci not in ("", "0", "false", "no", "off"):
        return True
    return bool(env.get("GITHUB_ACTIONS", "").strip())


def resolve_sdk_root(env=None, root=ROOT):
    """Return the SDK root (FIO_DISC_HOST_SDK, default <repo>/sdk)."""
    env = _env(env)
    value = env.get("FIO_DISC_HOST_SDK", "").strip()
    if not value:
        return Path(root) / "sdk"
    return _resolve_path(value, root)


def resolve_cc(env=None, root=ROOT, which=shutil.which):
    """Return the preview C compiler path (PREVIEW_CC, local default, PATH)."""
    env = _env(env)
    value = env.get("PREVIEW_CC", "").strip()
    if value:
        return _resolve_path(value, root)
    if DEFAULT_PREVIEW_CC.is_file():
        return DEFAULT_PREVIEW_CC
    found = which("gcc")
    if found:
        return Path(found)
    return DEFAULT_PREVIEW_CC


def resolve_preview_out(env=None, root=ROOT):
    """Return the capture frame root (PREVIEW_OUT, default <repo>/preview)."""
    env = _env(env)
    value = env.get("PREVIEW_OUT", "").strip()
    if not value:
        return Path(root) / "preview"
    return _resolve_path(value, root)


def resolve_shots_dir(env=None, ru=False, root=ROOT):
    """Return EN frame dir (PREVIEW_OUT) or RU frame dir (PREVIEW_OUT/ru)."""
    base = resolve_preview_out(env, root)
    return base / "ru" if ru else base


def default_font_candidates(env=None):
    env = _env(env)
    windir = env.get("WINDIR", "").strip() or env.get("SystemRoot", "").strip()
    segoe = (Path(windir) / "Fonts/segoeui.ttf" if windir
             else Path("C:/Windows/Fonts/segoeui.ttf"))
    return [*SYSTEM_FONTS, segoe]


def resolve_font(env=None, candidates=None, root=ROOT):
    """Return the preview font path, validating HOST_PREVIEW_FONT.

    In CI HOST_PREVIEW_FONT is required: system font fallbacks would make the
    rendered previews depend on the runner image.  Outside CI an explicit
    HOST_PREVIEW_FONT must still point to an existing file; without it the
    Windows system fonts are tried as before.
    """
    env = _env(env)
    value = env.get("HOST_PREVIEW_FONT", "").strip()
    if value:
        path = _resolve_path(value, root)
        if not path.is_file():
            raise PreviewEnvError(
                f"HOST_PREVIEW_FONT does not point to a font file: {path}")
        return path
    if is_ci(env):
        raise PreviewEnvError(
            "HOST_PREVIEW_FONT must point to a valid font file in CI")
    for candidate in (default_font_candidates(env) if candidates is None
                      else candidates):
        path = Path(candidate)
        if path.is_file():
            return path
    raise PreviewEnvError("No font found for the preview (set HOST_PREVIEW_FONT).")
