"""Headless capture of the preview UI states (no tkinter window needed).

Loads the preview DLL, drives it through the interesting states and saves
PNG screenshots to preview/ for layout review:

    python scripts/preview/capture.py
"""
import ctypes
import os
import sys
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from build import DLL, build  # noqa: E402

SIZE = 360
SHOTS = HERE.parent.parent / "preview"

FIRMWARE_FONT = Path("C:/soft/custom/podcasts/app/build/windows-cross/deps/"
                     "v273/usr/project/config/fonts/SourceHanSans-Regular.ttc")
SYSTEM_CJK = [Path("C:/Windows/Fonts/msyh.ttc"), Path("C:/Windows/Fonts/simsun.ttc")]


def main():
    build()
    fonts = [Path(os.getenv("TRANSMITTER_PREVIEW_FONT", "")), *SYSTEM_CJK, FIRMWARE_FONT,
             Path(os.environ["WINDIR"]) / "Fonts/segoeui.ttf"]
    font = next((p for p in fonts if p.is_file()), None)
    if font is None:
        raise SystemExit("No font found for the preview (set TRANSMITTER_PREVIEW_FONT).")
    os.environ["TRANSMITTER_PREVIEW_FONT"] = font.resolve().as_posix()
    print("Font:", font)

    # The DLL is linked against MSYS2 runtime libraries (libwinpthread-1.dll).
    msys_bin = Path("C:/msys64/ucrt64/bin")
    if hasattr(os, "add_dll_directory") and msys_bin.is_dir():
        os.add_dll_directory(str(msys_bin))

    lib = ctypes.CDLL(str(DLL))
    lib.preview_step.restype = ctypes.c_void_p
    # Declare the prototypes: without them ctypes would pass Python str as
    # wchar_t* and the C side would read a mangled string.
    lib.preview_set_servers.argtypes = [ctypes.c_bool, ctypes.c_int, ctypes.c_bool,
                                        ctypes.c_int, ctypes.c_char_p]
    lib.preview_set_ip.argtypes = [ctypes.c_char_p]
    lib.preview_push_speed.argtypes = [ctypes.c_int, ctypes.c_int]
    lib.preview_updates.argtypes = [ctypes.c_int, ctypes.c_int]
    lib.preview_set_access.argtypes = [ctypes.c_int, ctypes.c_char_p]
    lib.preview_init()
    # Deterministic access state: the main shots show the credential hint
    # with the password on; the SMB/SFTP tab shots switch it off later.
    lib.preview_set_access(1, b"4321")

    mask = Image.new("L", (SIZE, SIZE))
    ImageDraw.Draw(mask).ellipse((0, 0, SIZE - 1, SIZE - 1), fill=255)

    def step(ms=100):
        for _ in range(40):
            addr = lib.preview_step(ms)
            if addr:
                buf = ctypes.string_at(addr, SIZE * SIZE * 4)
                frame = Image.frombytes("RGB", (SIZE, SIZE), buf, "raw", "BGRX")
                frame.putalpha(mask)
                return frame
        return None

    SHOTS.mkdir(parents=True, exist_ok=True)
    saved = 0

    def save(name, frame):
        nonlocal saved
        if frame is None:
            print(f"skip {name}: no frame")
            return
        path = SHOTS / (name + ".png")
        frame.save(path)
        print(path)
        saved += 1

    frame = step(20)
    save("01-main-idle", frame)

    for _ in range(12):
        lib.preview_push_speed(512 * 1024, 64 * 1024)
        frame = step(100) or frame
    save("02-main-speed", frame)

    lib.preview_set_ip(b"192.168.100.99")
    for _ in range(8):
        frame = step(100) or frame
    save("03-main-other-ip", frame)

    lib.preview_set_servers(0, 80, 0, 21, b"both ports busy")
    for _ in range(8):
        frame = step(100) or frame
    save("04-main-servers-down", frame)

    lib.preview_set_ip(b"")
    for _ in range(8):
        frame = step(100) or frame
    save("05-main-no-wifi", frame)

    # Tap the carousel caption: the top link and the QR must switch to the
    # next enabled transport (FTP).
    lib.preview_set_servers(1, 80, 1, 21, b"")
    lib.preview_set_ip(b"192.168.1.34")
    for _ in range(8):
        frame = step(100) or frame
    lib.preview_pointer(180, 339, 1)
    frame = step(50) or frame
    lib.preview_pointer(180, 339, 0)
    for _ in range(8):
        frame = step(100) or frame
    save("06-ftp-tab", frame)

    # Settings drawer: opened through the PREVIEW hook (deterministic),
    # then its About view, then closed again.
    lib.preview_drawer(1, -1)
    for _ in range(20):
        frame = step(60) or frame
    save("07-drawer", frame)

    lib.preview_drawer(1, 1)
    for _ in range(20):
        frame = step(60) or frame
    save("08-drawer-language", frame)

    lib.preview_drawer(1, 3)
    for _ in range(20):
        frame = step(60) or frame
    save("09-drawer-connections", frame)

    lib.preview_drawer(1, 4)
    for _ in range(20):
        frame = step(60) or frame
    save("10-drawer-access", frame)

    lib.preview_drawer(1, 5)
    for _ in range(20):
        frame = step(60) or frame
    save("11-drawer-pin", frame)

    lib.preview_drawer(0, -1)
    for _ in range(20):
        frame = step(60) or frame
    save("12-drawer-closed", frame)

    # Updates page (opened through the PREVIEW hook; the demo backend lists
    # fake releases because the preview build has no libcurl).
    lib.preview_updates(1, -1)
    for _ in range(8):
        frame = step(60) or frame
    save("13-updates", frame)

    lib.preview_updates(1, 0)
    for _ in range(8):
        frame = step(60) or frame
    save("14-updates-release", frame)

    lib.preview_updates(0, -1)
    for _ in range(4):
        frame = step(60) or frame
    lib.preview_updates(0, -1)
    for _ in range(8):
        frame = step(60) or frame
    save("15-back-to-main", frame)

    # Exit confirmation dialog (repo's dark palette).
    lib.preview_exit(1)
    for _ in range(8):
        frame = step(60) or frame
    save("16-exit-dialog", frame)
    lib.preview_exit(0)
    for _ in range(4):
        frame = step(60) or frame

    # Credential hints under the QR: the SMB tab shows the pair while the
    # password is on (a guest share shows nothing to type), the SFTP tab
    # shows it even with the switch off (the server always demands it).
    lib.preview_pointer(180, 339, 1)
    frame = step(50) or frame
    lib.preview_pointer(180, 339, 0)
    for _ in range(8):
        frame = step(100) or frame
    save("17-smb-tab", frame)
    lib.preview_set_access(0, b"4321")
    lib.preview_pointer(180, 339, 1)
    frame = step(50) or frame
    lib.preview_pointer(180, 339, 0)
    for _ in range(8):
        frame = step(100) or frame
    save("18-sftp-tab", frame)

    print(f"saved {saved} screenshots to {SHOTS}")
    return 0


if __name__ == "__main__":
    sys.exit(main())