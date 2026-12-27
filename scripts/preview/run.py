"""Run the real LVGL UI with demo network state in a Windows window.

The preview does not run the HTTP server or touch the player storage;
it fakes the IP address and server state so every screen of the host
UI can be inspected and captured. Hooks (preview_set_ip, preview_set_servers,
preview_push_speed) are callable from the Python console via ctypes.
"""
import argparse
import ctypes
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

from PIL import Image, ImageDraw

from build import DLL, HERE, ROOT, SOURCES, SRC, build

SIZE = 360
SHOTS = ROOT / "preview"
RELOAD = 42

FIRMWARE_FONT = Path("C:/soft/custom/podcasts/app/build/windows-cross/deps/v273/usr/project/config/fonts/SourceHanSans-Regular.ttc")
# The firmware TTC in the deps snapshot is a stub without CJK glyphs; the
# Windows CJK fonts carry them so the preview renders the language names.
SYSTEM_CJK = [Path("C:/Windows/Fonts/msyh.ttc"), Path("C:/Windows/Fonts/simsun.ttc")]


def changes():
    return tuple((p, p.stat().st_mtime_ns) for p in
                 [*SOURCES, *sorted(SRC.glob("*.h")), *sorted(SRC.glob("*.inc")), *sorted(HERE.glob("*.py"))] if p.exists())


class Display:
    def __init__(self):
        fonts = [Path(os.getenv("HOST_PREVIEW_FONT", "")), *SYSTEM_CJK, FIRMWARE_FONT,
                 Path(os.environ["WINDIR"]) / "Fonts/segoeui.ttf"]
        font = next(p for p in fonts if p.is_file())
        print("Font:", font, flush=True)
        os.environ["HOST_PREVIEW_FONT"] = font.resolve().as_posix()
        # The DLL is linked against MSYS2 runtime libraries.
        msys_bin = Path("C:/msys64/ucrt64/bin")
        if hasattr(os, "add_dll_directory") and msys_bin.is_dir():
            os.add_dll_directory(str(msys_bin))
        self.lib = ctypes.CDLL(str(DLL))
        self.lib.preview_step.restype = ctypes.c_void_p
        self.lib.preview_init()
        self.mask = Image.new("L", (SIZE, SIZE))
        ImageDraw.Draw(self.mask).ellipse((0, 0, SIZE - 1, SIZE - 1), fill=255)
        self.step(20)

    def step(self, elapsed):
        address = self.lib.preview_step(elapsed)
        if not address:
            return False
        buf = ctypes.string_at(address, SIZE * SIZE * 4)
        self.frame = Image.frombytes("RGB", (SIZE, SIZE), buf, "raw", "BGRX")
        self.frame.putalpha(self.mask)
        return True

    def save(self, name, suffix=".webp"):
        SHOTS.mkdir(parents=True, exist_ok=True)
        path = SHOTS / (name + suffix)
        self.frame.save(path, lossless=True)
        print(path, flush=True)
        return path


def window(args):
    import tkinter as tk
    from PIL import ImageTk

    ctypes.windll.user32.SetProcessDPIAware()
    root = tk.Tk()
    root.title("Host  /  LVGL")
    root.configure(bg="#10151c")
    root.resizable(False, False)
    display = Display()
    scale = min(args.scale, max(1, (root.winfo_screenheight() - 150) // SIZE))
    screen = tk.Label(root, bg="#10151c", borderwidth=0, highlightthickness=0)
    screen.pack(padx=16, pady=14)
    bar = tk.Frame(root, bg="#10151c")
    bar.pack(pady=(0, 14))

    for key, delta in (("Left", -1), ("Right", 1), ("space", 0)):
        root.bind("<" + key + ">", lambda event, d=delta: display.lib.preview_key(d))

    def paint():
        frame = display.frame
        if scale != 1:
            frame = frame.resize((SIZE * scale,) * 2, Image.Resampling.NEAREST)
        screen.photo = ImageTk.PhotoImage(frame)
        screen.config(image=screen.photo)

    def zoom(value):
        nonlocal scale
        scale = value
        for n, button in enumerate(buttons, 1):
            button.config(fg="#54aeff" if n == value else "#cedae4")
        paint()

    def capture(event=None):
        path = display.save(datetime.now().strftime("%Y%m%d-%H%M%S-%f"), ".png")
        root.title("Saved  /  " + path.name)

    def control(text, command):
        button = tk.Button(bar, text=text, command=command, bg="#192a3f", fg="#cedae4",
                           activebackground="#223953", activeforeground="white",
                           relief="flat", padx=12, pady=5, font=("Segoe UI", 10))
        button.pack(side="left", padx=3)
        return button

    buttons = [control(f"{n}×", lambda n=n: zoom(n)) for n in range(1, 4)]
    control("No Wi-Fi", lambda: display.lib.preview_set_ip(b""))
    control("Wi-Fi", lambda: display.lib.preview_set_ip(b"192.168.1.34"))
    control("USB", lambda: display.lib.preview_open_usb())
    control("PNG  ·  F12", capture)
    control("Folder", lambda: os.startfile(str(SHOTS)))
    SHOTS.mkdir(parents=True, exist_ok=True)
    zoom(scale)
    for n in range(1, 4):
        root.bind(str(n), lambda e, n=n: zoom(n))
    root.bind("<F12>", capture)
    root.bind("<Escape>", lambda e: root.destroy())
    down = False

    def pointer(event, pressed):
        nonlocal down
        x, y = event.x // scale, event.y // scale
        if not down and (x - 180) ** 2 + (y - 180) ** 2 > 180 ** 2:
            return
        down = pressed
        display.lib.preview_pointer(max(0, min(359, x)), max(0, min(359, y)), int(pressed))

    def wheel(event):
        if not down:
            pointer(event, False)
            display.lib.preview_scroll(-int(event.delta * 0.6))

    screen.bind("<ButtonPress-1>", lambda e: pointer(e, True))
    screen.bind("<B1-Motion>", lambda e: pointer(e, down))
    screen.bind("<ButtonRelease-1>", lambda e: pointer(e, False))
    screen.bind("<MouseWheel>", wheel)
    last = time.monotonic()
    original = changes()
    result = 0

    def tick():
        nonlocal last
        now = time.monotonic()
        if display.step(min(200, round((now - last) * 1000))):
            paint()
        last = now
        if display.lib.preview_done():
            root.destroy()
        else:
            root.after(10, tick)

    def watch():
        nonlocal result
        if original != changes():
            result = RELOAD + scale
            root.destroy()
        else:
            root.after(400, watch)

    if not args.no_watch:
        root.after(400, watch)
    tick()
    root.mainloop()
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scale", type=int, choices=[1, 2, 3], default=2)
    parser.add_argument("--no-watch", action="store_true")
    parser.add_argument("--window", action="store_true")
    args = parser.parse_args()
    os.chdir(ROOT)
    if args.window:
        return window(args)
    while True:
        before = changes()
        try:
            subprocess.check_call([sys.executable, "-B", str(HERE / "build.py")])
        except subprocess.CalledProcessError:
            if args.no_watch:
                return 1
            print("Build failed. Waiting for edits (Ctrl+C to stop)...", flush=True)
            while before == changes():
                time.sleep(0.5)
            continue
        # A child process releases the loaded DLL before the next link on Windows.
        command = [sys.executable, "-B", __file__, "--window", "--scale", str(args.scale)]
        if args.no_watch:
            command.append("--no-watch")
        code = subprocess.call(command)
        if code - RELOAD not in (1, 2, 3):
            return code
        args.scale = code - RELOAD


if __name__ == "__main__":
    sys.exit(main())