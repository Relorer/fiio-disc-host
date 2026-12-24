r"""Diagnostic: for each test text, find which python-qrcode mask_pattern
matches the C encoder's matrix (if any). Confirms whether differences are
pure mask selection (both valid QRs) or real encoding bugs."""
import subprocess
import sys

import qrcode
from qrcode.constants import ERROR_CORRECT_M

ROOT = __file__.rsplit("\\", 1)[0].rsplit("/", 1)[0]


def ref_matrix(text, mask):
    code = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=1, border=4,
                         mask_pattern=mask)
    code.add_data(text)
    code.make(fit=True)
    full = code.get_matrix()
    border = code.border
    size = len(full) - 2 * border
    return size, [[bool(full[y + border][x + border]) for x in range(size)]
                  for y in range(size)]


def auto_matrix(text):
    code = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=1, border=4)
    code.add_data(text)
    code.make(fit=True)
    full = code.get_matrix()
    border = code.border
    size = len(full) - 2 * border
    return size, [[bool(full[y + border][x + border]) for x in range(size)]
                  for y in range(size)], code.best_mask_pattern


def parse(data):
    results, lines, i = [], data.splitlines(), 0
    while i < len(lines):
        header = lines[i].split("\t")
        i += 1
        if header[0] == "OK":
            size = int(header[1])
            matrix = [[c == "#" for c in line] for line in lines[i:i + size]]
            i += size
            results.append((header[2], size, matrix))
    return results


def main():
    harness = sys.argv[1]
    texts = [
        "http://192.168.100.99:8080",
        "http://10.0.0.1:21",
        "http://192.168.1.34/files/",
        "x" * 14, "x" * 15, "x" * 26, "x" * 27, "x" * 42, "x" * 62,
        "x" * 84, "x" * 106, "x" * 122, "x" * 152, "x" * 180, "x" * 213,
    ]
    proc = subprocess.run([harness], input=("\n".join(texts) + "\n").encode(),
                          capture_output=True)
    mine = {t: (s, m) for t, s, m in parse(proc.stdout.decode())}
    for text in texts:
        size, matrix, auto_mask = auto_matrix(text)
        msize, mmatrix = mine[text]
        matches = []
        for mask in range(8):
            _, rmatrix = ref_matrix(text, mask)
            if rmatrix == mmatrix:
                matches.append(mask)
        exact = (size == msize)
        print(f"len={len(text):3d} v{(size-17)//4:2d} auto_mask={auto_mask} "
              f"mine_matches_masks={matches} size_ok={exact}")


if __name__ == "__main__":
    main()