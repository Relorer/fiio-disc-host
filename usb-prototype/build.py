"""Run from repository root with ziglang 0.13 installed under build/usb-tools."""
from pathlib import Path
import shutil, subprocess, zipfile, struct
src = Path("usb-prototype")
out = Path("build/usb-proto")
tools = Path("build/usb-tools/ziglang")
zig = tools/"zig.exe"
sdk = Path("sdk/toolchain/usr/mipsel-linux-gnu")
(out/"gnu").mkdir(exist_ok=True, parents=True)
shutil.copy("scripts/stubs-o32_hard_2008.h",out/"gnu")
objs = []
for path in [src/"receiver.c",Path("app/compat/v273/entry.S"),Path("app/compat/v273/init.c")]:
    obj = out/(path.stem+".o")
    subprocess.run([zig,"clang","-target","mipsel-linux-gnu","-march=mips32r2","-mnan=2008",
        "-Os","-Wall","-Werror","-fPIC","-I"+str(out),"-isystem",tools/"lib/include",
        "-isystem",sdk/"include","-c",path,"-o",obj],check=True)
    objs.append(obj)
exe = out/"disc-usb"
subprocess.run([zig,"ld.lld","-m","elf32ltsmip","-e","disc_entry","-s",
    "--dynamic-linker=/lib/ld-linux-mipsn8.so.1","-o",exe,*objs,sdk/"lib/libc-2.28.so"],check=True)
data = exe.read_bytes()
assert struct.unpack_from("<I",data,36)[0] & 0x400 and b"libc.so.6" in data

original = Path("app/src/disc-demo.sh").read_text(encoding="utf-8")
launch = (src/"launch.sh").read_text(encoding="utf-8")
assert original.count("\nwifi_start\n") == original.count("\ncleanup() {\n") == 1
with zipfile.ZipFile(out/"Disc-Host-USB-Lab.zip","w",zipfile.ZIP_DEFLATED) as z:
    for mode in ("webusb","serial"):
        helper = original.replace("\nwifi_start\n","\n"+launch.replace("@MODE@",mode)+"\nwifi_start\n")
        helper = helper.replace("\ncleanup() {\n",'\ncleanup() {\n    stop_child "$usb_pid"\n')
        folder = out/mode
        folder.mkdir(exist_ok=True)
        (folder/"disc-demo.sh").write_bytes(helper.encode())
        z.writestr(mode+"/disc-demo.sh",helper)
        z.write(exe,mode+"/disc-usb")
    z.writestr("restore/disc-demo.sh",original)
    z.write(src/"transfer.html","transfer.html")
    z.write(src/"README.md","README.md")
