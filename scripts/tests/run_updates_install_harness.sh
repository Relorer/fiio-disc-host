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
    -x c - "app/src/json_util.c" "$tmp/updates_backend.c" "$tmp/web_bundle.c" -o "$BIN" -lcurl -pthread -ldl <<'CEOF'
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

root, port_file = sys.argv[1], sys.argv[2]
ok = open(os.path.join(root, "ok.tar"), "rb").read()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/ok.tar":
            self.send_response(200)
            self.send_header("Content-Length", str(len(ok)))
            self.end_headers()
            self.wfile.write(ok)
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
python3 "$tmp/models_server.py" "$fixtures" "$tmp/models_port" > "$tmp/models_server.log" 2>&1 &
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

int main(int argc, char **argv)
{
    if (argc != 7) {
        fprintf(stderr,
                "usage: %s base_url size digest wrong_digest ok_file fixtures\n", argv[0]);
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

    printf("model harness: %d failures\n", failures);
    return failures ? 1 : 0;
}
CEOF
"$MODEL_BIN" "http://127.0.0.1:$port" "$size" "$digest" "$wrong_digest" "$fixtures/ok.tar" "$fixtures"
test ! -e "$tmp/card/.fiio-disc-host/models.tar.part"
test ! -e "$tmp/card/apps/fiio-disc-host/models.new"
test ! -e "$tmp/card/apps/fiio-disc-host/escape.txt"
test "$(cat "$models/manifest.json")" = "v1 manifest"
test "$(cat "$models/runtime/weights.onnx")" = "v1 weights"
echo "update harness: model package .part download and safe unpack"
