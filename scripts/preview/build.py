"""Build the SDK once, then relink only the changed app files."""
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from preview_env import resolve_cc, resolve_sdk_root

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "app/build/preview"
SRC = ROOT / "app/src"
SDK_ROOT = resolve_sdk_root()
SDK = SDK_ROOT / "third_party"
LV = SDK / "lvgl/source"
FT = SDK / "freetype/source"
HERE = Path(__file__).parent.resolve()
COMPAT = HERE / "compat/win"
SOURCES = [SRC / f"{name}.c" for name in ("app", "ui", "status_bar", "text_keyboard",
                                          "qr", "transfer_stats", "localization",
                                          "updates_backend", "json_util", "podcast_store", "podcast_feed", "podcast_dl",
                                          "podcast_cover", "jpeg_stb", "mdns", "link_settings",
                                          "screen_control", "theme", "app_icon")]
SOURCES.append(HERE / "display.c")
DLL = OUT / "preview.dll"


def include_dirs(sdk_root=None, src=None, lv=None, ft=None):
    sdk_root = SDK_ROOT if sdk_root is None else Path(sdk_root)
    sdk = sdk_root / "third_party"
    lv = sdk / "lvgl/source" if lv is None else Path(lv)
    ft = sdk / "freetype/source" if ft is None else Path(ft)
    src = SRC if src is None else Path(src)
    return [src, ft / "include", lv / "src",
            sdk / "lvgl/include", sdk_root / "include"]


def compat_headers(root=None):
    root = COMPAT if root is None else Path(root)
    return sorted(root.rglob("*.h")) if root.is_dir() else []


def is_windows(platform_name=None):
    name = sys.platform if platform_name is None else platform_name
    return name == "win32"


def preview_flags(platform_name=None, sdk_root=None, src=None, lv=None, ft=None):
    flags = ["-std=gnu11", "-O1", "-DLV_CONF_INCLUDE_SIMPLE", "-DPREVIEW", "-DDISC_USB"]
    dirs = include_dirs(sdk_root=sdk_root, src=src, lv=lv, ft=ft)
    if is_windows(platform_name):
        dirs.insert(0, COMPAT)
    flags.extend("-I" + str(path) for path in dirs)
    return flags


def object_path(src, root=None, sdk_root=None, out=None):
    root = ROOT if root is None else Path(root)
    sdk_root = SDK_ROOT if sdk_root is None else Path(sdk_root)
    out = OUT if out is None else Path(out)
    src = Path(src)
    try:
        rel = src.relative_to(sdk_root)
    except ValueError:
        rel = src.relative_to(root)
        return out / ("_".join(rel.parts) + ".o")
    return out / ("sdk_" + "_".join(rel.parts) + ".o")


def build():
    os.chdir(ROOT)
    OUT.mkdir(parents=True, exist_ok=True)
    gcc = resolve_cc()
    if not gcc.is_file():
        raise SystemExit(f"Preview compiler not found: {gcc} (set PREVIEW_CC).")
    os.environ["PATH"] = str(gcc.parent) + os.pathsep + os.environ["PATH"]
    if not (LV / "lvgl.h").exists() or not (FT / "src").exists():
        raise SystemExit(
            f"SDK sources not found under {SDK_ROOT} "
            "(set FIO_DISC_HOST_SDK or restore sdk/third_party).")
    flags = preview_flags(sys.platform)
    ft_files = re.findall(r"^  (src/\w+/\w+\.c)$", (FT / "CMakeLists.txt").read_text(), re.M)
    files = sorted((LV / "src").rglob("*.c"))
    files.extend(FT / f for f in ft_files + ["src/base/ftsystem.c", "src/base/ftdebug.c"])
    headers = max([p.stat().st_mtime_ns for p in SRC.glob("*.h")] +
                  [p.stat().st_mtime_ns for p in SRC.glob("*.inc")] +
                  [p.stat().st_mtime_ns for p in HERE.glob("*.inc")] +
                  [p.stat().st_mtime_ns for p in compat_headers()])
    config = max(Path(__file__).stat().st_mtime_ns, (LV / "src/lv_conf.h").stat().st_mtime_ns)
    objects, jobs = [], []
    for src in files + SOURCES:
        obj = object_path(src)
        objects.append(obj)
        if not obj.exists() or obj.stat().st_mtime_ns < max(config, src.stat().st_mtime_ns,
                                                            headers if src in SOURCES else 0):
            extra = ["-DFT2_BUILD_LIBRARY"] if FT in src.parents else []
            jobs.append([gcc, *flags, *extra, "-c", src, "-o", obj])
    if jobs:
        print(f"Compiling {len(jobs)} files...", flush=True)
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(subprocess.check_call, jobs))
    if jobs or not DLL.exists() or any(p.stat().st_mtime_ns > DLL.stat().st_mtime_ns for p in objects):
        rsp = OUT / "objects.rsp"
        rsp.write_text("\n".join('"' + p.as_posix() + '"' for p in objects))
        subprocess.check_call([gcc, "-shared", "-static-libgcc", "@" + str(rsp), "-o", DLL])
    return gcc


if __name__ == "__main__":
    build()
