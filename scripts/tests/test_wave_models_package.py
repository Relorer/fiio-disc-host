#!/usr/bin/env python3
"""Tests for the release wave model package verifier/packer and web bundle check.

Uses a small synthetic package fixture only: no real weights are downloaded and
no large files are needed for PR/check runs.
"""

import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "scripts", "ci"))
import check_web_bundle  # noqa: E402
import package_wave_models  # noqa: E402

PACKAGE_SCRIPT = os.path.join(ROOT, "scripts", "ci", "package_wave_models.py")
WEB_SCRIPT = os.path.join(ROOT, "scripts", "ci", "check_web_bundle.py")
ONNX_VERSION = package_wave_models.ONNX_VERSION

MMS_WARNING = (
    "mms-lid: CC-BY-NC-4.0 (Creative Commons Attribution-NonCommercial 4.0 International) "
    "— NON-COMMERCIAL USE ONLY. Source: https://huggingface.co/facebook/mms-lid-126"
)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def write_bytes(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(data)


def file_entry(rel, data):
    return {"path": rel, "bytes": len(data), "sha256": sha256(data)}


def base_fixture():
    files = {
        "runtime/transformers.min.js": b"// transformers runtime\n",
        "runtime/onnxruntime-wasm.mjs": b"export const wasm = true\n",
        "licenses/Transformers.js-Apache-2.0.txt": b"Apache License 2.0\n",
        "licenses/OnnxRuntime-MIT.txt": b"MIT License\n",
        "weights/Xenova/ast-finetuned-audioset-10-10-0.4593/config.json": b'{"model_type":"ast"}\n',
        "weights/Xenova/mms-lid-126/onnx/model_quantized.onnx": b"fake mms weights\n",
        "weights/beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx/model.onnx": b"fake vox weights\n",
        "weights/beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx/labels.json": b'{"0":"ru"}\n',
    }
    runtime_files = [
        file_entry("runtime/transformers.min.js", files["runtime/transformers.min.js"]),
        file_entry("runtime/onnxruntime-wasm.mjs", files["runtime/onnxruntime-wasm.mjs"]),
    ]
    runtime_licenses = [
        file_entry("licenses/Transformers.js-Apache-2.0.txt", files["licenses/Transformers.js-Apache-2.0.txt"]),
        file_entry("licenses/OnnxRuntime-MIT.txt", files["licenses/OnnxRuntime-MIT.txt"]),
    ]
    ast_files = [
        file_entry(
            "weights/Xenova/ast-finetuned-audioset-10-10-0.4593/config.json",
            files["weights/Xenova/ast-finetuned-audioset-10-10-0.4593/config.json"],
        )
    ]
    mms_files = [
        file_entry(
            "weights/Xenova/mms-lid-126/onnx/model_quantized.onnx",
            files["weights/Xenova/mms-lid-126/onnx/model_quantized.onnx"],
        )
    ]
    vox_files = [
        file_entry(
            "weights/beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx/model.onnx",
            files["weights/beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx/model.onnx"],
        ),
        file_entry(
            "weights/beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx/labels.json",
            files["weights/beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx/labels.json"],
        ),
    ]
    manifest = {
        "format": "wave-model-package",
        "version": 1,
        "profile": "full",
        "defaultLidAdapter": "mms-lid",
        "warnings": [MMS_WARNING],
        "runtime": {
            "name": "transformers",
            "version": "3.5.2",
            "license": "Apache-2.0",
            "onnx": {"package": "onnxruntime-web", "version": ONNX_VERSION, "license": "MIT"},
            "files": runtime_files,
            "licenses": runtime_licenses,
        },
        "models": [
            {
                "id": "ast-audioset",
                "runtime": "transformers",
                "repository": "Xenova/ast-finetuned-audioset-10-10-0.4593",
                "revision": "249a1fbf0286b40e7f1ed687a8ae396997bf7dc6",
                "processorRepository": "Xenova/ast-finetuned-audioset-10-10-0.4593",
                "processorRevision": "249a1fbf0286b40e7f1ed687a8ae396997bf7dc6",
                "dtype": "q8",
                "license": {
                    "id": "BSD-3-Clause",
                    "name": "BSD 3-Clause License",
                    "baseModel": "MIT/ast-finetuned-audioset-10-10-0.4593",
                    "baseRevision": "f826b80d28226b62986cc218e5cec390b1096902",
                    "baseLicense": "bsd-3-clause",
                    "sourceUrl": "https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593",
                },
                "files": ast_files,
            },
            {
                "id": "mms-lid",
                "runtime": "transformers",
                "repository": "Xenova/mms-lid-126",
                "revision": "0a867d6b271b76c068b2ce43f7ecebb76c58205d",
                "processorRepository": "Xenova/mms-lid-126",
                "processorRevision": "0a867d6b271b76c068b2ce43f7ecebb76c58205d",
                "dtype": "q8",
                "license": {
                    "id": "CC-BY-NC-4.0",
                    "name": "Creative Commons Attribution-NonCommercial 4.0 International",
                    "baseModel": "facebook/mms-lid-126",
                    "baseRevision": "53da6e311f3ce48f324fe335924216187e3109a4",
                    "baseLicense": "cc-by-nc-4.0",
                    "sourceUrl": "https://huggingface.co/facebook/mms-lid-126",
                    "nonCommercial": True,
                    "notice": "CC-BY-NC-4.0: non-commercial use only",
                },
                "files": mms_files,
            },
            {
                "id": "voxlingua-lid",
                "runtime": "onnx",
                "repository": "beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx",
                "revision": "746b6a8f7ec7687f637470086a401e77414bf02e",
                "dtype": "fp32",
                "license": {
                    "id": "Apache-2.0",
                    "name": "Apache License 2.0",
                    "baseModel": "speechbrain/lang-id-voxlingua107-ecapa",
                    "baseRevision": "0253049ae131d6a4be1c4f0d8b0ff483a0f8c8e9",
                    "baseLicense": "apache-2.0",
                    "sourceUrl": "https://huggingface.co/speechbrain/lang-id-voxlingua107-ecapa",
                },
                "files": vox_files,
            },
        ],
    }
    notice_lines = [
        "Wave classifier model package",
        "Profile: full; default LID adapter: mms-lid",
        "transformers.js 3.5.2 — Apache-2.0",
        "onnxruntime-web %s — MIT" % ONNX_VERSION,
        "ast-audioset: Xenova/ast-finetuned-audioset-10-10-0.4593@249a1fbf0286b40e7f1ed687a8ae396997bf7dc6 — BSD-3-Clause (https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593)",
        "mms-lid: Xenova/mms-lid-126@0a867d6b271b76c068b2ce43f7ecebb76c58205d — CC-BY-NC-4.0 (https://huggingface.co/facebook/mms-lid-126)",
        "voxlingua-lid: beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx@746b6a8f7ec7687f637470086a401e77414bf02e — Apache-2.0 (https://huggingface.co/speechbrain/lang-id-voxlingua107-ecapa)",
        "",
        "LICENSE WARNINGS:",
        "- %s" % MMS_WARNING,
        "",
    ]
    files["licenses/NOTICE.txt"] = "\n".join(notice_lines).encode("utf-8")
    return manifest, files


def make_fixture(parent, name="wave-classifiers/v1", manifest=None, files=None):
    default_manifest, default_files = base_fixture()
    if manifest is None:
        manifest = default_manifest
    if files is None:
        files = default_files
    source = os.path.join(parent, name)
    os.makedirs(source)
    for rel, data in files.items():
        write_bytes(os.path.join(source, rel), data)
    manifest_path = os.path.join(source, "manifest.json")
    if isinstance(manifest, bytes):
        write_bytes(manifest_path, manifest)
    else:
        with open(manifest_path, "w", encoding="utf-8") as handle:
            json.dump(manifest, handle, indent=2)
            handle.write("\n")
    return source


def read_manifest(source):
    with open(os.path.join(source, "manifest.json"), "r", encoding="utf-8") as handle:
        return json.load(handle)


def write_manifest(source, manifest):
    with open(os.path.join(source, "manifest.json"), "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2)
        handle.write("\n")


def tar_allowed_history(path):
    """Return every header typeflag/magic in a raw tar, independently of tarfile."""
    flags = []
    magics = []
    with open(path, "rb") as handle:
        while True:
            block = handle.read(512)
            if len(block) != 512:
                break
            if not any(block):
                break
            magics.append(block[257:265])
            flags.append(block[156:157])
            size = int(block[124:136].rstrip(b"\x00 ").lstrip(b" ") or b"0", 8)
            handle.seek(((size + 511) // 512) * 512, 1)
    return flags, magics


class WavePackageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="fiio-wave-package-")
        self.addCleanup(self.tmp.cleanup)

    def make(self, name="pkg", manifest=None, files=None):
        return make_fixture(self.tmp.name, name=name, manifest=manifest, files=files)

    def test_verifies_package_and_writes_ustar_tar_with_root(self):
        source = self.make()
        package = package_wave_models.verify_package(source, "full")
        self.assertEqual(package["profile"], "full")
        self.assertEqual(len(package["models"]), 3)
        self.assertEqual(len(package["files"]), 10)
        tar_path = os.path.join(self.tmp.name, "fiio-disc-host-models.tar")
        package_wave_models.write_tar(tar_path, package)
        flags, magics = tar_allowed_history(tar_path)
        self.assertTrue(flags)
        self.assertTrue(all(magic == b"ustar\x0000" for magic in magics), magics)
        self.assertTrue(all(flag in (b"0", b"\x00", b"5") for flag in flags), flags)
        with tarfile.open(tar_path, "r:") as archive:
            members = archive.getmembers()
            names = [member.name.rstrip("/") for member in members]
            self.assertIn("wave-classifiers", names)
            self.assertIn("wave-classifiers/v1", names)
            self.assertIn("wave-classifiers/v1/manifest.json", names)
            self.assertIn(
                "wave-classifiers/v1/weights/beginning-ai/"
                "speechbrain-lang-id-voxlingua107-ecapa-onnx/model.onnx",
                names,
            )
            for member in members:
                self.assertTrue(member.isdir() or member.isfile(), member.name)
            for rel in package["files"]:
                member = archive.getmember("wave-classifiers/v1/" + rel)
                with open(package["files"][rel]["source"], "rb") as handle:
                    expected_bytes = handle.read()
                self.assertEqual(archive.extractfile(member).read(), expected_bytes)
        extracted = os.path.join(self.tmp.name, "extracted")
        os.makedirs(extracted)
        subprocess.run(["tar", "-xf", tar_path, "-C", extracted], check=True)
        with open(os.path.join(source, "runtime/transformers.min.js"), "rb") as handle:
            expected = handle.read()
        with open(
            os.path.join(extracted, "wave-classifiers/v1/runtime/transformers.min.js"), "rb"
        ) as handle:
            self.assertEqual(handle.read(), expected)
        listing = subprocess.run(["tar", "-tf", tar_path], check=True, stdout=subprocess.PIPE, text=True).stdout
        self.assertIn("wave-classifiers/v1/manifest.json", listing)
        self.assertIn("wave-classifiers/v1/licenses/NOTICE.txt", listing)
        # Deterministic output: fixed metadata and sorted entries.
        second = os.path.join(self.tmp.name, "second.tar")
        package_wave_models.write_tar(second, package)
        with open(tar_path, "rb") as first_handle, open(second, "rb") as second_handle:
            self.assertEqual(first_handle.read(), second_handle.read())

    def test_cli_verifies_and_fails_on_mismatch(self):
        source = self.make()
        out = os.path.join(self.tmp.name, "out.tar")
        result = subprocess.run(
            [sys.executable, PACKAGE_SCRIPT, "--source", source, "--profile", "full", "--output", out],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(os.path.isfile(out))
        self.assertIn("Wave model archive ready", result.stdout)
        bad = os.path.join(self.tmp.name, "bad")
        bad_source = make_fixture(bad)
        files = base_fixture()[1]
        data = files["runtime/transformers.min.js"]
        write_bytes(os.path.join(bad_source, "runtime/transformers.min.js"), b"X" * len(data))
        result = subprocess.run(
            [sys.executable, PACKAGE_SCRIPT, "--source", bad_source, "--profile", "full"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("sha256", result.stderr)

    def test_zip_and_tar_trees_match_and_web_tar_is_checked(self):
        source = self.make()
        stage = os.path.join(self.tmp.name, "stage")
        app = os.path.join(stage, "fiio-disc-host")
        shutil.copytree(source, os.path.join(app, "models/wave-classifiers/v1"))
        write_bytes(os.path.join(app, "web/index.html"), b"<html>host</html>\n")
        write_bytes(os.path.join(app, "web/assets/app.js"), b"console.log(1)\n")
        zip_path = os.path.join(self.tmp.name, "fiio-disc-host.zip")
        subprocess.run(["zip", "-r", "-q", "-X", zip_path, "fiio-disc-host"], cwd=stage, check=True)
        listing = subprocess.run(["unzip", "-l", zip_path], check=True, stdout=subprocess.PIPE, text=True).stdout
        self.assertIn("fiio-disc-host/models/wave-classifiers/v1/manifest.json", listing)

        tar_path = os.path.join(self.tmp.name, "fiio-disc-host-models.tar")
        package = package_wave_models.verify_package(source, "full")
        package_wave_models.write_tar(tar_path, package)

        compare = os.path.join(self.tmp.name, "compare")
        os.makedirs(os.path.join(compare, "zip"))
        os.makedirs(os.path.join(compare, "tar"))
        subprocess.run(
            ["unzip", "-q", zip_path, "fiio-disc-host/models/wave-classifiers/v1/*", "-d", os.path.join(compare, "zip")],
            check=True,
        )
        subprocess.run(["tar", "-xf", tar_path, "-C", os.path.join(compare, "tar")], check=True)
        result = subprocess.run(
            [
                "diff",
                "-qr",
                os.path.join(compare, "zip/fiio-disc-host/models/wave-classifiers/v1"),
                os.path.join(compare, "tar/wave-classifiers/v1"),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        web_dir = os.path.join(self.tmp.name, "web")
        write_bytes(os.path.join(web_dir, "index.html"), b"<html>host</html>\n")
        write_bytes(os.path.join(web_dir, "assets/app.js"), b"console.log(1)\n")
        web_tar = os.path.join(self.tmp.name, "fiio-disc-host-web.tar")
        subprocess.run(
            ["tar", "-C", web_dir, "--format=ustar", "-cf", web_tar, "."],
            check=True,
        )
        web_listing = subprocess.run(["tar", "-tf", web_tar], check=True, stdout=subprocess.PIPE, text=True).stdout
        self.assertNotIn("models", web_listing)
        result = subprocess.run(
            [sys.executable, WEB_SCRIPT, web_tar],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Web archive verified", result.stdout)

    def assert_package_fails(self, source, needle):
        with self.assertRaises(package_wave_models.PackageError) as caught:
            package_wave_models.verify_package(source, "full")
        self.assertIn(needle, str(caught.exception))
        out = os.path.join(os.path.dirname(source), "should-not-exist.tar")
        result = subprocess.run(
            [sys.executable, PACKAGE_SCRIPT, "--source", source, "--profile", "full", "--output", out],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(os.path.exists(out))

    def test_rejects_manifest_and_runtime_problems(self):
        cases = []

        def manifest_case(name, mutate, needle):
            def run(case_name):
                source = self.make(case_name)
                manifest = read_manifest(source)
                mutate(manifest)
                write_manifest(source, manifest)
                return source
            cases.append((name, lambda: run(name), needle))

        manifest_case("wrong profile", lambda m: m.__setitem__("profile", "lite"), "profile is lite, expected full")
        manifest_case("bad format", lambda m: m.__setitem__("format", "other"), "expected format")
        manifest_case("bad version", lambda m: m.__setitem__("version", 2), "expected format")
        manifest_case("bad runtime name", lambda m: m["runtime"].__setitem__("name", "other"), "runtime must be")
        manifest_case("bad runtime version", lambda m: m["runtime"].__setitem__("version", "3.5.1"), "runtime must be")
        manifest_case("bad onnx package", lambda m: m["runtime"]["onnx"].__setitem__("package", "other"), "onnxruntime-web")
        manifest_case("bad onnx version", lambda m: m["runtime"]["onnx"].__setitem__("version", "1.0"), "onnx must be")
        manifest_case("bad onnx license", lambda m: m["runtime"]["onnx"].__setitem__("license", "Apache-2.0"), "onnx must be")
        manifest_case("non-commercial flag missing", lambda m: m["models"][1]["license"].pop("nonCommercial"), "nonCommercial")
        manifest_case(
            "non-commercial warning missing",
            lambda m: m.__setitem__("warnings", []),
            "NON-COMMERCIAL warning",
        )
        manifest_case(
            "unsafe declared path",
            lambda m: m["models"][0]["files"][0].__setitem__("path", "../escape"),
            "unsafe path",
        )
        manifest_case(
            "duplicate declared path",
            lambda m: m["models"][0]["files"].append(dict(m["models"][0]["files"][0])),
            "duplicate declared file",
        )
        manifest_case(
            "onnx model without labels",
            lambda m: m["models"][2].__setitem__(
                "files", [item for item in m["models"][2]["files"] if not item["path"].endswith("labels.json")]
            ),
            "needs labels.json",
        )
        manifest_case(
            "declared bytes wrong",
            lambda m: m["models"][0]["files"][0].__setitem__("bytes", 999999),
            "expected 999999 bytes",
        )
        manifest_case(
            "declared sha wrong",
            lambda m: m["runtime"]["files"][0].__setitem__("sha256", "0" * 64),
            "sha256",
        )
        for name, setup, needle in cases:
            with self.subTest(name=name):
                source = setup()
                self.assert_package_fails(source, needle)

    def test_rejects_package_file_and_notice_problems(self):
        def fresh(name):
            return self.make(name)

        with self.subTest(name="bad json"):
            source = fresh("bad-json")
            write_bytes(os.path.join(source, "manifest.json"), b"{not json")
            self.assert_package_fails(source, "manifest.json")

        with self.subTest(name="missing runtime file"):
            source = fresh("missing-runtime")
            os.unlink(os.path.join(source, "runtime/onnxruntime-wasm.mjs"))
            self.assert_package_fails(source, "missing package files")

        with self.subTest(name="missing license file"):
            source = fresh("missing-license")
            os.unlink(os.path.join(source, "licenses/OnnxRuntime-MIT.txt"))
            self.assert_package_fails(source, "missing package files")

        with self.subTest(name="same-size runtime file changed"):
            source = fresh("changed-runtime")
            path = os.path.join(source, "runtime/onnxruntime-wasm.mjs")
            with open(path, "rb") as handle:
                data = handle.read()
            write_bytes(path, b"X" * len(data))
            self.assert_package_fails(source, "sha256")

        with self.subTest(name="changed license content"):
            source = fresh("changed-license")
            path = os.path.join(source, "licenses/OnnxRuntime-MIT.txt")
            with open(path, "rb") as handle:
                data = handle.read()
            write_bytes(path, data.upper())
            self.assert_package_fails(source, "sha256")

        with self.subTest(name="extra file"):
            source = fresh("extra")
            write_bytes(os.path.join(source, "weights/extra.bin"), b"extra")
            self.assert_package_fails(source, "unexpected package files")

        with self.subTest(name="missing notice"):
            source = fresh("missing-notice")
            os.unlink(os.path.join(source, "licenses/NOTICE.txt"))
            self.assert_package_fails(source, "missing package files")

        with self.subTest(name="notice missing model line"):
            source = fresh("notice-model")
            path = os.path.join(source, "licenses/NOTICE.txt")
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read().replace("mms-lid: Xenova/mms-lid-126", "mms-lid: other")
            write_bytes(path, text.encode("utf-8"))
            self.assert_package_fails(source, "missing model notice")

        with self.subTest(name="notice missing warning section"):
            source = fresh("notice-warning")
            path = os.path.join(source, "licenses/NOTICE.txt")
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read().replace("LICENSE WARNINGS:", "WARNINGS:")
            write_bytes(path, text.encode("utf-8"))
            self.assert_package_fails(source, "LICENSE WARNINGS")

        with self.subTest(name="notice missing non-commercial wording"):
            source = fresh("notice-nc")
            path = os.path.join(source, "licenses/NOTICE.txt")
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read().replace("NON-COMMERCIAL USE ONLY", "check license")
            write_bytes(path, text.encode("utf-8"))
            self.assert_package_fails(source, "non-commercial warning")

        with self.subTest(name="symlink in source"):
            source = fresh("symlink")
            outside = os.path.join(self.tmp.name, "outside.txt")
            write_bytes(outside, b"outside")
            path = os.path.join(source, "runtime/onnxruntime-wasm.mjs")
            os.unlink(path)
            os.symlink(outside, path)
            self.assert_package_fails(source, "symlink")

    def test_accepts_lite_profile_when_explicitly_allowed(self):
        manifest, files = base_fixture()
        manifest["profile"] = "lite"
        manifest["defaultLidAdapter"] = "voxlingua-lid"
        manifest["models"] = [manifest["models"][0], manifest["models"][2]]
        manifest["warnings"] = []
        for model in manifest["models"]:
            for entry in model["files"]:
                files.setdefault(entry["path"], b"")
        files["licenses/NOTICE.txt"] = (
            "Wave classifier model package\n"
            "Profile: lite; default LID adapter: voxlingua-lid\n"
            "transformers.js 3.5.2 — Apache-2.0\n"
            "onnxruntime-web %s — MIT\n"
            "ast-audioset: Xenova/ast-finetuned-audioset-10-10-0.4593@249a1fbf0286b40e7f1ed687a8ae396997bf7dc6 — BSD-3-Clause (https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593)\n"
            "voxlingua-lid: beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx@746b6a8f7ec7687f637470086a401e77414bf02e — Apache-2.0 (https://huggingface.co/speechbrain/lang-id-voxlingua107-ecapa)\n"
            % ONNX_VERSION
        ).encode("utf-8")
        # Drop MMS weight from the source tree as well.
        files.pop("weights/Xenova/mms-lid-126/onnx/model_quantized.onnx")
        source = self.make("lite", manifest=manifest, files=files)
        package = package_wave_models.verify_package(source, "lite")
        self.assertEqual(package["profile"], "lite")
        with self.assertRaises(package_wave_models.PackageError):
            package_wave_models.verify_package(source, "full")

    def test_web_bundle_limits_format_and_models_rules(self):
        self.assertEqual(check_web_bundle.MAX_ENTRIES, 512)
        self.assertEqual(check_web_bundle.MAX_FILE_BYTES, 4 * 1024 * 1024)
        self.assertEqual(check_web_bundle.MAX_TOTAL_BYTES, 32 * 1024 * 1024)

        def make_web_tar(name, files, symlink=False):
            folder = os.path.join(self.tmp.name, name)
            os.makedirs(folder, exist_ok=True)
            for rel, data in files.items():
                write_bytes(os.path.join(folder, rel), data)
            tar_path = os.path.join(self.tmp.name, name + ".tar")
            if symlink:
                with tarfile.open(tar_path, "w", format=tarfile.USTAR_FORMAT) as archive:
                    for rel, data in files.items():
                        path = os.path.join(folder, rel)
                        archive.add(path, arcname="./" + rel)
                    link = os.path.join(folder, "link.js")
                    os.symlink("index.html", link)
                    archive.add(link, arcname="./link.js")
            else:
                subprocess.run(["tar", "-C", folder, "--format=ustar", "-cf", tar_path, "."], check=True)
            return tar_path

        good = make_web_tar("web-good", {"index.html": b"<html/>\n", "assets/app.js": b"js\n"})
        summary = check_web_bundle.verify_web_bundle(good)
        self.assertGreaterEqual(summary["entries"], 3)
        self.assertEqual(summary["bytes"], len(b"<html/>\n") + len(b"js\n"))

        with_models = make_web_tar(
            "web-models",
            {"index.html": b"<html/>\n", "models/wave-classifiers/v1/manifest.json": b"{}\n"},
        )
        with self.assertRaises(check_web_bundle.BundleError) as caught:
            check_web_bundle.verify_web_bundle(with_models)
        self.assertIn("models", str(caught.exception))

        missing_index = make_web_tar("web-no-index", {"assets/app.js": b"js\n"})
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(missing_index)

        empty_index = make_web_tar("web-empty-index", {"index.html": b""})
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(empty_index)

        symlink_tar = make_web_tar("web-symlink", {"index.html": b"<html/>\n"}, symlink=True)
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(symlink_tar)

        too_big = make_web_tar("web-big", {"index.html": b"<html/>\n", "big.js": b"x" * 20})
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(too_big, max_file=10)
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(too_big, max_total=10)
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(good, max_entries=1)

        pax = os.path.join(self.tmp.name, "web-pax.tar")
        with tarfile.open(pax, "w", format=tarfile.PAX_FORMAT) as archive:
            path = os.path.join(self.tmp.name, "web-good", "index.html")
            archive.add(path, arcname="./index.html")
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(pax)

        truncated = os.path.join(self.tmp.name, "web-truncated.tar")
        with open(good, "rb") as handle:
            data = handle.read()
        write_bytes(truncated, data[:600])
        with self.assertRaises(check_web_bundle.BundleError):
            check_web_bundle.verify_web_bundle(truncated)

    def test_host_install_docs_and_updates_list_reset_cover_wave_models(self):
        with open(
            os.path.join(ROOT, "webapp", "docs", "wave-classifiers.md"),
            "r",
            encoding="utf-8",
        ) as handle:
            docs = handle.read()
        for needle in (
            "Transition from an old OTA",
            "Manual install from the ZIP",
            "Local dev",
            "Free card space",
            "Failure, recovery and retry",
            "fiio-disc-host-models.tar",
            "Install / restore models",
            "apps/fiio-disc-host/models/wave-classifiers/v1",
            "2.31 GiB",
            "Retry",
        ):
            self.assertIn(needle, docs)
        with open(os.path.join(ROOT, "app", "src", "ui.c"), "r", encoding="utf-8") as handle:
            ui = handle.read()
        # Returning from the manual/error screens to the normal Updates list
        # must clear the manual screen's 12 px top padding as well as restore
        # the bottom padding, while the manual screen keeps its own padding.
        self.assertIn(
            "    lv_obj_set_style_pad_top(updates_list, 0, 0);\n"
            "    lv_obj_set_style_pad_bottom(updates_list, 75, 0);\n",
            ui,
        )
        self.assertIn("lv_obj_set_style_pad_top(updates_list, 12, 0);", ui)

    def test_release_wiring_covers_asset_upload_artifact_and_branches(self):
        with open(os.path.join(ROOT, ".github", "workflows", "build.yml"), "r", encoding="utf-8") as handle:
            workflow = handle.read()
        with open(os.path.join(ROOT, "scripts", "ci", "tag_and_release.sh"), "r", encoding="utf-8") as handle:
            release_script = handle.read()
        self.assertIn("package_wave_models.py", workflow)
        self.assertIn("--profile full", workflow)
        self.assertIn("check_web_bundle.py", workflow)
        self.assertIn("test_wave_models_package.py", workflow)
        self.assertIn("diff -qr", workflow)
        self.assertIn("fiio-disc-host-models.tar", workflow)
        upload_pos = workflow.index("gh release upload")
        create_pos = workflow.index("gh release create")
        self.assertIn("fiio-disc-host-models.tar", workflow[upload_pos:create_pos])
        self.assertIn("fiio-disc-host-models.tar", workflow[create_pos:])
        artifact_pos = workflow.index("Upload build artifact")
        release_pos = workflow.index("Create GitHub Release")
        self.assertIn("fiio-disc-host-models.tar", workflow[artifact_pos:release_pos])
        self.assertIn("fiio-disc-host-models.tar", release_script)
        self.assertIn("fiio-disc-host-models.tar", release_script[release_script.index("assets=("):])
        self.assertNotIn("pages.yml", workflow[workflow.index("package_wave_models.py"):])


if __name__ == "__main__":
    unittest.main()
