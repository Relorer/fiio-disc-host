"""Build a temporary overlay for an already installed Disc Host."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
helper = (root / "app/src/disc-demo.sh").read_text(encoding="utf-8")
probe = (root / "scripts/usb-probe.sh").read_text(encoding="utf-8")
start = "\nwifi_start\n"
cleanup = "\ncleanup() {\n"
if helper.count(start) != 1 or helper.count(cleanup) != 1:
    raise RuntimeError("Review Wi-Fi helper integration points")
patched = helper.replace(start, f"\n{probe}\nusb_pid=$!\n{start}")
patched = patched.replace(cleanup, cleanup + '    stop_child "$usb_pid"\n')
out = root / "build/usb-check"
out.mkdir(parents=True, exist_ok=True)
for name, data in [("diagnostic", patched), ("original", helper)]:
    dest = out / name / "apps/fiio-disc-host/disc-demo.sh"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data.encode("utf-8"))
with ZipFile(out / "usb-check-v3.zip", "w", ZIP_DEFLATED) as archive:
    for name in ("diagnostic", "original"):
        path = Path(name) / "apps/fiio-disc-host/disc-demo.sh"
        archive.write(out / path, path.as_posix())
    archive.write(root / "docs/usb-check.md", "README.md")
