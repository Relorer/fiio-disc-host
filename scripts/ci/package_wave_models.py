#!/usr/bin/env python3
"""Verify a prepared wave model package and pack it as a ustar release asset.

The release job prepares the full package with `npm run prepare:wave-models`
and app/Makefile copies the same directory into the card ZIP. Before anything
is published this script checks the package manifest, every declared file,
size, SHA-256, NOTICE, license files and runtime, then writes
fiio-disc-host-models.tar with root wave-classifiers/v1/ using only regular
files and directories. Any mismatch fails the build.
"""

import argparse
import hashlib
import json
import os
import re
import stat
import sys
import tarfile
import tempfile

ROOT = "wave-classifiers/v1"
RUNTIME_NAME = "transformers"
RUNTIME_VERSION = "3.5.2"
ONNX_PACKAGE = "onnxruntime-web"
ONNX_VERSION = "1.22.0-dev.20250409-89f8206ba4"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
CHUNK = 1024 * 1024


class PackageError(Exception):
    pass


def fail(message):
    raise PackageError(message)


def check_relative_path(value, label):
    if not isinstance(value, str) or not value:
        fail("%s: path must be a non-empty string" % label)
    if "\x00" in value or "\\" in value or value.startswith("/"):
        fail("%s: unsafe path %r" % (label, value))
    parts = value.split("/")
    if any(not part or part in (".", "..") for part in parts):
        fail("%s: unsafe path %r" % (label, value))
    return value


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_regular(path, label):
    try:
        info = os.lstat(path)
    except OSError as error:
        fail("%s: %s" % (label, error))
    if not stat.S_ISREG(info.st_mode):
        fail("%s: not a regular file" % label)
    return info


def parse_declared_list(value, label):
    if not isinstance(value, list) or not value:
        fail("%s: expected a non-empty file list" % label)
    entries = []
    for index, entry in enumerate(value):
        item_label = "%s[%d]" % (label, index)
        if not isinstance(entry, dict):
            fail("%s: expected an object" % item_label)
        path = check_relative_path(entry.get("path"), item_label)
        size = entry.get("bytes")
        if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
            fail("%s (%s): bytes must be a positive integer" % (label, path))
        digest = entry.get("sha256")
        if not isinstance(digest, str) or not SHA256_RE.match(digest):
            fail("%s (%s): sha256 must be 64 lowercase hex digits" % (label, path))
        entries.append({"path": path, "bytes": size, "sha256": digest})
    return entries


def check_text_field(value, label):
    if not isinstance(value, str) or not value.strip():
        fail("%s: expected a non-empty string" % label)
    return value


def validate_manifest(manifest, expected_profile):
    if not isinstance(manifest, dict):
        fail("manifest.json: expected a JSON object")
    if manifest.get("format") != "wave-model-package" or manifest.get("version") != 1:
        fail("manifest.json: expected format wave-model-package version 1")
    profile = check_text_field(manifest.get("profile"), "manifest.json profile")
    if expected_profile is not None and profile != expected_profile:
        fail("manifest.json: profile is %s, expected %s" % (profile, expected_profile))
    if "defaultLidAdapter" not in manifest:
        fail("manifest.json: defaultLidAdapter is required")
    lid = manifest.get("defaultLidAdapter")
    if lid is not None and not isinstance(lid, str):
        fail("manifest.json: defaultLidAdapter must be a string or null")
    warnings = manifest.get("warnings")
    if not isinstance(warnings, list) or not all(isinstance(item, str) for item in warnings):
        fail("manifest.json: warnings must be a list of strings")

    runtime = manifest.get("runtime")
    if not isinstance(runtime, dict):
        fail("manifest.json: runtime is required")
    if runtime.get("name") != RUNTIME_NAME or runtime.get("version") != RUNTIME_VERSION:
        fail("manifest.json: runtime must be transformers %s" % RUNTIME_VERSION)
    check_text_field(runtime.get("license"), "manifest.json runtime license")
    onnx = runtime.get("onnx")
    if not isinstance(onnx, dict) or onnx.get("package") != ONNX_PACKAGE:
        fail("manifest.json: runtime must pin onnxruntime-web")
    if onnx.get("version") != ONNX_VERSION or onnx.get("license") != "MIT":
        fail("manifest.json: runtime onnx must be %s with MIT license" % ONNX_VERSION)
    runtime_files = parse_declared_list(runtime.get("files"), "manifest.json runtime.files")
    runtime_licenses = parse_declared_list(runtime.get("licenses"), "manifest.json runtime.licenses")
    for entry in runtime_files:
        if not entry["path"].startswith("runtime/"):
            fail("manifest.json runtime.files: %s must be under runtime/" % entry["path"])
    for entry in runtime_licenses:
        if not entry["path"].startswith("licenses/") or entry["path"] == "licenses/NOTICE.txt":
            fail("manifest.json runtime.licenses: unsafe entry %s" % entry["path"])

    models = manifest.get("models")
    if not isinstance(models, list) or not models:
        fail("manifest.json: models must be a non-empty list")
    ids = set()
    declared = {}
    model_files = {}
    for index, model in enumerate(models):
        label = "manifest.json models[%d]" % index
        if not isinstance(model, dict):
            fail("%s: expected an object" % label)
        model_id = check_text_field(model.get("id"), label + " id")
        if model_id in ids:
            fail("manifest.json: duplicate model id %s" % model_id)
        ids.add(model_id)
        model_runtime = model.get("runtime")
        if model_runtime not in ("transformers", "onnx"):
            fail("manifest.json: model %s has unsupported runtime %r" % (model_id, model_runtime))
        check_text_field(model.get("repository"), "manifest.json model %s repository" % model_id)
        check_text_field(model.get("revision"), "manifest.json model %s revision" % model_id)
        check_text_field(model.get("dtype"), "manifest.json model %s dtype" % model_id)
        if model_runtime == "transformers":
            check_text_field(
                model.get("processorRepository"), "manifest.json model %s processorRepository" % model_id
            )
            check_text_field(model.get("processorRevision"), "manifest.json model %s processorRevision" % model_id)
        license_info = model.get("license")
        if not isinstance(license_info, dict):
            fail("manifest.json: model %s license is required" % model_id)
        for field in ("id", "name", "baseModel", "baseRevision", "baseLicense", "sourceUrl"):
            check_text_field(license_info.get(field), "manifest.json model %s license.%s" % (model_id, field))
        if str(license_info["id"]).strip().lower() == "cc-by-nc-4.0" and license_info.get("nonCommercial") is not True:
            fail("manifest.json: model %s CC-BY-NC-4.0 must set nonCommercial: true" % model_id)
        files = parse_declared_list(model.get("files"), "manifest.json model %s files" % model_id)
        for entry in files:
            if not entry["path"].startswith("weights/"):
                fail("manifest.json model %s: %s must be under weights/" % (model_id, entry["path"]))
        if model_runtime == "onnx" and not any(entry["path"].endswith("/labels.json") for entry in files):
            fail("manifest.json: onnx model %s needs labels.json" % model_id)
        model_files[model_id] = files
        for entry in files:
            if entry["path"] in declared:
                fail("manifest.json: duplicate declared file %s" % entry["path"])
            declared[entry["path"]] = entry

    for entry in runtime_files + runtime_licenses:
        if entry["path"] in declared:
            fail("manifest.json: duplicate declared file %s" % entry["path"])
        declared[entry["path"]] = entry
    if "manifest.json" in declared or "licenses/NOTICE.txt" in declared:
        fail("manifest.json: declared file collides with package metadata")

    for model in models:
        if model["license"].get("nonCommercial") is True:
            model_id = model["id"]
            if not any(model_id in item and "NON-COMMERCIAL" in item for item in warnings):
                fail("manifest.json: non-commercial model %s needs an explicit NON-COMMERCIAL warning" % model_id)

    return {
        "profile": profile,
        "default_lid": lid,
        "warnings": warnings,
        "runtime": runtime,
        "runtime_files": runtime_files,
        "runtime_licenses": runtime_licenses,
        "models": models,
        "model_files": model_files,
        "declared": declared,
    }


def check_notice(source, package):
    path = os.path.join(source, "licenses", "NOTICE.txt")
    read_regular(path, "licenses/NOTICE.txt")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError) as error:
        fail("licenses/NOTICE.txt: %s" % error)
    if "Wave classifier model package" not in text:
        fail("licenses/NOTICE.txt: missing package notice header")
    profile_line = "Profile: %s; default LID adapter: %s" % (
        package["profile"],
        package["default_lid"] if package["default_lid"] is not None else "none",
    )
    if profile_line not in text:
        fail("licenses/NOTICE.txt: missing %r" % profile_line)
    runtime = package["runtime"]
    required = [
        "transformers.js %s — %s" % (RUNTIME_VERSION, runtime["license"]),
        "onnxruntime-web %s — %s" % (runtime["onnx"]["version"], runtime["onnx"]["license"]),
    ]
    for fragment in required:
        if fragment not in text:
            fail("licenses/NOTICE.txt: missing %r" % fragment)
    for model in package["models"]:
        line = "%s: %s@%s — %s (%s)" % (
            model["id"],
            model["repository"],
            model["revision"],
            model["license"]["id"],
            model["license"]["sourceUrl"],
        )
        if line not in text:
            fail("licenses/NOTICE.txt: missing model notice %r" % line)
        if model["license"].get("nonCommercial") is True:
            if "NON-COMMERCIAL USE ONLY" not in text:
                fail("licenses/NOTICE.txt: missing non-commercial warning for %s" % model["id"])
    if package["warnings"]:
        if "LICENSE WARNINGS:" not in text:
            fail("licenses/NOTICE.txt: missing LICENSE WARNINGS section")
        for warning in package["warnings"]:
            if "- %s" % warning not in text:
                fail("licenses/NOTICE.txt: missing warning %r" % warning)
    return text


def scan_source(source):
    try:
        root_info = os.lstat(source)
    except OSError as error:
        fail("source package %s: %s" % (source, error))
    if not stat.S_ISDIR(root_info.st_mode):
        fail("source package %s is not a directory" % source)
    files = {}
    dirs = set()
    for root, dirnames, filenames in os.walk(source, topdown=True, followlinks=False):
        for name in list(dirnames):
            full = os.path.join(root, name)
            rel = os.path.relpath(full, source).replace(os.sep, "/")
            info = os.lstat(full)
            if stat.S_ISLNK(info.st_mode):
                fail("source package contains symlink %s" % rel)
            if not stat.S_ISDIR(info.st_mode):
                fail("source package contains non-directory %s" % rel)
            dirs.add(rel)
        for name in filenames:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, source).replace(os.sep, "/")
            info = os.lstat(full)
            if stat.S_ISLNK(info.st_mode):
                fail("source package contains symlink %s" % rel)
            if not stat.S_ISREG(info.st_mode):
                fail("source package contains non-regular file %s" % rel)
            files[rel] = full
    return files, dirs


def verify_package(source, expected_profile=None):
    source = os.path.abspath(source)
    actual_files, dirs = scan_source(source)
    manifest_path = os.path.join(source, "manifest.json")
    if "manifest.json" not in actual_files:
        fail("manifest.json: missing from package")
    read_regular(manifest_path, "manifest.json")
    try:
        with open(manifest_path, "r", encoding="utf-8") as handle:
            manifest = json.load(handle)
    except (OSError, UnicodeDecodeError, ValueError) as error:
        fail("manifest.json: %s" % error)
    package = validate_manifest(manifest, expected_profile)

    declared = package["declared"]
    expected_files = set(declared) | {"manifest.json", "licenses/NOTICE.txt"}
    missing = sorted(expected_files - set(actual_files))
    if missing:
        fail("missing package files: %s" % ", ".join(missing))
    extra = sorted(set(actual_files) - expected_files)
    if extra:
        fail("unexpected package files: %s" % ", ".join(extra))

    verified = {}
    for rel in sorted(expected_files):
        full = actual_files[rel]
        info = read_regular(full, rel)
        if rel in declared:
            entry = declared[rel]
            if info.st_size != entry["bytes"]:
                fail("%s: expected %d bytes, got %d" % (rel, entry["bytes"], info.st_size))
            digest = sha256_file(full)
            if digest != entry["sha256"]:
                fail("%s: sha256 %s does not match %s" % (rel, digest, entry["sha256"]))
        else:
            digest = sha256_file(full)
        verified[rel] = {"source": full, "bytes": info.st_size, "sha256": digest}

    check_notice(source, package)
    package["files"] = verified
    package["dirs"] = dirs
    package["source"] = source
    return package


def tar_dir_names(files):
    names = {"wave-classifiers", ROOT}
    for rel in files:
        parts = rel.split("/")
        for index in range(1, len(parts)):
            names.add(ROOT + "/" + "/".join(parts[:index]))
    return sorted(names)


def check_ustar_headers(path):
    with open(path, "rb") as handle:
        while True:
            block = handle.read(512)
            if len(block) != 512:
                fail("tar archive is truncated or has no end marker")
            if not any(block):
                return
            if block[257:263] != b"ustar\x00" or block[263:265] != b"00":
                fail("tar archive is not plain ustar")
            if block[156:157] not in (b"0", b"\x00", b"5"):
                fail("tar archive contains an entry that is not a regular file or directory")
            field = block[124:136].rstrip(b"\x00 ").lstrip(b" ")
            try:
                size = int(field or b"0", 8)
            except ValueError:
                fail("tar archive has an unreadable entry size")
            handle.seek(((size + 511) // 512) * 512, 1)


def verify_tar(tar_path, package):
    check_ustar_headers(tar_path)
    expected_dirs = set(tar_dir_names(package["files"]))
    expected_files = {ROOT + "/" + rel: item for rel, item in package["files"].items()}
    seen_dirs = set()
    seen_files = set()
    try:
        with tarfile.open(tar_path, "r:") as archive:
            for member in archive:
                name = member.name
                if member.isdir():
                    normalized = name.rstrip("/")
                    if normalized not in expected_dirs:
                        fail("tar archive has unexpected directory %s" % name)
                    if normalized in seen_dirs:
                        fail("tar archive repeats directory %s" % name)
                    seen_dirs.add(normalized)
                    continue
                if not member.isfile():
                    fail("tar archive entry %s is not a regular file or directory" % name)
                if name not in expected_files:
                    fail("tar archive has unexpected file %s" % name)
                if name in seen_files:
                    fail("tar archive repeats file %s" % name)
                seen_files.add(name)
                expected = expected_files[name]
                if member.size != expected["bytes"]:
                    fail("%s: tar size %d, expected %d" % (name, member.size, expected["bytes"]))
                stream = archive.extractfile(member)
                if stream is None:
                    fail("%s: tar entry has no data stream" % name)
                digest = hashlib.sha256()
                size = 0
                for chunk in iter(lambda: stream.read(CHUNK), b""):
                    size += len(chunk)
                    digest.update(chunk)
                if size != expected["bytes"]:
                    fail("%s: tar extracted %d bytes, expected %d" % (name, size, expected["bytes"]))
                if digest.hexdigest() != expected["sha256"]:
                    fail("%s: tar content hash differs from verified package" % name)
    except (OSError, tarfile.TarError) as error:
        fail("tar archive: %s" % error)
    if seen_dirs != expected_dirs:
        missing = sorted(expected_dirs - seen_dirs)
        fail("tar archive is missing directories: %s" % ", ".join(missing))
    if seen_files != set(expected_files):
        missing = sorted(set(expected_files) - seen_files)
        fail("tar archive is missing files: %s" % ", ".join(missing))


def write_tar(output, package):
    output = os.path.abspath(output)
    parent = os.path.dirname(output)
    if parent:
        os.makedirs(parent, exist_ok=True)
    handle, temp_path = tempfile.mkstemp(prefix=".wave-models-", suffix=".tar", dir=parent or ".")
    os.close(handle)
    try:
        try:
            with open(temp_path, "wb") as raw:
                with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as archive:
                    for name in tar_dir_names(package["files"]):
                        info = tarfile.TarInfo(name + "/")
                        info.type = tarfile.DIRTYPE
                        info.mode = 0o755
                        info.uid = 0
                        info.gid = 0
                        info.uname = ""
                        info.gname = ""
                        info.mtime = 0
                        archive.addfile(info)
                    for rel in sorted(package["files"]):
                        item = package["files"][rel]
                        info = tarfile.TarInfo(ROOT + "/" + rel)
                        info.type = tarfile.REGTYPE
                        info.mode = 0o644
                        info.uid = 0
                        info.gid = 0
                        info.uname = ""
                        info.gname = ""
                        info.mtime = 0
                        info.size = item["bytes"]
                        with open(item["source"], "rb") as data:
                            archive.addfile(info, data)
        except (OSError, tarfile.TarError, ValueError) as error:
            fail("cannot write tar archive: %s" % error)
        verify_tar(temp_path, package)
        os.replace(temp_path, output)
    except Exception:
        if os.path.exists(temp_path):
            os.unlink(temp_path)
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description="Verify and pack a prepared wave model package")
    parser.add_argument("--source", required=True, help="prepared wave-classifiers/v1 directory")
    parser.add_argument("--profile", help="required manifest profile (for example full)")
    parser.add_argument("--output", help="write the verified ustar archive to this path")
    args = parser.parse_args(argv)
    try:
        package = verify_package(args.source, args.profile)
        if args.output:
            write_tar(args.output, package)
        total = sum(item["bytes"] for item in package["files"].values())
        print(
            "Wave model package verified: profile %s, %d models, %d files, %d bytes"
            % (package["profile"], len(package["models"]), len(package["files"]), total)
        )
        for rel in sorted(package["files"]):
            print("  %s (%d bytes)" % (rel, package["files"][rel]["bytes"]))
        if args.output:
            print("Wave model archive ready: %s (ustar, root %s/)" % (args.output, ROOT))
        return 0
    except PackageError as error:
        print("wave models package: %s" % error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
