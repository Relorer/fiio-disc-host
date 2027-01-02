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
from preview_env import (PreviewEnvError, resolve_font,  # noqa: E402
                         resolve_shots_dir)

SIZE = 360
DLL_HANDLES = []


def main():
    ru = "--ru" in sys.argv
    os.environ["PODCASTS_PREVIEW_LANGUAGE"] = "ru" if ru else "en"
    try:
        shots = resolve_shots_dir(ru=ru)
        font = resolve_font()
    except PreviewEnvError as exc:
        raise SystemExit(str(exc))
    gcc = build()
    os.environ["HOST_PREVIEW_FONT"] = font.resolve().as_posix()
    print("Font:", font)

    # The DLL is linked against MSYS2 runtime libraries (libwinpthread-1.dll).
    # Find them next to the compiler actually used and keep the directory
    # handle alive for the rest of the run so Windows does not drop the path.
    dll_dir = gcc.parent
    if hasattr(os, "add_dll_directory") and dll_dir.is_dir():
        DLL_HANDLES.append(os.add_dll_directory(str(dll_dir)))

    lib = ctypes.CDLL(str(DLL))
    lib.preview_step.restype = ctypes.c_void_p
    # Declare the prototypes: without them ctypes would pass Python str as
    # wchar_t* and the C side would read a mangled string.
    lib.preview_set_servers.argtypes = [ctypes.c_bool, ctypes.c_int, ctypes.c_char_p]
    lib.preview_set_ip.argtypes = [ctypes.c_char_p]
    lib.preview_push_speed.argtypes = [ctypes.c_int, ctypes.c_int]
    lib.preview_updates.argtypes = [ctypes.c_int, ctypes.c_int]
    lib.preview_updates_models.argtypes = [ctypes.c_int]
    lib.preview_updates_models_asset.argtypes = [ctypes.c_int]
    lib.preview_updates_models_fail.argtypes = [ctypes.c_int]
    lib.preview_set_access.argtypes = [ctypes.c_int, ctypes.c_char_p]
    lib.preview_init()
    # Deterministic access state: the main shots show the credential hint
    # with the password on; the access-view shots switch it off later.
    lib.preview_set_access(1, b"4321")

    mask = Image.new("L", (SIZE, SIZE))
    ImageDraw.Draw(mask).ellipse((0, 0, SIZE - 1, SIZE - 1), fill=255)

    def step(ms=100):
        addr = lib.preview_step(ms)
        if not addr:
            return None
        buf = ctypes.string_at(addr, SIZE * SIZE * 4)
        frame = Image.frombytes("RGB", (SIZE, SIZE), buf, "raw", "BGRX")
        frame.putalpha(mask)
        return frame

    shots.mkdir(parents=True, exist_ok=True)
    saved = 0

    def save(name, frame):
        nonlocal saved
        if frame is None:
            print(f"skip {name}: no frame")
            return
        if ru and name[:2] not in {"05", "07", "08", "09", "10", "11", "13", "16", "17", "19", "20", "21", "22", "23", "24", "25", "26", "27"}:
            return
        path = shots / (name + ".png")
        frame.save(path)
        print(path)
        saved += 1

    def settle(count=8):
        nonlocal frame
        for _ in range(count):
            frame = step(60) or frame

    def tap(x, y):
        lib.preview_pointer(x, y, 1)
        settle(2)
        lib.preview_pointer(x, y, 0)
        settle()

    def long_press(x, y):
        lib.preview_pointer(x, y, 1)
        settle(16)
        lib.preview_pointer(x, y, 0)
        settle()

    frame = step(20)
    settle(18)
    save("01-main-idle", frame)
    home = frame.copy()
    qr_box = (80, 80, 280, 260)

    tap(311, 206)
    assert frame.tobytes() != home.tobytes(), "Podcasts shortcut did not open"
    save("19-podcast-empty-subscriptions", frame)
    tap(238, 290)
    save("19-podcast-empty-downloads", frame)
    lib.preview_key(0)
    settle()
    lib.preview_key(0)
    settle()

    lib.preview_podcast_fixture(1)
    tap(311, 206)
    save("19-podcast-subscriptions", frame)
    tap(238, 290)
    save("19-podcast-downloads", frame)
    tap(78, 78)
    tap(122, 290)
    save("19-podcast-search", frame)
    tap(120, 160)
    tap(180, 312)
    save("19-podcast-results", frame)
    tap(180, 125)
    save("19-podcast-show-subscribed", frame)
    feed = frame.copy()
    long_press(165, 126)
    assert feed.tobytes() != frame.tobytes(), "Podcast title did not open"
    lib.preview_key(0)
    settle()
    assert feed.tobytes() == frame.tobytes(), "Back from title lost the feed"
    tap(122, 290)
    lib.preview_key(0)
    settle()
    assert feed.tobytes() == frame.tobytes(), "Back from filter lost the feed"
    tap(122, 290)
    save("19-podcast-episode-search", frame)
    tap(180, 273)
    tap(238, 290)
    save("19-podcast-show-unsubscribed", frame)
    tap(174, 193)
    save("19-podcast-episode", frame)
    episode = frame.copy()
    long_press(161, 140)
    assert episode.tobytes() != frame.tobytes(), "Episode description did not open"
    tap(78, 78)
    assert episode.tobytes() == frame.tobytes(), "Back from description lost the episode"
    for _ in range(5):
        lib.preview_key(0)
        settle()
    lib.preview_podcast_fixture(0)
    assert frame.crop(qr_box).tobytes() == home.crop(qr_box).tobytes(), "Podcasts Back did not return Home"

    save("18-pin-hidden", frame)
    tap(180, 316)
    assert frame.tobytes() != home.tobytes(), "PIN tap ignored"
    tap(180, 316)
    assert frame.tobytes() == home.tobytes(), "PIN did not toggle back"
    pin_box = (114, 302, 246, 331)
    lib.preview_set_access(0, b"4321")
    settle(24)
    no_pin = frame.crop(pin_box)
    assert no_pin.tobytes() != home.crop(pin_box).tobytes(), "PIN mask stayed visible"
    assert len(no_pin.getcolors(65536)) > 2, "No PIN label missing"
    save("18-no-pin", frame)
    long_press(180, 316)
    assert frame.crop(pin_box).tobytes() == no_pin.tobytes(), "Disabled PIN opened"
    lib.preview_set_access(1, b"4321")
    settle(24)
    assert frame.crop(pin_box).tobytes() == home.crop(pin_box).tobytes(), "PIN mask not restored"
    tap(180, 169)
    save("19-qr", frame)
    tap(180, 180)
    lib.preview_key(0)
    settle()
    save("20-menu", frame)
    lib.preview_key(1)
    lib.preview_key(1)
    settle()
    save("20-podcast-menu-selected", frame)
    lib.preview_key(0)
    settle()
    assert frame.crop(qr_box).tobytes() != home.crop(qr_box).tobytes(), "Radial Podcasts did not open"
    lib.preview_key(0)
    settle()
    assert frame.crop(qr_box).tobytes() == home.crop(qr_box).tobytes(), "Radial Podcasts Back did not return Home"
    lib.preview_key(0)
    settle()
    lib.preview_key(0)
    settle()
    lib.preview_key(1)
    settle()
    lib.preview_key(1)
    settle()
    save("21-mode", frame)
    assert lib.preview_mode() == 0, "selection should not stop HTTP"
    tap(78, 78)
    tap(94, 55)
    save("22-wifi", frame)
    tap(78, 78)
    assert frame.tobytes() == home.tobytes(), "navigation did not return home"
    lib.preview_transfer(62)
    tap(49, 206)
    save("23-clients", frame)
    tap(78, 78)
    tap(49, 132)
    for i in range(31):
        lib.preview_push_speed(0, (i * 13 % 19 + 5) * 112000)
        frame = step(500) or frame
    save("24-progress", frame)
    lib.preview_transfer(-1)
    settle()
    save("25-stats", frame)
    tap(78, 78)
    for _ in range(12):
        lib.preview_push_speed(512 * 1024, 64 * 1024)
        frame = step(100) or frame
    save("02-main-speed", frame)

    settle(24)
    tap(180, 280)
    lib.preview_set_ip(b"192.168.100.99")
    for _ in range(8):
        frame = step(100) or frame
    settle(18)
    save("03-main-other-ip", frame)
    tap(180, 280)

    lib.preview_set_servers(0, 80, b"http port busy")
    for _ in range(8):
        frame = step(100) or frame
    settle(18)
    save("04-main-servers-down", frame)

    lib.preview_set_servers(1, 80, b"")
    lib.preview_set_ip(b"")
    for _ in range(8):
        frame = step(100) or frame
    settle(18)
    save("05-main-no-wifi", frame)

    lib.preview_set_servers(1, 80, b"")
    lib.preview_set_ip(b"192.168.1.34")
    settle(22)
    lib.preview_usb(1)
    settle()
    save("27-usb", frame)
    lib.preview_usb(0)
    settle()
    lib.preview_drawer(1, 2)
    settle()
    save("26-layouts", frame)
    lib.preview_drawer(1, 0)
    # Capture each drawer view without depending on swipe timing.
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

    lib.preview_drawer(1, 6)
    for _ in range(20):
        frame = step(60) or frame
    save("11b-drawer-theme", frame)

    # Theme demo: switch to blue, recolor the whole UI, then back to green.
    lib.preview_theme(1)
    lib.preview_drawer(0, -1)
    for _ in range(20):
        frame = step(60) or frame
    save("11c-theme-blue", frame)
    lib.preview_theme(0)
    for _ in range(10):
        frame = step(60) or frame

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

    # Separate install/restore models action: confirmation (size, card
    # space, MMS CC-BY-NC), manual path when the current release has no
    # asset, error screen and retry result. The preview demo backend is
    # synchronous, so the progress screen is exercised by the backend tests.
    lib.preview_updates_models(0)
    for _ in range(4):
        frame = step(60) or frame
    save("13a-updates-models-confirm", frame)

    lib.preview_updates_models(2)
    for _ in range(2):
        frame = step(60) or frame
    lib.preview_updates_models_asset(0)
    lib.preview_updates_models(0)
    for _ in range(4):
        frame = step(60) or frame
    save("13b-updates-models-manual", frame)

    lib.preview_updates_models(2)
    lib.preview_updates_models_asset(1)
    lib.preview_updates_models_fail(1)
    lib.preview_updates_models(0)
    for _ in range(2):
        frame = step(60) or frame
    lib.preview_updates_models(1)
    for _ in range(4):
        frame = step(60) or frame
    save("13c-updates-models-error", frame)

    lib.preview_updates_models_fail(0)
    lib.preview_updates_models(1)
    for _ in range(4):
        frame = step(60) or frame
    save("13d-updates-models-done", frame)
    lib.preview_updates_models(3)
    for _ in range(2):
        frame = step(60) or frame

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

    # Exit confirmation dialog.
    lib.preview_exit(1)
    for _ in range(8):
        frame = step(60) or frame
    save("16-exit-dialog", frame)
    lib.preview_exit(0)
    for _ in range(4):
        frame = step(60) or frame

    # Credential hints under the QR with the password off: the main page
    # then advertises the share as open.
    lib.preview_set_access(0, b"4321")
    for _ in range(14):
        frame = step(100) or frame
    save("17-main-open-share", frame)
    assert frame.crop(qr_box) == home.crop(qr_box), "guest QR changed or obscured"

    # Confirm a switch, then verify wraparound in both directions.
    for delta, expected in ((-1, 3), (1, 0)):
        lib.preview_key(delta)
        settle()
        lib.preview_key(0)
        settle()
        assert lib.preview_mode() == expected
    tap(311, 132)
    tap(180, 218)
    tap(260, 100)
    tap(260, 100)
    lib.preview_key(0)
    settle()
    lib.preview_key(0)
    settle()
    assert frame.crop(qr_box) == home.crop(qr_box), "settings did not close"
    print(f"saved {saved} screenshots to {shots}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
