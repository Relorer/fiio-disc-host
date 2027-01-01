"""Build the SDK once, then relink only the changed app files."""
import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "app/build/preview"
SRC = ROOT / "app/src"
SDK = ROOT / "sdk/third_party"
LV = SDK / "lvgl/source"
FT = SDK / "freetype/source"
HERE = Path(__file__).parent.resolve()
SOURCES = [SRC / f"{name}.c" for name in ("app", "ui", "status_bar", "text_keyboard",
                                          "qr", "transfer_stats", "localization",
                                          "updates_backend", "json_util", "podcast_store", "podcast_feed", "podcast_dl",
                                          "podcast_cover", "jpeg_stb", "mdns", "link_settings",
                                          "screen_control", "theme", "app_icon")]
SOURCES.append(HERE / "display.c")
DLL = OUT / "preview.dll"


def build():
    os.chdir(ROOT)
    OUT.mkdir(parents=True, exist_ok=True)
    gcc = Path(os.environ.get("PREVIEW_CC", "C:/msys64/ucrt64/bin/gcc.exe"))
    if not gcc.exists():
        gcc = Path(shutil.which("gcc") or "gcc")
    os.environ["PATH"] = str(gcc.parent) + os.pathsep + os.environ["PATH"]
    if not gcc.exists() or not (LV / "lvgl.h").exists() or not (FT / "src").exists():
        raise SystemExit("Install MSYS2 UCRT64 GCC and restore the local sdk/third_party sources.")
    flags = ["-std=gnu11", "-O1", "-DLV_CONF_INCLUDE_SIMPLE", "-DPREVIEW", "-DDISC_USB",
             "-I" + str(SRC), "-I" + str(FT / "include"), "-I" + str(LV / "src"),
             "-I" + str(SDK / "lvgl/include"), "-I" + str(ROOT / "sdk/include")]
    ft_files = re.findall(r"^  (src/\w+/\w+\.c)$", (FT / "CMakeLists.txt").read_text(), re.M)
    files = sorted((LV / "src").rglob("*.c"))
    files.extend(FT / f for f in ft_files + ["src/base/ftsystem.c", "src/base/ftdebug.c"])
    headers = max([p.stat().st_mtime_ns for p in SRC.glob("*.h")] +
                  [p.stat().st_mtime_ns for p in SRC.glob("*.inc")] +
                  [p.stat().st_mtime_ns for p in HERE.glob("*.inc")])
    config = max(Path(__file__).stat().st_mtime_ns, (LV / "src/lv_conf.h").stat().st_mtime_ns)
    objects, jobs = [], []
    for src in files + SOURCES:
        obj = OUT / ("_".join(src.relative_to(ROOT).parts) + ".o")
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


if __name__ == "__main__":
    build()