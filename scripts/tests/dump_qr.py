"""Side-by-side dump: my matrix vs python-qrcode reference (trimmed).
Uses the QR_TEST_HOOKS harness output (V/C/M lines)."""
import subprocess
import sys

import qrcode
from qrcode.constants import ERROR_CORRECT_M

text = sys.argv[1] if len(sys.argv) > 1 else "x" * 14
harness = sys.argv[2] if len(sys.argv) > 2 else "build/test_qr.exe"

code = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=1, border=4)
code.add_data(text, optimize=0)
code.make(fit=True)
ref_mask = code.best_mask_pattern()
# best_mask_pattern() leaves the mask-7 rendering in the library; re-render
# with the winning mask before reading the matrix.
code2 = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=1, border=4,
                      mask_pattern=ref_mask)
code2.add_data(text, optimize=0)
code2.make(fit=True)
full = code2.get_matrix()
b = code2.border
n = len(full) - 2 * b
ref = [[bool(full[y + b][x + b]) for x in range(n)] for y in range(n)]

out = subprocess.run([harness], input=text.encode() + b"\n",
                     capture_output=True).stdout.decode()
lines = out.splitlines()
ver, mask = int(lines[0].split()[1]), int(lines[0].split()[2])
size = int(lines[2].split()[1])
mine = [[c == "#" for c in line] for line in lines[3:3 + size]]

print(f"text={text!r} version mine={ver} ref={code.version} "
      f"mask mine={mask} ref={ref_mask}")
print("  mine                                ref")
diff_rows = 0
for y in range(max(size, n)):
    left = "".join("#" if (y < size and mine[y][x]) else "." for x in range(size))
    right = "".join("#" if (y < n and ref[y][x]) else "." for x in range(n))
    mark = " " if left == right else "<"
    diff_rows += mark == "<"
    print(f"{y:2d} {left}  {right} {mark}")
print("differing rows:", diff_rows)