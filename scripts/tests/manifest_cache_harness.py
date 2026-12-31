#!/usr/bin/env python3
"""Build and load app/src/manifest_cache.c as a standalone test library.

The helper uses only temporary synthetic trees and never touches a real card.
"""

from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys
import tempfile

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SOURCE = os.path.join(REPO_ROOT, "app", "src", "manifest_cache.c")
INCLUDE_DIR = os.path.join(REPO_ROOT, "app", "src")


class ManifestSnapshotStruct(ctypes.Structure):
    _fields_ = [
        ("data", ctypes.c_void_p),
        ("length", ctypes.c_size_t),
        ("revision", ctypes.c_uint64),
        ("updated_at_ms", ctypes.c_uint64),
        ("build_ms", ctypes.c_uint64),
        ("entry_count", ctypes.c_size_t),
        ("track_count", ctypes.c_size_t),
        ("truncated", ctypes.c_bool),
        ("device_id", ctypes.c_char * 32),
        ("card_id", ctypes.c_char * 32),
        ("etag", ctypes.c_char * 64),
        ("refcount", ctypes.c_int),
    ]


class ManifestStatusStruct(ctypes.Structure):
    _fields_ = [
        ("device_id", ctypes.c_char * 32),
        ("card_id", ctypes.c_char * 32),
        ("etag", ctypes.c_char * 64),
        ("revision", ctypes.c_uint64),
        ("updated_at_ms", ctypes.c_uint64),
        ("last_build_ms", ctypes.c_uint64),
        ("entry_count", ctypes.c_size_t),
        ("track_count", ctypes.c_size_t),
        ("truncated", ctypes.c_bool),
        ("cached", ctypes.c_bool),
        ("dirty", ctypes.c_bool),
        ("building", ctypes.c_bool),
        ("cache_hits", ctypes.c_uint64),
        ("cache_misses", ctypes.c_uint64),
        ("full_builds", ctypes.c_uint64),
        ("incremental_builds", ctypes.c_uint64),
        ("directory_scans", ctypes.c_uint64),
    ]


def _decode_c_string(raw: bytes) -> str:
    return raw.split(b"\0", 1)[0].decode("utf-8", "surrogateescape")


class Snapshot:
    def __init__(self, meta: dict, manifest: dict):
        self.meta = meta
        self.manifest = manifest
        self.entries = manifest.get("entries", [])

    @property
    def by_path(self) -> dict:
        return {entry["path"]: entry for entry in self.entries}

    @property
    def etag(self) -> str:
        return self.meta["etag"]

    @property
    def revision(self) -> int:
        return self.meta["revision"]

    @property
    def entry_count(self) -> int:
        return self.meta["entry_count"]

    @property
    def track_count(self) -> int:
        return self.meta["track_count"]

    @property
    def truncated(self) -> bool:
        return self.meta["truncated"]

    @property
    def build_ms(self) -> int:
        return self.meta["build_ms"]

    @property
    def length(self) -> int:
        return self.meta["length"]


class ManifestCache:
    def __init__(self, library_path: str | None = None):
        self._tempdir = None
        if library_path is None:
            self._tempdir = tempfile.mkdtemp(prefix="manifest-cache-build-")
            suffix = ".dylib" if sys.platform == "darwin" else ".so"
            library_path = os.path.join(self._tempdir, "libmanifest_cache" + suffix)
            shared_flag = "-dynamiclib" if sys.platform == "darwin" else "-shared"
            compiler = os.environ.get("CC", "cc")
            command = [
                compiler,
                "-O2",
                "-g",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-pthread",
                "-D_GNU_SOURCE",
                "-fPIC",
                shared_flag,
                "-I",
                INCLUDE_DIR,
                SOURCE,
                "-o",
                library_path,
            ]
            subprocess.run(command, check=True)
        self.library_path = library_path
        self.lib = ctypes.CDLL(library_path)
        self.lib.manifest_cache_init.argtypes = []
        self.lib.manifest_cache_init.restype = None
        self.lib.manifest_cache_invalidate.argtypes = []
        self.lib.manifest_cache_invalidate.restype = None
        self.lib.manifest_cache_changed.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        self.lib.manifest_cache_changed.restype = None
        self.lib.manifest_cache_get.argtypes = [ctypes.c_char_p, ctypes.c_bool]
        self.lib.manifest_cache_get.restype = ctypes.POINTER(ManifestSnapshotStruct)
        self.lib.manifest_snapshot_release.argtypes = [
            ctypes.POINTER(ManifestSnapshotStruct)
        ]
        self.lib.manifest_snapshot_release.restype = None
        self.lib.manifest_cache_status.argtypes = [
            ctypes.c_char_p,
            ctypes.POINTER(ManifestStatusStruct),
        ]
        self.lib.manifest_cache_status.restype = None
        self.lib.manifest_cache_device_id.argtypes = []
        self.lib.manifest_cache_device_id.restype = ctypes.c_char_p
        self.lib.manifest_cache_init()

    @staticmethod
    def _enc(path: str | None) -> bytes | None:
        if path is None:
            return None
        return path.encode("utf-8", "surrogateescape")

    def changed(self, vpath: str | None, second_vpath: str | None = None) -> None:
        self.lib.manifest_cache_changed(self._enc(vpath), self._enc(second_vpath))

    def invalidate(self) -> None:
        self.lib.manifest_cache_invalidate()

    def status(self, root: str) -> dict:
        raw = ManifestStatusStruct()
        self.lib.manifest_cache_status(self._enc(root), ctypes.byref(raw))
        return {
            "device_id": _decode_c_string(raw.device_id),
            "card_id": _decode_c_string(raw.card_id),
            "etag": _decode_c_string(raw.etag),
            "revision": raw.revision,
            "updated_at_ms": raw.updated_at_ms,
            "last_build_ms": raw.last_build_ms,
            "entry_count": raw.entry_count,
            "track_count": raw.track_count,
            "truncated": bool(raw.truncated),
            "cached": bool(raw.cached),
            "dirty": bool(raw.dirty),
            "building": bool(raw.building),
            "cache_hits": raw.cache_hits,
            "cache_misses": raw.cache_misses,
            "full_builds": raw.full_builds,
            "incremental_builds": raw.incremental_builds,
            "directory_scans": raw.directory_scans,
        }

    def get_raw(self, root: str, force_rebuild: bool = False):
        pointer = self.lib.manifest_cache_get(
            self._enc(root), ctypes.c_bool(force_rebuild)
        )
        if not pointer:
            raise RuntimeError("manifest_cache_get returned NULL")
        value = pointer.contents
        data = ctypes.string_at(value.data, value.length)
        manifest = json.loads(data.decode("utf-8"))
        meta = {
            "length": value.length,
            "revision": value.revision,
            "updated_at_ms": value.updated_at_ms,
            "build_ms": value.build_ms,
            "entry_count": value.entry_count,
            "track_count": value.track_count,
            "truncated": bool(value.truncated),
            "device_id": _decode_c_string(value.device_id),
            "card_id": _decode_c_string(value.card_id),
            "etag": _decode_c_string(value.etag),
            "data_bytes": data,
        }
        return pointer, Snapshot(meta, manifest)

    def get(self, root: str, force_rebuild: bool = False) -> Snapshot:
        pointer, snapshot = self.get_raw(root, force_rebuild)
        self.lib.manifest_snapshot_release(pointer)
        return snapshot

    def measure_get(self, root: str, force_rebuild: bool = False):
        """Call get/release without JSON parsing; returns (meta, elapsed_ms)."""
        import time

        encoded = self._enc(root)
        start = time.perf_counter_ns()
        pointer = self.lib.manifest_cache_get(
            encoded, ctypes.c_bool(force_rebuild)
        )
        elapsed_ns = time.perf_counter_ns() - start
        if not pointer:
            raise RuntimeError("manifest_cache_get returned NULL")
        value = pointer.contents
        meta = {
            "length": value.length,
            "revision": value.revision,
            "build_ms": value.build_ms,
            "entry_count": value.entry_count,
            "track_count": value.track_count,
            "truncated": bool(value.truncated),
            "etag": _decode_c_string(value.etag),
        }
        self.lib.manifest_snapshot_release(pointer)
        return meta, elapsed_ns / 1_000_000.0

    def release(self, pointer) -> None:
        self.lib.manifest_snapshot_release(pointer)

    def close(self) -> None:
        if self._tempdir:
            import shutil

            shutil.rmtree(self._tempdir, ignore_errors=True)
            self._tempdir = None


if __name__ == "__main__":
    # Tiny smoke check when loaded directly.
    cache = ManifestCache()
    with tempfile.TemporaryDirectory(prefix="manifest-smoke-") as root:
        with open(os.path.join(root, "a.mp3"), "wb") as handle:
            handle.write(b"audio")
        snap = cache.get(root)
        print(json.dumps(snap.manifest, indent=2))
        print(cache.status(root))
    cache.close()
