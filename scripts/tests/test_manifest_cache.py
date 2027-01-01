#!/usr/bin/env python3
"""Standalone deterministic tests for incremental native Host manifest caching.

Uses temporary synthetic trees only; no card, device or release assets.
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import threading

sys.path.insert(0, os.path.dirname(__file__))
from manifest_cache_harness import ManifestCache  # noqa: E402

PASS = 0


def ok(condition: bool, label: str) -> None:
    global PASS
    if not condition:
        raise AssertionError("FAIL: " + label)
    PASS += 1
    print("  ok   " + label)


def write_file(path: str, data: bytes, mtime: int | None = None) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(data)
    if mtime is not None:
        os.utime(path, (mtime, mtime))


def assert_entries_equal(actual, expected, label: str) -> None:
    a = actual.by_path
    e = expected.by_path
    ok(set(a) == set(e), label + ": same paths")
    for path in sorted(a):
        if a[path] != e[path]:
            raise AssertionError(
                f"FAIL: {label}: entry {path!r} differs: {a[path]!r} != {e[path]!r}"
            )
    ok(
        actual.manifest.get("tracks") == expected.manifest.get("tracks")
        and actual.entry_count == expected.entry_count
        and actual.track_count == expected.track_count
        and actual.truncated == expected.truncated,
        label + ": counts and truncated flag",
    )


def incremental_matches_full(cache: ManifestCache, root: str, label: str, max_scans: int | None = None):
    before = cache.status(root)
    inc = cache.get(root)
    after = cache.status(root)
    ok(after["incremental_builds"] == before["incremental_builds"] + 1,
       label + ": used incremental build")
    ok(after["full_builds"] == before["full_builds"], label + ": no full walk")
    scans = after["directory_scans"] - before["directory_scans"]
    if max_scans is not None:
        ok(scans <= max_scans, f"{label}: directory scans {scans} <= {max_scans}")
    ok(int(inc.manifest["revision"]) == after["revision"],
       label + ": snapshot revision matches status")
    ok(inc.etag.endswith(f'-{after["revision"]}"'), label + ": ETag carries revision")
    ok(inc.build_ms == after["last_build_ms"],
       label + ": build_ms matches status after rendering")
    ok(after["dirty"] is False, label + ": dirty cleared")
    full = cache.get(root, True)
    assert_entries_equal(inc, full, label)
    ok(int(full.manifest["revision"]) > int(inc.manifest["revision"]),
       label + ": forced refresh advances revision")
    full_status = cache.status(root)
    ok(full.build_ms == full_status["last_build_ms"],
       label + ": forced build_ms matches status after rendering")
    return inc


def expect_full_fallback(cache: ManifestCache, root: str, label: str) -> None:
    before = cache.status(root)
    snap = cache.get(root)
    after = cache.status(root)
    ok(after["full_builds"] == before["full_builds"] + 1,
       label + ": full fallback build")
    ok(after["incremental_builds"] == before["incremental_builds"],
       label + ": no incremental build")
    ok(after["dirty"] is False, label + ": dirty cleared")
    ok(len(snap.entries) == after["entry_count"], label + ": status entry count")
    return snap


def test_main_tree(cache: ManifestCache, root: str) -> None:
    print("== cold build and warm hits ==")
    os.makedirs(os.path.join(root, "Music", "Album"))
    os.makedirs(os.path.join(root, "Music", "Other"))
    os.makedirs(os.path.join(root, "Empty"))
    os.makedirs(os.path.join(root, ".hidden-dir"))
    os.makedirs(os.path.join(root, "System Volume Information"))
    write_file(os.path.join(root, "Music", "Album", "song.mp3"), b"one", 1000)
    write_file(os.path.join(root, "Music", "Album", "note.txt"), b"text", 1001)
    write_file(
        os.path.join(root, "Music", "Album", 'weird "quote" \\ é 100%.mp3'),
        b"two",
        1002,
    )
    write_file(os.path.join(root, "Music", "Other", "track.flac"), b"three", 1003)
    write_file(os.path.join(root, "root.wav"), b"four", 1004)
    write_file(os.path.join(root, ".hidden.mp3"), b"hidden", 1005)
    write_file(os.path.join(root, ".hidden-dir", "inside.mp3"), b"hidden", 1006)
    write_file(
        os.path.join(root, "System Volume Information", "secret.mp3"), b"hidden", 1007
    )

    cold = cache.get(root)
    paths = set(cold.by_path)
    ok(cold.manifest["root"] == "/", "cold: root is /")
    ok(cold.manifest["revision"] == "1", "cold: revision is 1")
    ok(cold.manifest["tracks"] == 4, "cold: track count")
    ok(cold.truncated is False, "cold: not truncated")
    ok(
        paths
        == {
            "/Music",
            "/Music/Album",
            "/Music/Album/song.mp3",
            "/Music/Album/note.txt",
            '/Music/Album/weird "quote" \\ é 100%.mp3',
            "/Music/Other",
            "/Music/Other/track.flac",
            "/Empty",
            "/root.wav",
        },
        "cold: visible paths only",
    )
    ok(cold.by_path["/Music"]["is_dir"] == 1, "cold: directory flag")
    ok(cold.by_path["/root.wav"]["size"] == 4, "cold: file size")
    status = cache.status(root)
    ok(cold.etag == f'"{status["card_id"]}-1"', "cold: ETag format")
    ok(status["cached"] is True and status["dirty"] is False, "cold: cached status")
    ok(status["full_builds"] == 1 and status["incremental_builds"] == 0,
       "cold: full build counted")

    before = cache.status(root)
    warmed = cache.get(root)
    after = cache.status(root)
    ok(after["cache_hits"] == before["cache_hits"] + 1, "warm: cache hit")
    ok(after["directory_scans"] == before["directory_scans"], "warm: no directory scan")
    ok(warmed.etag == cold.etag and warmed.manifest == cold.manifest,
       "warm: same snapshot")

    print("== single filesystem changes ==")
    target = os.path.join(root, "Music", "Album", "song.mp3")
    write_file(target, b"much larger song", 2000)
    os.utime(os.path.join(root, "Music", "Album"), (2100, 2100))
    cache.changed("/Music/Album/song.mp3")
    updated = incremental_matches_full(cache, root, "update file", max_scans=1)
    ok(updated.by_path["/Music/Album/song.mp3"]["size"] == len(b"much larger song"),
       "update: new file size")
    ok(updated.by_path["/Music/Album"]["mtime"] == 2100,
       "update: ancestor metadata refreshed")
    ok(
        updated.by_path["/Music"]["mtime"]
        == int(os.stat(os.path.join(root, "Music")).st_mtime),
        "update: ancestor directory entry matches filesystem",
    )

    new_file = os.path.join(root, "Music", "Album", "added.ogg")
    write_file(new_file, b"ogg", 2200)
    cache.changed("/Music/Album/added.ogg")
    snap = incremental_matches_full(cache, root, "create file", max_scans=1)
    ok("/Music/Album/added.ogg" in snap.by_path, "create: file present")

    os.unlink(new_file)
    cache.changed("/Music/Album/added.ogg")
    snap = incremental_matches_full(cache, root, "delete file", max_scans=1)
    ok("/Music/Album/added.ogg" not in snap.by_path, "delete: file gone")

    new_dir = os.path.join(root, "NewDir")
    os.mkdir(new_dir)
    cache.changed("/NewDir")
    snap = incremental_matches_full(cache, root, "MKCOL directory", max_scans=2)
    ok(snap.by_path["/NewDir"]["is_dir"] == 1, "MKCOL: directory present")

    print("== coalesced batch and nested creation ==")
    os.mkdir(os.path.join(root, "Batch"))
    write_file(os.path.join(root, "Batch", "a.flac"), b"a", 3000)
    write_file(os.path.join(root, "Batch", "b.txt"), b"b", 3001)
    cache.changed("/Batch")
    cache.changed("/Batch/a.flac")
    cache.changed("/Batch/a.flac")  # duplicate coalesces
    cache.changed("/Batch/b.txt")
    batch_snap = incremental_matches_full(cache, root, "batch create", max_scans=2)
    ok("/Batch/a.flac" in batch_snap.by_path and "/Batch/b.txt" in batch_snap.by_path,
       "batch: all entries present")

    print("== moves and copies ==")
    old = os.path.join(root, "Music", "Album", "note.txt")
    moved = os.path.join(root, "Music", "Other", "note-renamed.txt")
    os.rename(old, moved)
    cache.changed("/Music/Album/note.txt", "/Music/Other/note-renamed.txt")
    snap = incremental_matches_full(cache, root, "MOVE across folders", max_scans=2)
    ok("/Music/Album/note.txt" not in snap.by_path, "MOVE: old path gone")
    ok(snap.by_path["/Music/Other/note-renamed.txt"]["size"] == 4, "MOVE: new path present")

    same_old = os.path.join(root, "Music", "Album", "added-again.mp3")
    same_new = os.path.join(root, "Music", "Album", "renamed.mp3")
    write_file(same_old, b"same", 3100)
    cache.changed("/Music/Album/added-again.mp3")
    cache.get(root)
    os.rename(same_old, same_new)
    cache.changed("/Music/Album/added-again.mp3", "/Music/Album/renamed.mp3")
    snap = incremental_matches_full(cache, root, "MOVE same folder", max_scans=1)
    ok("/Music/Album/added-again.mp3" not in snap.by_path, "MOVE same: old gone")
    ok("/Music/Album/renamed.mp3" in snap.by_path, "MOVE same: new present")

    os.makedirs(os.path.join(root, "MoveSrc", "Sub"))
    write_file(os.path.join(root, "MoveSrc", "Sub", "deep.mp3"), b"deep", 3200)
    cache.changed("/MoveSrc")
    cache.get(root)
    os.rename(os.path.join(root, "MoveSrc"), os.path.join(root, "Music", "MovedDir"))
    cache.changed("/MoveSrc", "/Music/MovedDir")
    snap = incremental_matches_full(cache, root, "MOVE directory tree", max_scans=4)
    ok("/MoveSrc" not in snap.by_path and "/MoveSrc/Sub" not in snap.by_path,
       "MOVE dir: old tree gone")
    ok("/Music/MovedDir/Sub/deep.mp3" in snap.by_path, "MOVE dir: new tree present")

    copy_file = os.path.join(root, "CopyFile.flac")
    shutil.copyfile(os.path.join(root, "Music", "Other", "track.flac"), copy_file)
    cache.changed("/CopyFile.flac")
    snap = incremental_matches_full(cache, root, "COPY file", max_scans=1)
    ok("/CopyFile.flac" in snap.by_path, "COPY file: present")

    copy_dir = os.path.join(root, "Music", "AlbumCopy")
    shutil.copytree(os.path.join(root, "Music", "Album"), copy_dir)
    cache.changed("/Music/AlbumCopy")
    snap = incremental_matches_full(cache, root, "COPY directory tree", max_scans=2)
    ok("/Music/AlbumCopy/renamed.mp3" in snap.by_path, "COPY dir: nested file present")

    shutil.rmtree(copy_dir)
    cache.changed("/Music/AlbumCopy")
    snap = incremental_matches_full(cache, root, "DELETE recursive directory", max_scans=1)
    ok("/Music/AlbumCopy/renamed.mp3" not in snap.by_path,
       "DELETE dir: subtree removed")

    print("== escaped and non-ASCII names ==")
    weird_dir = os.path.join(root, 'Weird "Quote" \\ Dir é')
    weird_name = 'line\nbreak\t"x" 100%.mp3'
    write_file(os.path.join(weird_dir, weird_name), b"weird", 3300)
    cache.changed('/Weird "Quote" \\ Dir é')
    weird_snap = incremental_matches_full(cache, root, "special names", max_scans=2)
    weird_path = '/Weird "Quote" \\ Dir é/' + weird_name
    ok(
        weird_path in weird_snap.by_path
        and weird_snap.by_path[weird_path]["name"] == weird_name,
        "special names: path and name round-trip through JSON",
    )

    print("== unrelated directory is not walked ==")
    before = cache.status(root)
    probe_target = os.path.join(root, "Music", "Album", "renamed.mp3")
    write_file(probe_target, b"probe-update", 3400)
    hidden_dir = os.path.join(root, "Music", "MovedDir")
    stash_dir = os.path.join(root, "Music", "MovedDir.stashed")
    trigger = os.path.join(root, "root.wav")
    write_file(trigger, b"trigger", 3401)
    cache.changed("/root.wav")
    os.rename(hidden_dir, stash_dir)  # unjournaled: only a full walk could notice
    snap_with_unrelated = cache.get(root)
    after = cache.status(root)
    ok(after["directory_scans"] - before["directory_scans"] == 1,
       "unrelated: only root directory was read for a root file update")
    ok("/Music/MovedDir/Sub/deep.mp3" in snap_with_unrelated.by_path,
       "unrelated: cached subtree preserved (not walked)")
    ok("/Music/MovedDir.stashed" not in snap_with_unrelated.by_path,
       "unrelated: unjournaled rename not discovered")
    os.rename(stash_dir, hidden_dir)
    cache.changed("/Music/Album/renamed.mp3")
    incremental_matches_full(cache, root, "restore probe update", max_scans=1)

    print("== snapshot immutability and references ==")
    pointer_a, snap_a = cache.get_raw(root)
    bytes_a = snap_a.meta["data_bytes"]
    write_file(os.path.join(root, "snapshot-new.mp3"), b"snapshot", 3500)
    cache.changed("/snapshot-new.mp3")
    pointer_b, snap_b = cache.get_raw(root)
    ok("/snapshot-new.mp3" in snap_b.by_path, "immutable: new snapshot has new file")
    ok("/snapshot-new.mp3" not in snap_a.by_path, "immutable: old snapshot view unchanged")
    ok(pointer_a.contents.data != pointer_b.contents.data, "immutable: separate buffers")
    ok(bytes_a == snap_a.meta["data_bytes"], "immutable: old bytes unchanged")
    cache.release(pointer_a)
    cache.release(pointer_b)
    cached_again = cache.get(root)
    ok("/snapshot-new.mp3" in cached_again.by_path, "immutable: current snapshot retained")

    print("== unknown invalidation and malformed changes fall back ==")
    write_file(os.path.join(root, "unjournaled.txt"), b"truth", 3600)
    cache.invalidate()
    snap = expect_full_fallback(cache, root, "unknown invalidate")
    ok("/unjournaled.txt" in snap.by_path, "unknown invalidate: sees unjournaled file")

    bad_paths = [None, "", "relative.txt", "/Music/", "/Music/../x", "/", "/a//b"]
    for index, bad in enumerate(bad_paths):
        marker = f"/bad-{index}.txt"
        write_file(os.path.join(root, marker.lstrip("/")), b"x", 3700 + index)
        cache.changed(bad)
        snap = expect_full_fallback(cache, root, f"malformed {bad!r}")
        ok(marker in snap.by_path, f"malformed {bad!r}: full walk added marker")
        # Next ordinary request stays warm and incremental again.
        write_file(os.path.join(root, "after-bad.mp3"), b"y", 3800 + index)
        cache.changed("/after-bad.mp3")
        incremental_matches_full(cache, root, f"recover after {bad!r}", max_scans=1)


def test_flat_large(cache: ManifestCache) -> None:
    print("== flat 20k-entry directory updates in linear/log time ==")
    import time

    with tempfile.TemporaryDirectory(prefix="manifest-flat-") as root:
        flat = os.path.join(root, "Flat")
        os.mkdir(flat)
        file_count = 19950
        for index in range(file_count):
            fd = os.open(
                os.path.join(flat, f"f{index:05d}.mp3"),
                os.O_CREAT | os.O_WRONLY,
                0o644,
            )
            os.close(fd)
        cold = cache.get(root)
        ok(cold.truncated is False, "flat: warm snapshot complete")
        ok(cold.entry_count == file_count + 1, "flat: exact entry count")
        cold_scans = cache.status(root)["directory_scans"]
        target = os.path.join(flat, "f00000.mp3")
        write_file(target, b"updated-flat-entry", 6000)
        cache.changed("/Flat/f00000.mp3")
        before = cache.status(root)
        start = time.perf_counter()
        snap = cache.get(root)
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        after = cache.status(root)
        ok(after["incremental_builds"] == before["incremental_builds"] + 1,
           "flat: incremental update used")
        ok(after["full_builds"] == before["full_builds"],
           "flat: no full walk")
        ok(after["directory_scans"] - before["directory_scans"] == 1,
           "flat: exactly one directory refresh")
        ok(after["directory_scans"] >= cold_scans,
           "flat: scan counter preserved")
        ok(snap.entry_count == file_count + 1, "flat: entry count unchanged")
        ok(snap.by_path["/Flat/f00000.mp3"]["size"] == len(b"updated-flat-entry"),
           "flat: updated entry visible")
        ok(snap.build_ms == after["last_build_ms"],
           "flat: build_ms includes rendering")
        ok(elapsed_ms < 1500.0,
           f"flat: 20k refresh stayed fast ({elapsed_ms:.1f} ms)")
        print(f"  info flat 19951-entry incremental get {elapsed_ms:.1f} ms")
        full = cache.get(root, True)
        assert_entries_equal(snap, full, "flat")


def test_deep_tree(cache: ManifestCache) -> None:
    print("== deep tree near the manifest depth and PATH_MAX limits ==")
    with tempfile.TemporaryDirectory(prefix="manifest-deep-") as root:
        segments = [f"d{level:02d}_" + "x" * 20 for level in range(1, 24)]
        current = root
        for segment in segments:
            current = os.path.join(current, segment)
            os.mkdir(current)
        leaf_name = "leaf-file.mp3"
        leaf = os.path.join(current, leaf_name)
        write_file(leaf, b"deep", 7000)
        leaf_path = "/" + "/".join(segments + [leaf_name])
        ok(len(os.path.join(root, leaf_path.lstrip("/"))) < 1024,
           "deep: synthetic path fits platform PATH_MAX")
        before_cold = cache.status(root)
        cold = cache.get(root)
        after_cold = cache.status(root)
        ok(cold.entry_count == len(segments) + 1, "deep: expected entry count")
        ok(leaf_path in cold.by_path, "deep: deepest file listed")
        ok(after_cold["directory_scans"] - before_cold["directory_scans"]
           == 1 + len(segments),
           "deep: full walk scanned each level")

        write_file(leaf, b"deeper-updated", 7100)
        cache.changed(leaf_path)
        snap = incremental_matches_full(cache, root, "deep leaf update", max_scans=1)
        ok(snap.by_path[leaf_path]["size"] == len(b"deeper-updated"),
           "deep: leaf update visible")

        # Add a branch halfway down and journal both parent and a descendant;
        # the parent subtree scan covers the descendant (batch coalescing).
        base_path = os.path.join(root, *segments[:10])
        new_tail = [f"n{level:02d}_" + "y" * 20 for level in range(11, 24)]
        current = base_path
        for segment in new_tail:
            current = os.path.join(current, segment)
            os.mkdir(current)
        new_leaf_name = "new-leaf.mp3"
        write_file(os.path.join(current, new_leaf_name), b"branch", 7200)
        new_top = "/" + "/".join(segments[:10] + new_tail[:1])
        new_leaf = "/" + "/".join(segments[:10] + new_tail + [new_leaf_name])
        cache.changed(new_top)
        cache.changed(new_leaf)
        snap = incremental_matches_full(
            cache, root, "deep branch batch", max_scans=1 + len(new_tail)
        )
        ok(new_leaf in snap.by_path, "deep: new deep leaf listed")
        ok(snap.by_path[new_leaf]["size"] == len(b"branch"),
           "deep: new deep leaf metadata correct")
        ok(snap.entry_count == cold.entry_count + len(new_tail) + 1,
           "deep: new branch entries counted")


def test_journal_overflow(cache: ManifestCache) -> None:
    print("== journal overflow ==")
    with tempfile.TemporaryDirectory(prefix="manifest-overflow-") as root:
        write_file(os.path.join(root, "base.mp3"), b"base", 100)
        cache.get(root)
        for index in range(530):
            write_file(os.path.join(root, f"f{index:04d}.mp3"), b"x", 200 + index)
            cache.changed(f"/f{index:04d}.mp3")
        snap = expect_full_fallback(cache, root, "journal overflow")
        ok(len(snap.entries) == 531, "journal overflow: all synthetic files present")
        ok(snap.manifest["tracks"] == 531, "journal overflow: track count")
        ok(snap.truncated is False, "journal overflow: not truncated")


def test_truncation(cache: ManifestCache) -> None:
    print("== truncated cache always falls back to a full walk ==")
    with tempfile.TemporaryDirectory(prefix="manifest-truncated-") as root:
        for index in range(20010):
            fd = os.open(
                os.path.join(root, f"t{index:05d}.mp3"),
                os.O_CREAT | os.O_WRONLY,
                0o644,
            )
            os.close(fd)
        cold = cache.get(root)
        ok(cold.truncated is True, "truncation: cold snapshot marked truncated")
        ok(cold.entry_count == 20000, "truncation: entry limit honored")
        write_file(os.path.join(root, "one-more.txt"), b"x", 123)
        cache.changed("/one-more.txt")
        snap = expect_full_fallback(cache, root, "truncated base")
        ok(snap.truncated is True, "truncation: fallback remains truncated")
        ok(snap.entry_count == 20000, "truncation: fallback still capped")


def test_change_during_build(cache: ManifestCache) -> None:
    print("== changes reported during a build are not lost ==")
    with tempfile.TemporaryDirectory(prefix="manifest-during-build-") as root:
        for folder in range(80):
            for index in range(25):
                write_file(
                    os.path.join(root, f"dir{folder:03d}", f"f{index:02d}.mp3"),
                    b"x",
                    100 + index,
                )
        cache.get(root)
        result: dict = {}

        def forced_builder() -> None:
            result["snap"] = cache.get(root, True)

        thread = threading.Thread(target=forced_builder)
        thread.start()
        saw_building = False
        last_scans = 0
        scans_monotonic = True
        # Wait for the full build to be active, then make a journaled change.
        for _ in range(200000):
            status_now = cache.status(root)
            if status_now["directory_scans"] < last_scans:
                scans_monotonic = False
            last_scans = status_now["directory_scans"]
            if status_now["building"]:
                saw_building = True
                break
        write_file(os.path.join(root, "dir000", "during-build.mp3"), b"late", 777)
        cache.changed("/dir000/during-build.mp3")
        ok(scans_monotonic, "during build: status scan counts stay monotonic")
        thread.join()
        ok("snap" in result, "during build: forced build completed")
        after = cache.status(root)
        if saw_building:
            ok(True, "during build: mutation overlapped active build")
        else:
            # Builds can finish before the observer runs; the next get still
            # must apply the journaled change.
            print("  note build finished before overlap was observed")
        ordinary = cache.get(root)
        ok("/dir000/during-build.mp3" in ordinary.by_path,
           "during build: journaled change preserved")
        full = cache.get(root, True)
        assert_entries_equal(ordinary, full, "during build")


def test_card_changes(cache: ManifestCache) -> None:
    print("== card and root changes ==")
    with tempfile.TemporaryDirectory(prefix="manifest-card-a-") as root_a:
        write_file(os.path.join(root_a, "a.mp3"), b"a", 100)
        cache.get(root_a)
        with tempfile.TemporaryDirectory(prefix="manifest-card-b-") as root_b:
            write_file(os.path.join(root_b, "b.mp3"), b"b", 200)
            snap = expect_full_fallback(cache, root_b, "root change")
            ok(set(snap.by_path) == {"/b.mp3"}, "root change: new root entries")

        # Same root path with a different underlying directory inode (card swap).
        backup = root_a + "-old"
        os.rename(root_a, backup)
        os.mkdir(root_a)
        try:
            write_file(os.path.join(root_a, "swapped.mp3"), b"c", 300)
            snap = expect_full_fallback(cache, root_a, "card swap")
            ok(set(snap.by_path) == {"/swapped.mp3"}, "card swap: rebuilt from new card")
        finally:
            shutil.rmtree(root_a, ignore_errors=True)
            os.rename(backup, root_a)


def test_concurrency(cache: ManifestCache) -> None:
    print("== concurrent readers, writers and refcounts ==")
    with tempfile.TemporaryDirectory(prefix="manifest-concurrent-") as root:
        for folder in range(4):
            for index in range(25):
                write_file(
                    os.path.join(root, f"d{folder}", f"f{index}.mp3"),
                    b"initial",
                    100 + index,
                )
        cache.get(root)
        errors: list[BaseException] = []
        stop = threading.Event()

        def reader() -> None:
            try:
                while not stop.is_set():
                    snap = cache.get(root)
                    if snap.manifest.get("root") != "/":
                        raise AssertionError("bad concurrent snapshot")
            except BaseException as exc:  # pragma: no cover - failure path
                errors.append(exc)

        threads = [threading.Thread(target=reader) for _ in range(3)]
        for thread in threads:
            thread.start()
        try:
            for round_index in range(40):
                folder = round_index % 4
                path = os.path.join(root, f"d{folder}", f"f{round_index % 25}.mp3")
                write_file(path, f"round-{round_index}".encode(), 500 + round_index)
                cache.changed(f"/d{folder}/f{round_index % 25}.mp3")
                snap = cache.get(root)
                expected = f"round-{round_index}".encode()
                if snap.by_path[f"/d{folder}/f{round_index % 25}.mp3"]["size"] != len(
                    expected
                ):
                    raise AssertionError("concurrent update lost")
        finally:
            stop.set()
            for thread in threads:
                thread.join()
        if errors:
            raise errors[0]
        # One last update must not be lost even if builds overlapped it.
        write_file(os.path.join(root, "d0", "final.mp3"), b"final", 999)
        cache.changed("/d0/final.mp3")
        final = cache.get(root)
        ok("/d0/final.mp3" in final.by_path, "concurrency: final change present")
        full = cache.get(root, True)
        assert_entries_equal(final, full, "concurrency final")


def main() -> int:
    cache = ManifestCache()
    try:
        with tempfile.TemporaryDirectory(prefix="manifest-tree-") as root:
            test_main_tree(cache, root)
        test_flat_large(cache)
        test_deep_tree(cache)
        test_journal_overflow(cache)
        test_truncation(cache)
        test_change_during_build(cache)
        test_card_changes(cache)
        test_concurrency(cache)
    finally:
        cache.close()
    print(f"PASS {PASS} manifest cache checks")
    return 0


if __name__ == "__main__":
    sys.exit(main())
