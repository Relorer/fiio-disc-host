#!/usr/bin/env bash
# Host harness: exercise the real update backend's install path against GitHub
# on ext4 - download, SHA-256 verify, chmod, backup and rename of the binary,
# plus the release's web bundle: download, verify, unpack and folder swap.
set -eu
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

tmp=$(mktemp -d)
SERVER_PID=""
cleanup() {
    if [ -n "${SERVER_PID:-}" ]; then
        kill "$SERVER_PID" 2>/dev/null || true
        wait "$SERVER_PID" 2>/dev/null || true
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT
cp app/src/{app.h,json_util.h,updates_backend.c,updates_backend.h,localization.h,localization_strings.inc} "$tmp/"
cp app/src/{web_bundle.c,web_bundle.h,models_bundle.c,models_bundle.h,thread_label.h,power_manager.h} "$tmp/"
sed "s|/tmp/sdcard|$tmp/card|;s/^#define APP_VERSION .*/#define APP_VERSION \"0.0.0\"/" \
    "$tmp/app.h" > "$tmp/app.h.new"
mv "$tmp/app.h.new" "$tmp/app.h"
target="$tmp/card/apps/fiio-disc-host/fiio-disc-host"
web="$tmp/card/apps/fiio-disc-host/web"
icon="$tmp/card/apps/fiio-disc-host/icon.png"
mkdir -p "$(dirname "$target")" "$web"
echo original > "$target"
echo before-update > "$web/keep.txt"
printf 'the icon that came off the zip\n' > "$icon"
BIN="$tmp/test"
gcc -O2 -g -Wall -Wextra -I "$tmp" -I "$ROOT_DIR/app/src" -DUPDATES_HAVE_CURL \
    -x c - "app/src/json_util.c" "$tmp/updates_backend.c" "$tmp/web_bundle.c" \
    "$tmp/models_bundle.c" -o "$BIN" -lcurl -pthread -ldl <<'CEOF'
#include "updates_backend.h"
#include <stdio.h>
#include <unistd.h>

static void wait_idle(void)
{
    for (int i = 0; i < 240 && updates_backend()->busy; ++i)
        usleep(250 * 1000);
}

int main(void)
{
    updates_backend_check();
    wait_idle();
    const updates_t *u = updates_backend();
    printf("check: busy=%d status=%s count=%d\n", u->busy,
           u->status ? u->status : "(null)", u->count);
    int pick = -1;
    for (int i = 0; i < u->count; ++i)
        if (u->items[i].available) {
            pick = i;
            break;
        }
    if (pick < 0) {
        printf("no available release\n");
        return 1;
    }
    printf("release: %s binary=%u web=%u\n", u->items[pick].tag,
           u->items[pick].size, u->items[pick].web_size);
    updates_backend_install(pick);
    wait_idle();
    u = updates_backend();
    printf("install: installed=%d status=%s\n", u->installed,
           u->status ? u->status : "(null)");
    return u->installed ? 0 : 2;
}
CEOF
report="$tmp/report.txt"
"$BIN" > "$report"
cat "$report"
test -x "$target"
test "$(cat "$target.bak")" = original
test ! -e "$target.part"
test ! -e "$tmp/card/apps/fiio-disc-host/web-bundle.tar.part"
# The web folder the update installed: the release's own shell, and nothing
# left of the previous folder beyond the backup the update prunes on success.
test -s "$web/index.html"
grep -q 'type="module"' "$web/index.html"
test ! -e "$web/keep.txt"
test ! -e "$web.old"
test ! -e "$web.new"
# The new app applies its icon after restart. The installer leaves artwork
# on the card alone, including when a legacy release lists a PNG asset.
test ! -e "$icon.part"
test "$(cat "$icon")" = 'the icon that came off the zip'
echo "update harness: binary and web bundle installed"

# ------------------------------------------------------------------
# Wave model package download: success, truncation, extra bytes,
# low card space, wrong digest and slow-link timeout. The live
# installed tree (v1) must never be touched and every refusal must
# remove the private .part from the card.
# ------------------------------------------------------------------
fixtures="$tmp/fixtures"
mkdir -p "$fixtures"
python3 - "$fixtures" <<'PY'
import hashlib
import os
import sys

out = sys.argv[1]
ok = bytes((i * 37 + 11) & 0xff for i in range(50000))
wrong = bytearray(ok)
wrong[-1] ^= 1
good_digest = "sha256:" + hashlib.sha256(ok).hexdigest()
wrong_digest = "sha256:" + hashlib.sha256(wrong).hexdigest()
with open(os.path.join(out, "ok.tar"), "wb") as handle:
    handle.write(ok)
with open(os.path.join(out, "meta"), "w") as handle:
    handle.write("%d\n%s\n%s\n" % (len(ok), good_digest, wrong_digest))
PY
size=$(sed -n '1p' "$fixtures/meta")
digest=$(sed -n '2p' "$fixtures/meta")
wrong_digest=$(sed -n '3p' "$fixtures/meta")

# ------------------------------------------------------------------
# Safe model package unpack: a real package-shaped ustar with a file
# over 4 MiB plus negative archives (path escape, links, special
# entries, duplicates, corrupt/truncated records, wrong manifest).
# ------------------------------------------------------------------
python3 - "$fixtures/pkg" <<'PY'
import copy
import hashlib
import json
import os
import sys

sys.path.insert(0, os.path.join(os.getcwd(), "scripts", "ci"))
sys.path.insert(0, os.path.join(os.getcwd(), "scripts", "tests"))
import package_wave_models
import test_wave_models_package as twm

out = sys.argv[1]
os.makedirs(out, exist_ok=True)

# Good fixture: the real release packer writes a full-profile package whose
# MMS weights file is >4 MiB (the device's web cap must not apply to models).
manifest, files = twm.base_fixture()
big_rel = "weights/Xenova/mms-lid-126/onnx/model_quantized.onnx"
big = (bytes(range(256)) * ((5 * 1024 * 1024) // 256 + 2))[: 5 * 1024 * 1024 + 123]
files[big_rel] = big
for model in manifest["models"]:
    if model["id"] == "mms-lid":
        model["files"] = [
            twm.file_entry(big_rel, big) if entry["path"] == big_rel else entry
            for entry in model["files"]
        ]
source = twm.make_fixture(
    os.path.join(out, "src"), name="wave-classifiers/v1", manifest=manifest, files=files
)
package = package_wave_models.verify_package(source, "full")
good = os.path.join(out, "good.tar")
package_wave_models.write_tar(good, package)
with open(good, "rb") as handle:
    good_bytes = handle.read()
with open(os.path.join(out, "good.meta"), "w") as handle:
    handle.write(
        "%d\nsha256:%s\n" % (len(good_bytes), hashlib.sha256(good_bytes).hexdigest())
    )


def header(name, typ=b"0", size=0, prefix=b"", linkname=b""):
    record = bytearray(512)
    nb = name.encode() if isinstance(name, str) else name
    pb = prefix.encode() if isinstance(prefix, str) else prefix
    lb = linkname.encode() if isinstance(linkname, str) else linkname
    record[0 : min(100, len(nb))] = nb[:100]
    record[100:108] = ("%07o\0" % 0o644).encode()
    record[108:116] = ("%07o\0" % 0).encode()
    record[116:124] = ("%07o\0" % 0).encode()
    record[124:136] = ("%011o\0" % size).encode()
    record[136:148] = ("%011o\0" % 0).encode()
    record[148:156] = b"        "
    record[156:157] = typ
    record[157 : 157 + min(100, len(lb))] = lb[:100]
    record[257:265] = b"ustar\x0000"
    if pb:
        record[345 : 345 + min(155, len(pb))] = pb[:155]
    total = sum(record)
    record[148:156] = ("%06o\0 " % total).encode()
    return bytes(record)


def pad(data):
    return data + b"\0" * ((512 - len(data) % 512) % 512)


def entry_bytes(name, typ=b"0", data=b"", size=None, prefix=b"", linkname=b"", pad_data=True):
    declared = len(data) if size is None else size
    out_bytes = header(name, typ, declared, prefix, linkname)
    if data:
        out_bytes += pad(data) if pad_data else data
    return out_bytes


def raw_tar(name, chunks, end=b"\0" * 1024):
    with open(os.path.join(out, name + ".tar"), "wb") as handle:
        for chunk in chunks:
            handle.write(chunk)
        handle.write(end)


raw_tar("traversal", [entry_bytes("../escape.txt", data=b"x")])
raw_tar("traversal_inside", [entry_bytes("wave-classifiers/v1/../../escape.txt", data=b"x")])
raw_tar("absolute", [entry_bytes("/tmp/escape.txt", data=b"x")])
raw_tar("backslash", [entry_bytes("wave-classifiers/v1\\evil", data=b"x")])
raw_tar("outside_root", [entry_bytes("wave-classifiers/v2/", b"5")])
raw_tar("root_as_file", [entry_bytes("wave-classifiers/v1", b"0")])
raw_tar("symlink", [entry_bytes("wave-classifiers/v1/weights/link.onnx", b"2", linkname=b"manifest.json")])
raw_tar("hardlink", [entry_bytes("wave-classifiers/v1/weights/link.onnx", b"1", linkname=b"wave-classifiers/v1/manifest.json")])
raw_tar("device", [entry_bytes("wave-classifiers/v1/weights/dev", b"3")])
raw_tar("fifo", [entry_bytes("wave-classifiers/v1/weights/fifo", b"6")])
raw_tar("pax_header", [entry_bytes("wave-classifiers/v1/pax", b"x")])
raw_tar(
    "duplicate_file",
    [
        entry_bytes("wave-classifiers/v1/manifest.json", data=b""),
        entry_bytes("wave-classifiers/v1/manifest.json", data=b""),
    ],
)
raw_tar(
    "duplicate_dir",
    [
        entry_bytes("wave-classifiers/v1/", b"5"),
        entry_bytes("wave-classifiers/v1/", b"5"),
    ],
)
raw_tar("truncated_payload", [entry_bytes("wave-classifiers/v1/manifest.json", data=b"abcd", size=10, pad_data=False)], end=b"")
raw_tar("no_end_marker", [entry_bytes("wave-classifiers/", b"5")], end=b"")
raw_tar("cut_end_marker", [entry_bytes("wave-classifiers/", b"5")], end=b"\0" * 512)
raw_tar(
    "data_after_end",
    [entry_bytes("wave-classifiers/", b"5")],
    end=b"\0" * 1024 + b"X" * 512,
)
raw_tar(
    "partial_after_end",
    [entry_bytes("wave-classifiers/", b"5")],
    end=b"\0" * 1024 + b"\0" * 10,
)
raw_tar(
    "oversized_file",
    [header("wave-classifiers/v1/weights/big.onnx", b"0", 1024 * 1024 * 1024 + 1)],
)
raw_tar(
    "too_deep",
    [entry_bytes("wave-classifiers/v1/weights/a/b/c/d/e/file.onnx", data=b"x")],
)
raw_tar(
    "entry_flood",
    [entry_bytes("wave-classifiers/v1/d%02d" % i, b"5") for i in range(65)],
)
raw_tar("garbage", [b"not a tar archive at all" + b"\0" * 491])
raw_tar("empty", [], end=b"")
raw_tar("short_archive", [b"x" * 100], end=b"")
raw_tar(
    "partial_header",
    [entry_bytes("wave-classifiers/", b"5"), b"x" * 100],
    end=b"",
)
raw_tar(
    "prefix_dotdot",
    [entry_bytes("escape.txt", data=b"x", prefix=b"wave-classifiers/v1/..")],
)
raw_tar(
    "prefix_absolute",
    [entry_bytes("escape.txt", data=b"x", prefix=b"/tmp")],
)
raw_tar(
    "prefix_outside",
    [entry_bytes("escape.txt", data=b"x", prefix=b"wave-classifiers/v2")],
)
raw_tar(
    "folder_data",
    [entry_bytes("wave-classifiers/v1/extra/", b"5", size=1, data=b"x")],
)


def package_entries(pkg, extra_dirs=(), skip_dirs=()):
    entries = []
    for name in package_wave_models.tar_dir_names(pkg["files"]):
        if name not in skip_dirs:
            entries.append((name, b"5", b""))
    for name in extra_dirs:
        entries.append((name, b"5", b""))
    for rel in sorted(pkg["files"]):
        item = pkg["files"][rel]
        with open(item["source"], "rb") as handle:
            data = handle.read()
        entries.append((package_wave_models.ROOT + "/" + rel, b"0", data))
    return entries


def write_entry_tar(filename, entries, prefix_split=False, end=b"\0" * 1024):
    with open(os.path.join(out, filename), "wb") as handle:
        for name, typ, data in entries:
            if prefix_split and name != "wave-classifiers":
                if name == "wave-classifiers/v1":
                    prefix, base = b"wave-classifiers", b"v1"
                else:
                    prefix = package_wave_models.ROOT.encode()
                    base = name[len(package_wave_models.ROOT) + 1 :].encode()
            else:
                prefix, base = b"", name.encode()
            if typ == b"5":
                base = base.rstrip(b"/") + b"/"
            handle.write(header(base, typ, len(data), prefix=prefix))
            if data:
                handle.write(pad(data))
        handle.write(end)


write_entry_tar("prefixed.tar", package_entries(package), prefix_split=True)
write_entry_tar(
    "extra_folder.tar",
    package_entries(package, extra_dirs=("wave-classifiers/v1/extra",)),
)
write_entry_tar(
    "missing_folder.tar",
    package_entries(package, skip_dirs=("wave-classifiers/v1/licenses",)),
)
write_entry_tar(
    "declared_folder.tar",
    [
        (name, typ, data)
        if name != package_wave_models.ROOT + "/runtime/transformers.min.js"
        else (name, b"5", b"")
        for name, typ, data in package_entries(package)
    ],
)

# Two regular files whose declared sizes pass the per-file cap (1 GiB) and the
# octal limit but sum to more than the 1.25 GiB total cap. The first member is
# sparse so only its 256 MiB+1 bytes are actually read before the second
# member's header is refused.
with open(os.path.join(out, "total_too_big.tar"), "wb") as handle:
    first_size = 256 * 1024 * 1024 + 1
    second_size = 1024 * 1024 * 1024
    handle.write(header("wave-classifiers/v1/weights/a.bin", b"0", first_size))
    handle.seek(first_size, os.SEEK_CUR)
    handle.write(b"\0" * ((512 - first_size % 512) % 512))
    handle.write(header("wave-classifiers/v1/weights/b.bin", b"0", second_size))
    handle.write(b"\0" * 1024)

with open(good, "rb") as handle:
    good_bytes = handle.read()
corrupt = bytearray(good_bytes)
corrupt[5] ^= 0xFF
with open(os.path.join(out, "corrupt_header.tar"), "wb") as handle:
    handle.write(corrupt)


def write_variant(name, manifest_bytes=None, remove=(), add=None):
    pkg = copy.deepcopy(package)
    if manifest_bytes is not None:
        mpath = os.path.join(out, "manifest_%s.json" % name)
        with open(mpath, "wb") as handle:
            handle.write(manifest_bytes)
        pkg["files"]["manifest.json"] = {
            "source": mpath,
            "bytes": len(manifest_bytes),
            "sha256": hashlib.sha256(manifest_bytes).hexdigest(),
        }
    for rel in remove:
        pkg["files"].pop(rel, None)
    if add:
        for rel, data in add.items():
            apath = os.path.join(out, "extra_%s_%s" % (name, rel.replace("/", "_")))
            with open(apath, "wb") as handle:
                handle.write(data)
            pkg["files"][rel] = {
                "source": apath,
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
    package_wave_models.write_tar(os.path.join(out, name + ".tar"), pkg)


def manifest_variant(name, mutate):
    changed = copy.deepcopy(manifest)
    mutate(changed)
    write_variant(name, manifest_bytes=(json.dumps(changed, indent=2) + "\n").encode())


write_variant("missing_notice", remove=("licenses/NOTICE.txt",))
write_variant("missing_manifest", remove=("manifest.json",))
write_variant("missing_declared", remove=("runtime/transformers.min.js",))
write_variant("extra_file", add={"runtime/extra.js": b"extra\n"})
write_variant("bad_json", manifest_bytes=b"{not json")
write_variant(
    "trailing_junk",
    manifest_bytes=(json.dumps(manifest, indent=2) + "\n").encode()
    + b"trailing garbage\n",
)


def write_minimal_tar(name, manifest_bytes=None):
    minimal = {
        "files": {
            "manifest.json": {"source": os.path.join(out, "manifest_%s.json" % name)},
            "licenses/NOTICE.txt": {"source": os.path.join(out, "notice_%s.txt" % name)},
        }
    }
    with open(minimal["files"]["manifest.json"]["source"], "wb") as handle:
        handle.write(manifest_bytes)
    with open(minimal["files"]["licenses/NOTICE.txt"]["source"], "wb") as handle:
        handle.write(b"minimal notice\n")
    entries = [
        ("wave-classifiers", b"5", b""),
        ("wave-classifiers/v1", b"5", b""),
        ("wave-classifiers/v1/licenses", b"5", b""),
    ]
    for rel in sorted(minimal["files"]):
        with open(minimal["files"][rel]["source"], "rb") as handle:
            data = handle.read()
        entries.append((package_wave_models.ROOT + "/" + rel, b"0", data))
    write_entry_tar(name + ".tar", entries)


write_minimal_tar("minimal_bad_json", manifest_bytes=b"{not json")
manifest_variant("wrong_size", lambda m: m["runtime"]["files"][0].__setitem__("bytes", m["runtime"]["files"][0]["bytes"] + 1))
manifest_variant("bad_format", lambda m: m.__setitem__("format", "other"))
manifest_variant("bad_version", lambda m: m.__setitem__("version", 2))
manifest_variant("bad_profile", lambda m: m.__setitem__("profile", "lite"))
manifest_variant("bad_lid", lambda m: m.__setitem__("defaultLidAdapter", "voxlingua-lid"))
manifest_variant("bad_runtime", lambda m: m["runtime"].__setitem__("version", "3.5.1"))
manifest_variant("missing_model", lambda m: m["models"].pop(1))
manifest_variant("unsafe_declared", lambda m: m["models"][0]["files"][0].__setitem__("path", "../escape"))
manifest_variant("duplicate_declared", lambda m: m["runtime"]["files"].append(copy.deepcopy(m["runtime"]["files"][0])))
manifest_variant("bad_sha", lambda m: m["runtime"]["files"][0].__setitem__("sha256", "xyz"))
manifest_variant("bad_bytes", lambda m: m["runtime"]["files"][0].__setitem__("bytes", 0))
manifest_variant("noncommercial", lambda m: m["models"][1]["license"].pop("nonCommercial"))
write_variant("empty_notice", add={"licenses/NOTICE.txt": b""})
write_variant(
    "manifest_too_large",
    manifest_bytes=b'{"pad":"' + b"x" * (1024 * 1024) + b'"}\n',
)
write_variant("manifest_not_object", manifest_bytes=b"[]\n")
manifest_variant("empty_warnings", lambda m: m.__setitem__("warnings", []))
manifest_variant(
    "bad_warnings_type", lambda m: m.__setitem__("warnings", ["ok", 1])
)
manifest_variant(
    "bad_onnx_version",
    lambda m: m["runtime"]["onnx"].__setitem__("version", "1.0.0"),
)
manifest_variant(
    "bad_onnx_license",
    lambda m: m["runtime"]["onnx"].__setitem__("license", "Apache-2.0"),
)
manifest_variant("missing_runtime", lambda m: m.pop("runtime"))
manifest_variant(
    "missing_runtime_license", lambda m: m["runtime"].pop("license")
)
manifest_variant(
    "empty_runtime_files", lambda m: m["runtime"].__setitem__("files", [])
)
manifest_variant(
    "too_many_runtime_files",
    lambda m: m["runtime"].__setitem__(
        "files", [copy.deepcopy(m["runtime"]["files"][0]) for _ in range(65)]
    ),
)
manifest_variant(
    "nonobject_file_entry",
    lambda m: m["runtime"]["files"].append("not-an-object"),
)
manifest_variant(
    "notice_declared",
    lambda m: m["runtime"]["licenses"].append(
        {"path": "licenses/NOTICE.txt", "bytes": 10, "sha256": "0" * 64}
    ),
)
manifest_variant("empty_models", lambda m: m.__setitem__("models", []))
manifest_variant(
    "too_many_models",
    lambda m: m.__setitem__(
        "models", [copy.deepcopy(m["models"][0]) for _ in range(9)]
    ),
)
manifest_variant("model_not_object", lambda m: m["models"].append("not-an-object"))
manifest_variant("model_no_id", lambda m: m["models"][0].pop("id"))
manifest_variant(
    "duplicate_model",
    lambda m: m["models"].append(copy.deepcopy(m["models"][0])),
)
manifest_variant(
    "unknown_model", lambda m: m["models"][0].__setitem__("id", "unknown-model")
)
manifest_variant(
    "unsupported_model_runtime",
    lambda m: m["models"][0].__setitem__("runtime", "webgpu"),
)
manifest_variant(
    "incomplete_model", lambda m: m["models"][0].pop("repository")
)
manifest_variant(
    "missing_processor", lambda m: m["models"][0].pop("processorRepository")
)
manifest_variant(
    "missing_model_license", lambda m: m["models"][0].pop("license")
)
manifest_variant(
    "incomplete_license",
    lambda m: m["models"][0]["license"].pop("sourceUrl"),
)
manifest_variant(
    "onnx_without_labels",
    lambda m: m["models"][2].__setitem__(
        "files",
        [
            entry
            for entry in m["models"][2]["files"]
            if not entry["path"].endswith("/labels.json")
        ],
    ),
)
PY
good_size=$(sed -n '1p' "$fixtures/pkg/good.meta")
good_digest=$(sed -n '2p' "$fixtures/pkg/good.meta")

models="$tmp/card/apps/fiio-disc-host/models/wave-classifiers/v1"
mkdir -p "$models/runtime"
printf 'v1 manifest\n' > "$models/manifest.json"
printf 'v1 weights\n' > "$models/runtime/weights.onnx"

cat > "$tmp/models_server.py" <<'PY'
import http.server
import os
import socket
import socketserver
import sys
import time

root, port_file, installed_root = sys.argv[1], sys.argv[2], sys.argv[3]
ok = open(os.path.join(root, "ok.tar"), "rb").read()
good = open(os.path.join(root, "pkg", "good.tar"), "rb").read()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/ok.tar", "/good.tar"):
            body = ok if path == "/ok.tar" else good
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == "/cut.tar":
            self.send_response(200)
            self.send_header("Content-Length", str(len(ok)))
            self.end_headers()
            self.wfile.write(ok[: len(ok) // 2])
            self.wfile.flush()
            self.close_connection = True
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        elif path == "/extra.tar":
            # No Content-Length: curl streams to EOF and the write callback
            # must reject the bytes beyond the manifest size.
            self.send_response(200)
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(ok + b"EXTRA-BYTES")
            self.close_connection = True
        elif path == "/stall.tar":
            self.send_response(200)
            self.send_header("Content-Length", str(len(ok)))
            self.end_headers()
            self.wfile.write(ok[:1])
            self.wfile.flush()
            time.sleep(4.0)
            self.close_connection = True
        elif path.startswith("/models/"):
            # The installed package read back over HTTP at the same URL the
            # app's Host server exposes (/models/wave-classifiers/v1/...).
            base = os.path.realpath(installed_root)
            full = os.path.realpath(os.path.join(base, path[len("/models/"):]))
            if (full == base or not full.startswith(base + os.sep) or
                    not os.path.isfile(full)):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            with open(full, "rb") as handle:
                body = handle.read()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            if full.endswith(".json"):
                self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


server = Server(("127.0.0.1", 0), Handler)
with open(port_file, "w") as handle:
    handle.write(str(server.server_address[1]))
server.serve_forever()
PY
python3 "$tmp/models_server.py" "$fixtures" "$tmp/models_port" \
    "$tmp/card/apps/fiio-disc-host/models" > "$tmp/models_server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 100); do
    [ -s "$tmp/models_port" ] && break
    sleep 0.05
done
port=$(cat "$tmp/models_port")
test -n "$port"

MODEL_BIN="$tmp/models_test"
gcc -O2 -g -Wall -Wextra -Werror -I "$tmp" -I "$ROOT_DIR/app/src" \
    -DUPDATES_HAVE_CURL -DUPDATES_TEST_HOOKS -DAPP_UPDATE_MODELS_LOW_SPEED_TIME=1L \
    -x c - "app/src/json_util.c" "$tmp/web_bundle.c" "$tmp/models_bundle.c" \
    -o "$MODEL_BIN" -lcurl -pthread -ldl <<'CEOF'
#include "updates_backend.c"
#include "models_bundle.h"

#include <stdio.h>
#include <sys/wait.h>

#define V1_MANIFEST APP_TF_ROOT "/apps/fiio-disc-host/models/wave-classifiers/v1/manifest.json"
#define V1_WEIGHTS APP_TF_ROOT "/apps/fiio-disc-host/models/wave-classifiers/v1/runtime/weights.onnx"
#define MODELS_TEST_ROOT APP_TF_ROOT "/apps/fiio-disc-host/models"
#define MODELS_TEST_STAGE MODELS_TEST_ROOT ".new"
#define PACKAGE_BIG_FILE MODELS_TEST_STAGE \
    "/wave-classifiers/v1/weights/Xenova/mms-lid-126/onnx/model_quantized.onnx"
#define PACKAGE_BIG_SOURCE "pkg/src/wave-classifiers/v1/weights/Xenova/mms-lid-126/onnx/model_quantized.onnx"

static int failures;

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok)
        ++failures;
}

static bool path_exists(const char *path)
{
    return access(path, F_OK) == 0;
}

static bool file_is(const char *path, const char *want)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return false;
    char buffer[128];
    size_t n = fread(buffer, 1, sizeof(buffer) - 1, file);
    fclose(file);
    buffer[n] = '\0';
    return !strcmp(buffer, want);
}

static bool files_equal(const char *a, const char *b)
{
    FILE *fa = fopen(a, "rb");
    FILE *fb = fopen(b, "rb");
    if (!fa || !fb) {
        if (fa)
            fclose(fa);
        if (fb)
            fclose(fb);
        return false;
    }
    char ba[4096], bb[4096];
    bool same = true;
    for (;;) {
        size_t na = fread(ba, 1, sizeof(ba), fa);
        size_t nb = fread(bb, 1, sizeof(bb), fb);
        if (na != nb || memcmp(ba, bb, na) != 0) {
            same = false;
            break;
        }
        if (na == 0)
            break;
    }
    fclose(fa);
    fclose(fb);
    return same;
}

static bool v1_intact(void)
{
    return file_is(V1_MANIFEST, "v1 manifest\n") &&
           file_is(V1_WEIGHTS, "v1 weights\n");
}

static void seed_stale_part(void)
{
    mkdir(APP_UPDATE_MODELS_PRIVATE_DIR, 0755);
    FILE *file = fopen(APP_UPDATE_MODELS_PART, "wb");
    if (file) {
        fputs("stale", file);
        fclose(file);
    }
}

static void make_url(char *out, size_t out_size, const char *base, const char *path)
{
    snprintf(out, out_size, "%s/%s", base, path);
}

static bool unpack_package(const char *fixtures, const char *name, char *why,
                           size_t why_len)
{
    char path[512];
    snprintf(path, sizeof(path), "%s/pkg/%s", fixtures, name);
    FILE *file = fopen(path, "rb");
    if (!file) {
        snprintf(why, why_len, "missing fixture %s", path);
        return false;
    }
    bool ok = models_bundle_unpack(file, MODELS_TEST_ROOT, why, why_len);
    fclose(file);
    return ok;
}

static void package_tests(const char *fixtures)
{
    char why[256] = {0};
    char source[512];
    snprintf(source, sizeof(source), "%s/%s", fixtures, PACKAGE_BIG_SOURCE);

    /* A stale staging tree must be replaced, and the good package with a
     * >4 MiB weights member must be unpacked intact into a private folder. */
    mkdir(MODELS_TEST_STAGE, 0755);
    mkdir(MODELS_TEST_STAGE "/stale", 0755);
    FILE *stale = fopen(MODELS_TEST_STAGE "/stale/junk", "wb");
    if (stale) {
        fputs("stale", stale);
        fclose(stale);
    }
    bool ok = unpack_package(fixtures, "good.tar", why, sizeof(why));
    expect(ok, "good package with a >4 MiB file unpacked into staging");
    if (!ok)
        printf("       why: %s\n", why);
    expect(!path_exists(MODELS_TEST_STAGE "/stale"),
           "stale staging content replaced by the new package");
    expect(files_equal(PACKAGE_BIG_FILE, source),
           "the >4 MiB weights file matches the package source");
    struct stat stage_info;
    expect(stat(MODELS_TEST_STAGE, &stage_info) == 0 &&
               S_ISDIR(stage_info.st_mode) && !(stage_info.st_mode & 0077),
           "staging folder is private");
    expect(v1_intact(), "active v1 untouched after unpacking a good package");

    /* A package that spells every member as ustar prefix + name must resolve
     * to the same tree as the plain release archive. */
    ok = unpack_package(fixtures, "prefixed.tar", why, sizeof(why));
    expect(ok, "package with ustar prefix + name unpacked");
    if (!ok)
        printf("       why: %s\n", why);
    expect(files_equal(PACKAGE_BIG_FILE, source),
           "prefix + name package weights match the package source");
    expect(v1_intact(), "active v1 untouched after prefixed package");

    static const char *bad[] = {
        "traversal.tar", "traversal_inside.tar", "absolute.tar", "backslash.tar",
        "outside_root.tar", "root_as_file.tar", "symlink.tar", "hardlink.tar",
        "device.tar", "fifo.tar", "pax_header.tar", "duplicate_file.tar",
        "duplicate_dir.tar", "corrupt_header.tar", "truncated_payload.tar",
        "no_end_marker.tar", "cut_end_marker.tar", "data_after_end.tar",
        "partial_after_end.tar", "oversized_file.tar", "too_deep.tar",
        "entry_flood.tar", "garbage.tar", "empty.tar", "missing_notice.tar",
        "missing_manifest.tar", "missing_declared.tar", "extra_file.tar",
        "bad_json.tar", "minimal_bad_json.tar", "trailing_junk.tar",
        "declared_folder.tar", "wrong_size.tar", "bad_format.tar", "bad_version.tar",
        "bad_profile.tar", "bad_lid.tar", "bad_runtime.tar", "missing_model.tar",
        "unsafe_declared.tar", "duplicate_declared.tar", "bad_sha.tar",
        "bad_bytes.tar", "noncommercial.tar", "short_archive.tar",
        "partial_header.tar", "prefix_dotdot.tar", "prefix_absolute.tar",
        "prefix_outside.tar", "folder_data.tar", "extra_folder.tar",
        "missing_folder.tar", "total_too_big.tar", "manifest_too_large.tar",
        "empty_notice.tar", "empty_warnings.tar", "bad_warnings_type.tar",
        "bad_onnx_version.tar", "bad_onnx_license.tar", "manifest_not_object.tar",
        "missing_runtime.tar", "missing_runtime_license.tar",
        "empty_runtime_files.tar", "too_many_runtime_files.tar",
        "nonobject_file_entry.tar", "notice_declared.tar", "empty_models.tar",
        "too_many_models.tar", "model_not_object.tar", "model_no_id.tar",
        "duplicate_model.tar", "unknown_model.tar",
        "unsupported_model_runtime.tar", "incomplete_model.tar",
        "missing_processor.tar", "missing_model_license.tar",
        "incomplete_license.tar", "onnx_without_labels.tar",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        char what[128];
        snprintf(what, sizeof(what), "bad package %s refused without publication", bad[i]);
        ok = unpack_package(fixtures, bad[i], why, sizeof(why));
        expect(!ok, what);
        printf("       why: %s\n", why);
        if (ok)
            printf("       unexpectedly accepted %s\n", bad[i]);
        snprintf(what, sizeof(what), "%s leaves no staging folder", bad[i]);
        expect(!path_exists(MODELS_TEST_STAGE), what);
        snprintf(what, sizeof(what), "%s leaves active v1 untouched", bad[i]);
        expect(v1_intact(), what);
    }
    static const struct {
        const char *name;
        const char *reason;
    } refusals[] = {
        {"bad_json.tar", "manifest.json is not valid JSON"},
        {"minimal_bad_json.tar", "manifest.json is not valid JSON"},
        {"trailing_junk.tar", "manifest.json is not valid JSON"},
        {"declared_folder.tar", "runtime/transformers.min.js must be a regular file"},
    };
    for (size_t i = 0; i < sizeof(refusals) / sizeof(refusals[0]); ++i) {
        char what[192];
        why[0] = '\0';
        ok = unpack_package(fixtures, refusals[i].name, why, sizeof(why));
        snprintf(what, sizeof(what), "%s refused for the expected reason: %s",
                 refusals[i].name, refusals[i].reason);
        expect(!ok && strstr(why, refusals[i].reason), what);
    }
    expect(!path_exists(APP_TF_ROOT "/apps/fiio-disc-host/escape.txt"),
           "no path escape file was created");
}


/* ------------------------------------------------------------------ */
/* S7: publish with backup, rename/restart recovery, first install     */
/* ------------------------------------------------------------------ */

#define S7_KEEP APP_TF_ROOT "/apps/fiio-disc-host/models/keep.txt"

static int s7_gate_acquires;
static int s7_gate_releases;

static void s7_gate_acquire(void)
{
    ++s7_gate_acquires;
}

static void s7_gate_release(void)
{
    ++s7_gate_releases;
}

static void s7_write_file(const char *path, const char *text)
{
    FILE *file = fopen(path, "wb");
    if (file) {
        fputs(text, file);
        fclose(file);
    }
}

static bool s7_file_has(const char *path, const char *needle)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return false;
    char buffer[1024];
    size_t n = fread(buffer, 1, sizeof(buffer) - 1, file);
    fclose(file);
    buffer[n] = '\0';
    return strstr(buffer, needle) != NULL;
}

static bool s7_copy_file(const char *dst, const char *src)
{
    FILE *in = fopen(src, "rb");
    if (!in)
        return false;
    FILE *out = fopen(dst, "wb");
    if (!out) {
        fclose(in);
        return false;
    }
    char buffer[8192];
    bool ok = true;
    size_t n;
    while ((n = fread(buffer, 1, sizeof(buffer), in)) > 0)
        if (fwrite(buffer, 1, n, out) != n) {
            ok = false;
            break;
        }
    if (ferror(in))
        ok = false;
    fclose(in);
    if (fclose(out))
        ok = false;
    return ok;
}

static void s7_seed_tree(const char *v1, const char *tag)
{
    char dir[512], path[512], manifest[192], weight[192];
    models_remove_tree(v1, 0);
    snprintf(dir, sizeof(dir), "%s/runtime", v1);
    models_mkdir_p(v1);
    models_mkdir_p(dir);
    snprintf(manifest, sizeof(manifest),
             "{\"format\":\"wave-model-package\",\"version\":1,\"tag\":\"%s\"}\n", tag);
    snprintf(path, sizeof(path), "%s/manifest.json", v1);
    s7_write_file(path, manifest);
    snprintf(weight, sizeof(weight), "weights:%s\n", tag);
    snprintf(path, sizeof(path), "%s/runtime/weights.onnx", v1);
    s7_write_file(path, weight);
}

static bool s7_tree_is(const char *v1, const char *tag)
{
    char manifest[512], weight[512], need_manifest[96], need_weight[128];
    struct stat info;
    snprintf(manifest, sizeof(manifest), "%s/manifest.json", v1);
    snprintf(weight, sizeof(weight), "%s/runtime/weights.onnx", v1);
    snprintf(need_manifest, sizeof(need_manifest), "\"tag\":\"%s\"", tag);
    snprintf(need_weight, sizeof(need_weight), "weights:%s\n", tag);
    if (stat(manifest, &info) != 0 || !S_ISREG(info.st_mode))
        return false;
    if (!s7_file_has(manifest, need_manifest))
        return false;
    return file_is(weight, need_weight);
}

static void s7_reset_hooks(void)
{
    models_test_crash_at = MODELS_TEST_CRASH_NONE;
    models_test_fail_rename_mask = 0;
    models_test_rename_call = 0;
    models_test_fail_state_mask = 0;
    models_test_state_call = 0;
    models_test_force_no_exchange = false;
    models_test_fail_verify = false;
    models_test_package_url = NULL;
    updates_backend_models_set_swap_gate(NULL, NULL);
    s7_gate_acquires = 0;
    s7_gate_releases = 0;
}

static void s7_remove_state_dirs(void)
{
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    remove(APP_UPDATE_MODELS_STATE);
    remove(APP_UPDATE_MODELS_STATE_TMP);
}

static void s7_seed_scenario(bool had_live, const char *old_tag, const char *new_tag)
{
    s7_reset_hooks();
    s7_remove_state_dirs();
    models_mkdir_p(MODELS_ROOT);
    s7_write_file(S7_KEEP, "keep\n");
    if (had_live)
        s7_seed_tree(APP_UPDATE_MODELS_LIVE, old_tag);
    else
        models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
    s7_seed_tree(APP_UPDATE_MODELS_STAGE_V1, new_tag);
}

static bool s7_no_temp_left(void)
{
    return !models_path_exists(APP_UPDATE_MODELS_STAGE_ROOT) &&
           !models_path_exists(APP_UPDATE_MODELS_BACKUP_ROOT) &&
           !models_path_exists(APP_UPDATE_MODELS_STATE) &&
           !models_path_exists(APP_UPDATE_MODELS_STATE_TMP);
}

static bool s7_keep_intact(void)
{
    return file_is(S7_KEEP, "keep\n");
}

static bool s7_exchange_supported(void)
{
    char left[512], right[512];
    snprintf(left, sizeof(left), "%s/probe-swap-a", APP_UPDATE_MODELS_PRIVATE_DIR);
    snprintf(right, sizeof(right), "%s/probe-swap-b", APP_UPDATE_MODELS_PRIVATE_DIR);
    models_remove_tree(left, 0);
    models_remove_tree(right, 0);
    models_mkdir_p(left);
    models_mkdir_p(right);
    bool ok = models_exchange_dirs(left, right);
    if (ok)
        models_exchange_dirs(left, right);
    models_remove_tree(left, 0);
    models_remove_tree(right, 0);
    return ok;
}

static int s7_child_publish(int crash_at, bool no_exchange)
{
    fflush(NULL);
    pid_t pid = fork();
    if (pid == 0) {
        models_test_crash_at = crash_at;
        models_test_force_no_exchange = no_exchange;
        models_test_fail_rename_mask = 0;
        models_test_fail_verify = false;
        bool ok = models_publish_staged();
        fflush(NULL);
        exit(ok ? 0 : 3);
    }
    int status = 0;
    if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status))
        return -1;
    return WEXITSTATUS(status);
}

static int s7_child_recover(void)
{
    fflush(NULL);
    pid_t pid = fork();
    if (pid == 0) {
        models_test_crash_at = MODELS_TEST_CRASH_NONE;
        models_test_force_no_exchange = false;
        models_test_fail_rename_mask = 0;
        models_test_fail_verify = false;
        bool ok = updates_backend_models_recover();
        fflush(NULL);
        exit(ok ? 0 : 1);
    }
    int status = 0;
    if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status))
        return -1;
    return WEXITSTATUS(status);
}

static void s7_publish_tests(void)
{
    /* First install: no old v1 and no backup folder. */
    s7_seed_scenario(false, NULL, "first");
    bool ok = models_publish_staged();
    expect(ok, "first model install without backup succeeds");
    expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, "first"),
           "first model install published the staged tree");
    expect(s7_no_temp_left(), "first model install leaves no staging, backup or journal");
    expect(s7_keep_intact(), "first model install leaves sibling models files alone");

    /* Repeat install with automatic exchange (or fallback when unsupported). */
    s7_seed_scenario(true, "old", "second");
    updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
    ok = models_publish_staged();
    expect(ok, "repeat model install succeeds");
    expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, "second"),
           "repeat install replaced only v1 with the new tree");
    expect(s7_no_temp_left(), "repeat install prunes backup after verification");
    expect(s7_keep_intact(), "repeat install leaves sibling models files alone");

    /* Forced fallback: two gated renames and immediate backup cleanup. */
    s7_seed_scenario(true, "old", "fallback");
    models_test_force_no_exchange = true;
    updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
    ok = models_publish_staged();
    expect(ok, "fallback two-rename install succeeds");
    expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, "fallback"),
           "fallback install published the new tree");
    expect(s7_gate_acquires == 1 && s7_gate_releases == 1,
           "fallback install closes and reopens the HTTP gate once");
    expect(s7_no_temp_left(), "fallback install cleans staging, backup and journal");
    expect(s7_keep_intact(), "fallback install leaves sibling models files alone");

    /* Verification failure rolls the old tree back (fallback path). */
    s7_seed_scenario(true, "old", "badverify");
    models_test_force_no_exchange = true;
    models_test_fail_verify = true;
    updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
    ok = models_publish_staged();
    expect(!ok, "fallback verification failure refuses publication");
    expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, "old"),
           "fallback verification failure restored the old tree");
    expect(s7_gate_acquires == 1 && s7_gate_releases == 1,
           "fallback verification failure reopened the HTTP gate");
    expect(s7_no_temp_left(), "fallback verification failure clears temp folders");

    /* Verification failure on exchange path too, when the filesystem has it. */
    if (s7_exchange_supported()) {
        s7_seed_scenario(true, "old", "badverify-ex");
        models_test_fail_verify = true;
        updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
        ok = models_publish_staged();
        expect(!ok, "exchange verification failure refuses publication");
        expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, "old"),
               "exchange verification failure restored the old tree");
        expect(s7_gate_acquires == 0 && s7_gate_releases == 0,
               "exchange path needs no HTTP gate");
        expect(s7_no_temp_left(), "exchange verification failure clears temp folders");
    }

    /* Missing or invalid staging never touches the live tree. */
    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    ok = models_publish_staged();
    expect(!ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_keep_intact(),
           "missing staging leaves the live tree untouched");

    s7_seed_scenario(true, "old", "badstage");
    {
        char path[512];
        snprintf(path, sizeof(path), "%s/manifest.json", APP_UPDATE_MODELS_STAGE_V1);
        s7_write_file(path, "{}\n");
    }
    ok = models_publish_staged();
    expect(!ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old"),
           "invalid staging manifest is refused before swapping");
    expect(s7_no_temp_left(), "invalid staging is removed");

    /* Every rename can fail: backup rename, install rename, immediate restore. */
    s7_seed_scenario(true, "old", "new");
    models_test_force_no_exchange = true;
    models_test_fail_rename_mask = 1ULL << 0; /* live -> backup */
    updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
    ok = models_publish_staged();
    expect(!ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old"),
           "failed backup rename keeps the live tree");
    expect(s7_gate_acquires == 1 && s7_gate_releases == 1 && s7_no_temp_left(),
           "failed backup rename reopens the gate and cleans up");

    s7_seed_scenario(true, "old", "new");
    models_test_force_no_exchange = true;
    models_test_fail_rename_mask = 1ULL << 1; /* staging -> live */
    updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
    ok = models_publish_staged();
    expect(!ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old"),
           "failed install rename immediately restores the backup");
    expect(s7_gate_acquires == 1 && s7_gate_releases == 1 && s7_no_temp_left(),
           "failed install rename reopens the gate and cleans up");

    s7_seed_scenario(true, "old", "new");
    models_test_force_no_exchange = true;
    models_test_fail_rename_mask = (1ULL << 1) | (1ULL << 2); /* install + restore */
    updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
    ok = models_publish_staged();
    expect(!ok && !models_path_exists(APP_UPDATE_MODELS_LIVE) &&
               s7_tree_is(APP_UPDATE_MODELS_BACKUP_V1, "old") &&
               s7_tree_is(APP_UPDATE_MODELS_STAGE_V1, "new") &&
               models_path_exists(APP_UPDATE_MODELS_STATE),
           "failed restore keeps backup and journal for restart recovery");
    s7_reset_hooks();
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "restart recovery restores the old tree after failed immediate restore");

    /* First install rename failure leaves nothing published. */
    s7_seed_scenario(false, NULL, "new");
    models_test_fail_rename_mask = 1ULL << 0;
    ok = models_publish_staged();
    expect(!ok && !models_path_exists(APP_UPDATE_MODELS_LIVE) && s7_no_temp_left(),
           "failed first install rename leaves no live tree or journal");

    /* Stale staging/backup without a journal, and a corrupt journal. */
    s7_seed_scenario(true, "old", "stale");
    remove(APP_UPDATE_MODELS_STATE);
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "startup recovery removes orphan staging and backup");

    s7_seed_scenario(false, NULL, "stale");
    s7_write_file(APP_UPDATE_MODELS_STATE, "not a journal\n");
    models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
    s7_seed_tree(APP_UPDATE_MODELS_BACKUP_V1, "old");
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "unreadable journal still restores backup when live is missing");

    /* Live parent that cannot be created leaves the staged tree unpublished. */
    s7_seed_scenario(false, NULL, "parentfail");
    models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
    models_remove_tree(MODELS_ROOT "/wave-classifiers", 0);
    s7_write_file(MODELS_ROOT "/wave-classifiers", "not a folder\n");
    ok = models_publish_staged();
    expect(!ok && !models_path_exists(APP_UPDATE_MODELS_LIVE) && s7_no_temp_left(),
           "uncreatable live parent folder fails cleanly");
    models_remove_tree(MODELS_ROOT "/wave-classifiers", 0);

    /* First install verification failure removes the uncommitted new tree. */
    s7_seed_scenario(false, NULL, "firstbadverify");
    models_test_fail_verify = true;
    ok = models_publish_staged();
    expect(!ok && !models_path_exists(APP_UPDATE_MODELS_LIVE) && s7_no_temp_left(),
           "first install verification failure removes the new tree");
}

static void s7_state_failure_tests(bool exchange_ok)
{
    bool ok;
    char what[128];
    for (unsigned mask = 1; mask <= 16; mask <<= 1) {
        s7_seed_scenario(true, "old", "new");
        models_test_force_no_exchange = true;
        models_test_fail_state_mask = mask;
        updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
        ok = models_publish_staged();
        snprintf(what, sizeof(what),
                 "fallback state write %u failure restores/cleans safely", mask);
        expect(!ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left() &&
                   s7_keep_intact() && s7_gate_acquires == s7_gate_releases, what);
    }
    for (unsigned mask = 1; mask <= 8; mask <<= 1) {
        s7_seed_scenario(false, NULL, "new");
        models_test_fail_state_mask = mask;
        ok = models_publish_staged();
        snprintf(what, sizeof(what),
                 "first install state write %u failure leaves no live tree", mask);
        expect(!ok && !models_path_exists(APP_UPDATE_MODELS_LIVE) && s7_no_temp_left(),
               what);
    }
    if (exchange_ok) {
        for (unsigned mask = 2; mask <= 8; mask <<= 1) {
            s7_seed_scenario(true, "old", "new");
            models_test_fail_state_mask = mask;
            updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
            ok = models_publish_staged();
            snprintf(what, sizeof(what),
                     "exchange state write %u failure restores/cleans safely", mask);
            expect(!ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
                   what);
        }
    }
}

static void s7_direct_recovery_tests(bool exchange_ok)
{
    models_journal_t journal;
    bool ok;
    /* Stale backup without a journal is cleaned while live stays. */
    s7_seed_scenario(true, "old", "unused");
    remove(APP_UPDATE_MODELS_STATE);
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    s7_seed_tree(APP_UPDATE_MODELS_BACKUP_V1, "stale");
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "orphan backup without journal is removed");

    /* BACKING_UP with both folders: matching live inode keeps live; a
     * different live tree is discarded and the backup restored. */
    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    s7_seed_tree(APP_UPDATE_MODELS_BACKUP_V1, "old");
    struct stat info;
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_BACKING_UP;
    journal.had_live = true;
    stat(APP_UPDATE_MODELS_LIVE, &info);
    journal.live_ino = (unsigned long long)info.st_ino;
    ok = models_state_write(&journal);
    expect(ok, "prepare BACKING_UP recovery journal");
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "BACKING_UP with matching live removes duplicate backup");

    s7_seed_scenario(true, "newer", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    s7_seed_tree(APP_UPDATE_MODELS_BACKUP_V1, "old");
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_BACKING_UP;
    journal.had_live = true;
    journal.live_ino = (unsigned long long)info.st_ino + 12345ULL;
    models_state_write(&journal);
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "BACKING_UP with unexpected live restores backup");

    /* BACKING_UP with neither live nor backup fails and keeps the journal. */
    s7_seed_scenario(false, NULL, "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_BACKING_UP;
    journal.had_live = true;
    models_state_write(&journal);
    ok = updates_backend_models_recover();
    expect(!ok && models_path_exists(APP_UPDATE_MODELS_STATE),
           "recovery with lost old tree reports failure and keeps journal");
    models_state_clear();

    /* EXCHANGING after exchange: inode check swaps the verified old tree back. */
    s7_seed_scenario(true, "new", "old");
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
    s7_seed_tree(APP_UPDATE_MODELS_LIVE, "new");
    s7_seed_tree(APP_UPDATE_MODELS_STAGE_V1, "old");
    struct stat live_info, stage_info;
    stat(APP_UPDATE_MODELS_LIVE, &live_info);
    stat(APP_UPDATE_MODELS_STAGE_V1, &stage_info);
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_EXCHANGING;
    journal.had_live = true;
    journal.live_ino = (unsigned long long)stage_info.st_ino;
    journal.stage_ino = (unsigned long long)live_info.st_ino;
    models_state_write(&journal);
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "EXCHANGING recovery swaps the old tree back by inode");

    if (exchange_ok) {
        s7_seed_scenario(true, "new", "unused");
        models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
        models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
        s7_seed_tree(APP_UPDATE_MODELS_LIVE, "new");
        s7_seed_tree(APP_UPDATE_MODELS_STAGE_V1, "old");
        stat(APP_UPDATE_MODELS_LIVE, &live_info);
        stat(APP_UPDATE_MODELS_STAGE_V1, &stage_info);
        memset(&journal, 0, sizeof(journal));
        journal.phase = MODELS_PHASE_EXCHANGING;
        journal.had_live = true;
        journal.live_ino = (unsigned long long)stage_info.st_ino;
        journal.stage_ino = (unsigned long long)live_info.st_ino;
        models_state_write(&journal);
        models_test_force_no_exchange = true;
        ok = updates_backend_models_recover();
        models_test_force_no_exchange = false;
        expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
               "EXCHANGING recovery falls back to renames when swap is unavailable");
    }

    /* INSTALLING / INSTALLED fallback states. */
    s7_seed_scenario(true, "old", "new");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    s7_seed_tree(APP_UPDATE_MODELS_LIVE, "new");
    s7_seed_tree(APP_UPDATE_MODELS_BACKUP_V1, "old");
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_INSTALLED;
    journal.had_live = true;
    models_state_write(&journal);
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "INSTALLED recovery restores backup over new live");

    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_INSTALLING;
    journal.had_live = true;
    models_state_write(&journal);
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "INSTALLING without backup keeps the live tree");

    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_INSTALLING;
    journal.had_live = true;
    models_state_write(&journal);
    ok = updates_backend_models_recover();
    expect(!ok && models_path_exists(APP_UPDATE_MODELS_STATE),
           "INSTALLING without backup or live reports failure");
    models_state_clear();

    if (exchange_ok) {
        s7_seed_scenario(true, "old", "new");
        models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
        models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
        s7_seed_tree(APP_UPDATE_MODELS_STAGE_V1, "old");
        memset(&journal, 0, sizeof(journal));
        journal.phase = MODELS_PHASE_INSTALLED;
        journal.had_live = true;
        journal.backup_in_stage = true;
        models_state_write(&journal);
        ok = updates_backend_models_recover();
        expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
               "INSTALLED exchange recovery restores old tree from staging");
    }

    /* INSTALLED first install without backup removes uncommitted new tree. */
    s7_seed_scenario(false, NULL, "new");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_state_write(&journal);
    journal.phase = MODELS_PHASE_INSTALLED;
    journal.had_live = false;
    models_state_write(&journal);
    ok = updates_backend_models_recover();
    expect(ok && !models_path_exists(APP_UPDATE_MODELS_LIVE) && s7_no_temp_left(),
           "INSTALLED first install recovery removes the new tree");

    /* Corrupt state with live present keeps live and drops stale backup. */
    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    s7_seed_tree(APP_UPDATE_MODELS_BACKUP_V1, "old");
    s7_write_file(APP_UPDATE_MODELS_STATE, "broken\n");
    ok = updates_backend_models_recover();
    expect(ok && s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") && s7_no_temp_left(),
           "corrupt journal with live present keeps live and cleans backup");
}

static void s7_crash_test(int event, bool had_live, bool no_exchange, bool keep_new,
                          const char *label, bool exchange_ok)
{
    char what[192], tag[16];
    s7_seed_scenario(had_live, "old", "new");
    updates_backend_models_set_swap_gate(s7_gate_acquire, s7_gate_release);
    int code = s7_child_publish(event, no_exchange);
    snprintf(what, sizeof(what), "crash at %s stops before cleanup", label);
    expect(code == 77, what);
    code = s7_child_recover();
    snprintf(what, sizeof(what), "restart recovery succeeds at %s", label);
    expect(code == 0, what);
    if (keep_new) {
        snprintf(tag, sizeof(tag), "new");
        snprintf(what, sizeof(what), "committed new tree survives restart at %s", label);
        expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, tag), what);
    } else if (had_live) {
        snprintf(tag, sizeof(tag), "old");
        snprintf(what, sizeof(what), "old verified tree restored after crash at %s", label);
        expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, tag), what);
    } else {
        snprintf(what, sizeof(what), "uncommitted first install removed after crash at %s", label);
        expect(!models_path_exists(APP_UPDATE_MODELS_LIVE), what);
    }
    snprintf(what, sizeof(what), "no temp folders left after restart at %s", label);
    expect(s7_no_temp_left(), what);
    snprintf(what, sizeof(what), "sibling models files intact after restart at %s", label);
    expect(s7_keep_intact(), what);
    (void)exchange_ok;
}

static void s7_restart_tests(bool exchange_ok)
{
    static const struct {
        int event;
        const char *name;
        bool keep_new;
    } fallback[] = {
        {MODELS_TEST_CRASH_AFTER_PREPARED, "prepared journal", false},
        {MODELS_TEST_CRASH_AFTER_BACKING_UP_INTENT, "backing-up intent", false},
        {MODELS_TEST_CRASH_AFTER_LIVE_BACKUP, "live moved to backup", false},
        {MODELS_TEST_CRASH_AFTER_INSTALLING_INTENT, "installing intent", false},
        {MODELS_TEST_CRASH_AFTER_LIVE_INSTALL, "new live installed", false},
        {MODELS_TEST_CRASH_AFTER_INSTALLED, "installed journal", false},
        {MODELS_TEST_CRASH_AFTER_VERIFY, "verified before commit", false},
        {MODELS_TEST_CRASH_AFTER_COMMITTED, "committed journal", true},
        {MODELS_TEST_CRASH_AFTER_BACKUP_REMOVED, "backup removed", true},
    };
    for (size_t i = 0; i < sizeof(fallback) / sizeof(fallback[0]); ++i)
        s7_crash_test(fallback[i].event, true, true, fallback[i].keep_new,
                      fallback[i].name, false);

    static const struct {
        int event;
        const char *name;
    } first[] = {
        {MODELS_TEST_CRASH_AFTER_PREPARED, "first prepared"},
        {MODELS_TEST_CRASH_AFTER_INSTALLING_INTENT, "first installing intent"},
        {MODELS_TEST_CRASH_AFTER_LIVE_INSTALL, "first live installed"},
        {MODELS_TEST_CRASH_AFTER_INSTALLED, "first installed journal"},
        {MODELS_TEST_CRASH_AFTER_VERIFY, "first verified before commit"},
    };
    for (size_t i = 0; i < sizeof(first) / sizeof(first[0]); ++i)
        s7_crash_test(first[i].event, false, false, false, first[i].name, false);
    s7_crash_test(MODELS_TEST_CRASH_AFTER_COMMITTED, false, false, true,
                  "first committed journal", false);
    s7_crash_test(MODELS_TEST_CRASH_AFTER_BACKUP_REMOVED, false, false, true,
                  "first cleanup complete", false);

    if (exchange_ok) {
        static const struct {
            int event;
            const char *name;
            bool keep_new;
        } exchange[] = {
            {MODELS_TEST_CRASH_AFTER_PREPARED, "exchange prepared", false},
            {MODELS_TEST_CRASH_AFTER_EXCHANGING_INTENT, "exchanging intent", false},
            {MODELS_TEST_CRASH_AFTER_EXCHANGE, "folders exchanged", false},
            {MODELS_TEST_CRASH_AFTER_INSTALLED, "exchange installed journal", false},
            {MODELS_TEST_CRASH_AFTER_VERIFY, "exchange verified before commit", false},
            {MODELS_TEST_CRASH_AFTER_COMMITTED, "exchange committed journal", true},
            {MODELS_TEST_CRASH_AFTER_BACKUP_REMOVED, "exchange backup removed", true},
        };
        for (size_t i = 0; i < sizeof(exchange) / sizeof(exchange[0]); ++i)
            s7_crash_test(exchange[i].event, true, false, exchange[i].keep_new,
                          exchange[i].name, true);
    }
}

static void s7_part_and_job_tests(const char *fixtures, const char *good_url,
                                  const char *good_size_text, const char *good_digest)
{
    char good[512], bad[512], part[512];
    unsigned good_size = (unsigned)strtoul(good_size_text, NULL, 10);
    snprintf(good, sizeof(good), "%s/pkg/good.tar", fixtures);
    snprintf(part, sizeof(part), "%s", APP_UPDATE_MODELS_PART);

    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_mkdir_p(APP_UPDATE_MODELS_PRIVATE_DIR);
    bool ok = s7_copy_file(part, good);
    expect(ok, "real package copied to the private .part file");
    ok = install_models_from_part(part);
    expect(ok, "install from verified part unpacks and publishes");
    expect(!models_path_exists(part), "successful install removes the .part file");
    expect(models_path_is_dir(APP_UPDATE_MODELS_LIVE), "real package is installed in v1");
    {
        char big[512];
        struct stat info;
        snprintf(big, sizeof(big), "%s%s",
                 APP_UPDATE_MODELS_LIVE,
                 "/weights/Xenova/mms-lid-126/onnx/model_quantized.onnx");
        expect(stat(big, &info) == 0 && info.st_size > 4 * 1024 * 1024,
               "published real package keeps the >4 MiB weights file");
    }
    expect(s7_no_temp_left() && s7_keep_intact(),
           "real install cleans temp folders and keeps sibling files");

    snprintf(bad, sizeof(bad), "%s/pkg/garbage.tar", fixtures);
    models_mkdir_p(APP_UPDATE_MODELS_PRIVATE_DIR);
    ok = s7_copy_file(part, bad);
    expect(ok, "bad package copied to .part");
    ok = install_models_from_part(part);
    expect(!ok && !models_path_exists(part),
           "bad package part is refused and removed");
    expect(models_path_is_dir(APP_UPDATE_MODELS_LIVE),
           "bad package leaves the installed tree untouched");

    char missing[512];
    snprintf(missing, sizeof(missing), "%s/does-not-exist.part", APP_UPDATE_MODELS_PRIVATE_DIR);
    ok = install_models_from_part(missing);
    expect(!ok, "missing part is refused without touching live");

    release_t release;
    memset(&release, 0, sizeof(release));
    ok = install_models_release(NULL);
    expect(!ok, "null release cannot start models install");
    snprintf(release.tag, sizeof(release.tag), "v9.9.9");
    release.models_size = 1234;
    snprintf(release.models_digest, sizeof(release.models_digest), "sha256:zzzz");
    ok = install_models_release(&release);
    expect(!ok, "release with invalid model digest fails before download");

    /* A release install must stop before downloading when recovery cannot
     * restore the previous tree from an unfinished INSTALLING journal. */
    release_t good_release;
    memset(&good_release, 0, sizeof(good_release));
    snprintf(good_release.tag, sizeof(good_release.tag), "v9.9.9");
    good_release.models_size = good_size;
    snprintf(good_release.models_digest, sizeof(good_release.models_digest), "%s",
             good_digest);

    s7_seed_scenario(false, NULL, "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    remove(part);
    models_journal_t journal;
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_INSTALLING;
    journal.had_live = true;
    expect(models_state_write(&journal), "seed unfinished INSTALLING journal");
    models_test_package_url = good_url;
    ok = install_models_release(&good_release);
    expect(!ok, "release install refuses when recovery cannot restore the old tree");
    expect(models_path_exists(APP_UPDATE_MODELS_STATE) &&
               !models_path_exists(APP_UPDATE_MODELS_PART) &&
               !models_path_exists(APP_UPDATE_MODELS_LIVE),
           "unrecoverable journal stops before download or publication");
    models_state_clear();

    /* Successful install_models_release path through a local package mock. */
    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    remove(part);
    models_test_package_url = good_url;
    ok = install_models_release(&good_release);
    expect(ok, "release install downloads, verifies and publishes the package");
    expect(s7_file_has(APP_UPDATE_MODELS_LIVE "/manifest.json",
                       "\"wave-model-package\""),
           "release install places the real package in v1");
    expect(!models_path_exists(APP_UPDATE_MODELS_PART) && s7_no_temp_left() &&
               s7_keep_intact(),
           "release install removes the part and temporary folders");
    models_test_package_url = NULL;

    /* Separate Updates job validation and completion under the shared lock. */
    memset(&updates, 0, sizeof(updates));
    job_kind = JOB_NONE;
    finished = 0;
    expect(!updates_backend_models_install(-1) && !updates.busy && job_kind == JOB_NONE,
           "models job rejects negative release index");
    expect(!updates_backend_models_install(0) && !updates.busy && job_kind == JOB_NONE,
           "models job rejects empty release list");
    updates.count = 1;
    updates.items[0].models_size = 1234;
    snprintf(updates.items[0].models_digest, sizeof(updates.items[0].models_digest),
             "sha256:bad");
    expect(!updates_backend_models_install(0) && !updates.busy && job_kind == JOB_NONE,
           "models job rejects unusable model digest");
    memset(updates.items[0].models_digest, 'a', 64);
    updates.items[0].models_digest[0] = '\0';
    memcpy(updates.items[0].models_digest, "sha256:", 7);
    memset(updates.items[0].models_digest + 7, 'a', 64);
    updates.items[0].models_digest[71] = '\0';
    updates.busy = true;
    expect(!updates_backend_models_install(0) && updates.busy && job_kind == JOB_NONE,
           "models job respects the shared Updates busy lock");
    updates.busy = false;
    updates.items[0].models_size = 0;
    expect(!updates_backend_models_install(0) && !updates.busy && job_kind == JOB_NONE,
           "models job ignores a release without model package");
    memset(&updates, 0, sizeof(updates));
    updates.busy = true;
    job_kind = JOB_MODELS;
    job_ok = true;
    models_release_index = 0;
    updates.status = UPDATE_STATUS_FAILED;
    finish_job();
    expect(updates.models_installed && !updates.installed && !updates.busy &&
               updates.status == NULL && models_release_index == -1,
           "successful models job reports completion without the OTA restart flag");
    updates.busy = true;
    job_kind = JOB_MODELS;
    job_ok = false;
    finish_job();
    expect(!updates.models_installed && updates.status &&
               strcmp(updates.status, UPDATE_STATUS_FAILED) == 0,
           "failed models job reports the update failure status");

    /* Failed models job through the public API keeps the old tree and
     * reports the failure status while clearing busy. */
    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    remove(part);
    memset(&updates, 0, sizeof(updates));
    job_kind = JOB_NONE;
    models_release_index = -1;
    updates.count = 1;
    snprintf(updates.items[0].tag, sizeof(updates.items[0].tag), "v9.9.9");
    updates.items[0].models_size = good_size;
    snprintf(updates.items[0].models_digest, sizeof(updates.items[0].models_digest),
             "%s", good_digest);
    updates.items[0].models_digest[70] =
        updates.items[0].models_digest[70] == '0' ? '1' : '0';
    models_test_package_url = good_url;
    updates_backend_models_install(0);
    expect(updates.busy && job_kind == JOB_MODELS,
           "models job starts through the public API before a failed download");
    for (int i = 0; i < 400 && updates_backend()->busy; ++i)
        usleep(25 * 1000);
    updates_backend();
    expect(!updates.busy && !updates.models_installed && updates.status &&
               strcmp(updates.status, UPDATE_STATUS_FAILED) == 0 &&
               models_release_index == -1 && job_kind == JOB_NONE,
           "failed models job clears busy and reports the failure status");
    expect(s7_tree_is(APP_UPDATE_MODELS_LIVE, "old") &&
               !models_path_exists(APP_UPDATE_MODELS_PART) &&
               s7_no_temp_left() && s7_keep_intact(),
           "failed models job keeps the old tree and removes the part");

    /* Successful models job through the public API on a local mock server. */
    s7_seed_scenario(true, "old", "unused");
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    remove(part);
    memset(&updates, 0, sizeof(updates));
    job_kind = JOB_NONE;
    models_release_index = -1;
    updates.count = 2;
    snprintf(updates.items[0].tag, sizeof(updates.items[0].tag), "v9.9.8");
    snprintf(updates.items[1].tag, sizeof(updates.items[1].tag), "v9.9.9");
    updates.items[1].models_size = good_size;
    snprintf(updates.items[1].models_digest, sizeof(updates.items[1].models_digest),
             "%s", good_digest);
    models_test_package_url = good_url;
    expect(updates_backend_models_install(1) && updates.busy && job_kind == JOB_MODELS &&
               models_release_index == 1 && !updates.items[1].available,
           "models job starts through the public API for the current release without newer OTA");
    for (int i = 0; i < 400 && updates_backend()->busy; ++i)
        usleep(25 * 1000);
    updates_backend();
    expect(!updates.busy && updates.models_installed && !updates.installed &&
               updates.status == NULL && models_release_index == -1 &&
               job_kind == JOB_NONE,
           "models job installs the selected release without setting the OTA restart flag");
    expect(s7_file_has(APP_UPDATE_MODELS_LIVE "/manifest.json",
                       "\"wave-model-package\""),
           "successful models job publishes the selected package");
    expect(!models_path_exists(APP_UPDATE_MODELS_PART) && s7_no_temp_left() &&
               s7_keep_intact(),
           "successful models job removes the part and temporary folders");

    models_test_package_url = NULL;
    memset(&updates, 0, sizeof(updates));
    job_kind = JOB_NONE;
}

static void s7_install_tests(const char *fixtures, const char *good_url,
                             const char *good_size, const char *good_digest)
{
    bool exchange_ok = false;
    s7_reset_hooks();
    exchange_ok = s7_exchange_supported();
    s7_publish_tests();
    s7_state_failure_tests(exchange_ok);
    s7_direct_recovery_tests(exchange_ok);
    s7_restart_tests(exchange_ok);
    s7_part_and_job_tests(fixtures, good_url, good_size, good_digest);
    s7_reset_hooks();
    s7_remove_state_dirs();
}

int main(int argc, char **argv)
{
    if (argc != 10) {
        fprintf(stderr,
                "usage: %s base_url size digest wrong_digest ok_file fixtures "
                "good_url good_size good_digest\n",
                argv[0]);
        return 2;
    }
    const char *base = argv[1];
    unsigned size = (unsigned)strtoul(argv[2], NULL, 10);
    const char *digest = argv[3];
    const char *wrong_digest = argv[4];
    const char *ok_file = argv[5];
    const char *fixtures = argv[6];
    char url[512];
    int percent = -1;

    expect(models_space_needed(1173037127u) ==
               2ull * 1173037127ull + APP_UPDATE_MODELS_RESERVE,
           "64-bit space estimate for the full package");
    expect(models_space_needed(UINT64_MAX) == UINT64_MAX,
           "space estimate saturates instead of wrapping");

    make_url(url, sizeof(url), base, "ok.tar");
    bool ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(ok, "model package downloaded and verified");
    expect(path_exists(APP_UPDATE_MODELS_PART), ".part kept after success");
    expect(files_equal(APP_UPDATE_MODELS_PART, ok_file), ".part content matches release");
    expect(percent > 0 && percent <= 100, "download progress reported");
    expect(v1_intact(), "active v1 untouched on success");

    char upper[72];
    snprintf(upper, sizeof(upper), "%s", digest);
    for (int i = 7; i < 71; ++i)
        if (upper[i] >= 'a' && upper[i] <= 'f')
            upper[i] = (char)(upper[i] - 'a' + 'A');
    ok = download_models_part(url, size, upper, APP_UPDATE_MODELS_PART, &percent);
    expect(ok, "uppercase digest accepted");
    expect(v1_intact(), "active v1 untouched after uppercase digest");

    make_url(url, sizeof(url), base, "cut.tar");
    seed_stale_part();
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "interrupted download refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after interruption");
    expect(v1_intact(), "active v1 untouched after interruption");

    make_url(url, sizeof(url), base, "extra.tar");
    seed_stale_part();
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "extra bytes refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after extra bytes");
    expect(v1_intact(), "active v1 untouched after extra bytes");

    make_url(url, sizeof(url), base, "ok.tar");
    seed_stale_part();
    models_test_space_override = true;
    models_test_space_ok = true;
    models_test_space_available = models_space_needed(size) - 1;
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    models_test_space_override = false;
    expect(!ok, "low card space refused before download");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after low-space refusal");
    expect(v1_intact(), "active v1 untouched after low space");

    seed_stale_part();
    models_test_space_override = true;
    models_test_space_ok = false;
    models_test_space_available = 0;
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    models_test_space_override = false;
    expect(!ok, "statvfs failure refused before download");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after statvfs failure");
    expect(v1_intact(), "active v1 untouched after statvfs failure");

    seed_stale_part();
    ok = download_models_part(url, size, wrong_digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "wrong digest refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after digest mismatch");
    expect(v1_intact(), "active v1 untouched after wrong digest");

    make_url(url, sizeof(url), base, "stall.tar");
    seed_stale_part();
    ok = download_models_part(url, size, digest, APP_UPDATE_MODELS_PART, &percent);
    expect(!ok, "slow link timeout refused");
    expect(!path_exists(APP_UPDATE_MODELS_PART), ".part removed after slow-link timeout");
    expect(v1_intact(), "active v1 untouched after slow-link timeout");

    package_tests(fixtures);
    s7_install_tests(fixtures, argv[7], argv[8], argv[9]);

    printf("model harness: %d failures\n", failures);
    return failures ? 1 : 0;
}
CEOF
"$MODEL_BIN" "http://127.0.0.1:$port" "$size" "$digest" "$wrong_digest" "$fixtures/ok.tar" "$fixtures" \
    "http://127.0.0.1:$port/good.tar" "$good_size" "$good_digest"
test ! -e "$tmp/card/.fiio-disc-host/models.tar.part"
test ! -e "$tmp/card/.fiio-disc-host/models.new"
test ! -e "$tmp/card/.fiio-disc-host/models.bak"
test ! -e "$tmp/card/.fiio-disc-host/models.state"
test ! -e "$tmp/card/apps/fiio-disc-host/models.new"
test ! -e "$tmp/card/apps/fiio-disc-host/escape.txt"
grep -q '"wave-model-package"' "$models/manifest.json"
test -s "$models/weights/Xenova/mms-lid-126/onnx/model_quantized.onnx"
# The published tree is readable over HTTP at /models/wave-classifiers/v1/:
# the manifest and the pinned runtime module come back from the real install.
curl -fsS "http://127.0.0.1:$port/models/wave-classifiers/v1/manifest.json" \
    -o "$tmp/http_manifest.json"
python3 - "$tmp/http_manifest.json" <<'PY'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    manifest = json.load(handle)
assert manifest["format"] == "wave-model-package" and manifest["version"] == 1
assert manifest["profile"] == "full" and manifest["defaultLidAdapter"] == "mms-lid"
assert "runtime/transformers.min.js" in [f["path"] for f in manifest["runtime"]["files"]]
PY
curl -fsS "http://127.0.0.1:$port/models/wave-classifiers/v1/runtime/transformers.min.js" \
    | cmp -s - "$fixtures/pkg/src/wave-classifiers/v1/runtime/transformers.min.js"
curl -fsS "http://127.0.0.1:$port/models/wave-classifiers/v1/runtime/onnxruntime-wasm.mjs" \
    | cmp -s - "$fixtures/pkg/src/wave-classifiers/v1/runtime/onnxruntime-wasm.mjs"
echo "update harness: model package download, safe unpack, publish and HTTP serve"
