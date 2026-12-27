"""Package the isolated soft-float MIPS torrent worker and its dependency notices."""
import os
from pathlib import Path
import struct
import subprocess
import sys

package = Path(sys.argv[1]).resolve()
os.chdir(Path(__file__).parent)
target = package / "transfer"
env = dict(os.environ, GOOS="linux", GOARCH="mipsle", GOMIPS="softfloat", CGO_ENABLED="0")
subprocess.run(["go", "build", "-tags", "noboltdb", "-ldflags", "-s -w", "-o", target, "."],
               env=env, check=True)
# The firmware expects EF_MIPS_NAN2008. Go emits legacy ELF flags even
# for a static soft-float executable with no hardware FP instructions.
with target.open("r+b") as output:
    header = output.read(52)
    if header[:6] != b"\x7fELF\x01\x01" or header[18:20] != b"\x08\x00":
        raise ValueError("expected MIPS ELF32 little endian")
    output.seek(36)
    output.write(struct.pack("<I", struct.unpack_from("<I", header, 36)[0] | 0x400))

modules = subprocess.check_output(
    ["go", "list", "-tags", "noboltdb", "-deps", "-f",
     "{{with .Module}}{{.Path}} {{.Version}} {{.Dir}}{{end}}", "."], env=env, text=True)
licenses = package / "licenses"
licenses.mkdir(exist_ok=True)
with (licenses / "transfer.txt").open("w", encoding="utf-8") as out:
    goroot = subprocess.check_output(["go", "env", "GOROOT"], text=True).strip()
    print((Path(goroot) / "LICENSE").read_text(encoding="utf-8"), file=out)
    for line in sorted(set(modules.splitlines())):
        if not line or line.startswith("fiio/transfer "):
            continue
        name, version, folder = line.split(" ", 2)
        print(f"\n{name} {version} https://pkg.go.dev/{name}@{version}", file=out)
        for file in sorted(Path(folder).iterdir()):
            if file.is_file() and file.name.lower().startswith(("license", "copying", "notice")):
                print(file.read_text(encoding="utf-8", errors="replace"), file=out)
