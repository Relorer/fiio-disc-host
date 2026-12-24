r"""Compares the C QR encoder (app/src/qr.c) against the python-qrcode
reference implementation, error correction level M, byte mode.

For every test text it compares
  * the selected version,
  * the interleaved codeword stream (captured from the reference by spying
    on QRCode.map_data),
  * the selected mask pattern,
  * the final module matrix.

Usage (Windows, with MSYS2 gcc and `pip install qrcode`):
    C:\msys64\ucrt64\bin\gcc.exe -O2 -Wall -Wextra -Werror -DQR_TEST_HOOKS -I app/src scripts/tests/test_qr.c app/src/qr.c -o build/test_qr.exe
    python scripts/tests/compare_qr.py build/test_qr.exe
"""
import subprocess
import sys
from pathlib import Path

import qrcode
import qrcode.main
from qrcode.constants import ERROR_CORRECT_M

ROOT = Path(__file__).resolve().parents[2]

# Spy on the reference codeword stream.
CAPTURED = {}
_ORIG_MAP_DATA = qrcode.main.QRCode.map_data


def _spy_map_data(self, data, mask_pattern):
    CAPTURED["codewords"] = [int(b) for b in data]
    CAPTURED["mask"] = int(mask_pattern)
    return _ORIG_MAP_DATA(self, data, mask_pattern)


qrcode.main.QRCode.map_data = _spy_map_data


def reference(text):
    # optimize=0 keeps a single byte-mode segment; the library's default
    # segmentation would mix modes for URLs and encode a different stream.
    code = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=1, border=4)
    code.add_data(text, optimize=0)
    code.make(fit=True)
    CAPTURED.clear()
    # best_mask_pattern() re-runs makeImpl for every mask; recapture with the
    # winning mask by forcing it once more.
    mask = code.best_mask_pattern()
    code2 = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=1, border=4,
                          mask_pattern=mask)
    code2.add_data(text, optimize=0)
    code2.make(fit=True)
    codewords = list(CAPTURED["codewords"])
    # best_mask_pattern() re-renders for every mask and leaves the library
    # holding the mask-7 matrix, so take the rendered matrix from the forced
    # re-run (code2) instead.
    full = code2.get_matrix()
    border = code2.border
    size = len(full) - 2 * border
    matrix = [[bool(full[y + border][x + border]) for x in range(size)] for y in range(size)]
    return {"version": code.version, "mask": mask, "codewords": codewords,
            "size": size, "matrix": matrix}


def parse_output(data):
    results = []
    lines = data.splitlines()
    i = 0
    while i < len(lines):
        header = lines[i].split()
        i += 1
        if not header:
            continue
        if header[0] == "FAIL":
            results.append(None)
        elif header[0] == "V":
            version, mask = int(header[1]), int(header[2])
            codewords = []
            if lines[i].startswith("C"):
                codewords = [int(tok, 16) for tok in lines[i].split()[1:]]
                i += 1
            size = int(lines[i].split()[1])
            i += 1
            matrix = [[c == "#" for c in row] for row in lines[i:i + size]]
            i += size
            results.append({"version": version, "mask": mask, "codewords": codewords,
                            "size": size, "matrix": matrix})
    return results


def main():
    harness = sys.argv[1] if len(sys.argv) > 1 else str(ROOT / "build/test_qr.exe")

    base = "http://192.168.100.99:8080"
    texts = [
        base,
        "http://10.0.0.1:21",
        "http://192.168.1.34/files/",
        "x" * 14,   # v1-M capacity
        "x" * 15,   # v2
        "x" * 26,   # v2 capacity
        "x" * 27,   # v3
        "x" * 42,   # v3 capacity
        "x" * 62,   # v4 capacity
        "x" * 84,   # v5 capacity
        "x" * 106,  # v6 capacity
        "x" * 122,  # v7 capacity
        "x" * 152,  # v8 capacity
        "x" * 180,  # v9 capacity
        "x" * 213,  # v10 capacity
        "http://fiio-disc.example.local:8080/share/Music/track%2001.flac",
    ]
    proc = subprocess.run([harness], input=("\n".join(texts) + "\n").encode(),
                          capture_output=True)
    results = parse_output(proc.stdout.decode())
    if len(results) != len(texts):
        print("FAIL: harness output does not match the input list")
        return 1

    failures = 0
    for text, mine in zip(texts, results):
        if mine is None:
            print(f"FAIL len={len(text)}: encoder refused the text")
            failures += 1
            continue
        ref = reference(text)
        problems = []
        if mine["version"] != ref["version"]:
            problems.append(f"version {mine['version']} != {ref['version']}")
        if mine["codewords"] != ref["codewords"]:
            first = next((i for i, (a, b) in enumerate(zip(mine["codewords"], ref["codewords"]))
                          if a != b), min(len(mine["codewords"]), len(ref["codewords"])))
            problems.append(
                f"codewords differ at #{first}: mine={mine['codewords'][first]:02x} "
                f"ref={ref['codewords'][first]:02x} (len {len(mine['codewords'])}/{len(ref['codewords'])})")
        if mine["mask"] != ref["mask"]:
            problems.append(f"mask {mine['mask']} != {ref['mask']}")
        diff = sum(1 for y in range(ref["size"]) for x in range(ref["size"])
                   if mine["matrix"][y][x] != ref["matrix"][y][x]) if mine["size"] == ref["size"] else -1
        if diff:
            problems.append(f"{diff} modules differ")
        if problems:
            print(f"FAIL len={len(text):3d} v{ref['version']:2d}: " + "; ".join(problems))
            failures += 1
        else:
            print(f"OK   len={len(text):3d} v{ref['version']:2d} mask={ref['mask']} "
                  f"codewords={len(ref['codewords'])}")

    print("FAILURES:", failures)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())