"""Converts app/icon.svg to app/icon.png.

Renders the SVG with headless Edge (full SVG filter support) at 4x device
scale and downsamples to 160x160 with Lanczos, matching the pixel size and
smoothness of the podcasts app icon.png.

Usage:  python scripts/make_icon.py   (Windows, Edge required)
"""
import subprocess
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SVG = ROOT / "app/icon.svg"
PNG = ROOT / "app/icon.png"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
SIZE = 160
SCALE = 4

TMP = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "build/icon-render.png"
TMP.parent.mkdir(parents=True, exist_ok=True)

if not EDGE.exists():
    raise SystemExit(f"Edge not found at {EDGE}")

subprocess.check_call([
    str(EDGE), "--headless=new", "--disable-gpu", "--no-first-run",
    "--hide-scrollbars", "--default-background-color=00000000",
    f"--force-device-scale-factor={SCALE}",
    f"--window-size={SIZE},{SIZE}",
    f"--screenshot={TMP}",
    SVG.as_uri(),
])

img = Image.open(TMP).convert("RGBA")
if img.size != (SIZE * SCALE, SIZE * SCALE):
    img = img.resize((SIZE * SCALE, SIZE * SCALE), Image.LANCZOS)
img = img.resize((SIZE, SIZE), Image.LANCZOS)
img.save(PNG)
TMP.unlink(missing_ok=True)
print("wrote", PNG, img.size)