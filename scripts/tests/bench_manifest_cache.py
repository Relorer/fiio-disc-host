#!/usr/bin/env python3
"""Benchmark one warm incremental manifest update against a full card walk.

Creates a temporary synthetic tree with thousands of files, measures warm
single-file updates and forced full refreshes, and reports directory scan
counts plus an unrelated-directory probe. Uses only temporary data.
"""

from __future__ import annotations

import os
import statistics
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(__file__))
from manifest_cache_harness import ManifestCache  # noqa: E402

DIRS = 250
FILES_PER_DIR = 20
WARM_RUNS = 30
FULL_RUNS = 5


def write_file(path: str, data: bytes, mtime: int) -> None:
    with open(path, "wb") as handle:
        handle.write(data)
    os.utime(path, (mtime, mtime))


def summarize(values: list[float]) -> tuple[float, float, float]:
    return statistics.mean(values), statistics.median(values), max(values)


def main() -> int:
    cache = ManifestCache()
    try:
        with tempfile.TemporaryDirectory(prefix="manifest-bench-") as root:
            started = time.perf_counter()
            for folder in range(DIRS):
                directory = os.path.join(root, "Music", f"Album-{folder:03d}")
                os.makedirs(directory)
                for index in range(FILES_PER_DIR):
                    write_file(
                        os.path.join(directory, f"track-{index:02d}.mp3"),
                        b"x" * (32 + index),
                        1000 + index,
                    )
            fixture_ms = (time.perf_counter() - started) * 1000.0
            total_files = DIRS * FILES_PER_DIR
            total_dirs = 1 + 1 + DIRS  # root, Music, Album-*
            total_entries = total_files + total_dirs - 1  # root has no entry

            cold_meta, cold_ms = cache.measure_get(root)
            cold_status = cache.status(root)
            print("== synthetic tree ==")
            print(
                f"files={total_files} directories={total_dirs} "
                f"fixture_ms={fixture_ms:.1f}"
            )
            print(
                f"cold_full_build_ms={cold_ms:.3f} "
                f"internal_build_ms={cold_meta['build_ms']} "
                f"entries={cold_meta['entry_count']} "
                f"tracks={cold_meta['track_count']} "
                f"directory_scans={cold_status['directory_scans']}"
            )
            assert cold_meta["entry_count"] == total_entries
            assert cold_meta["track_count"] == total_files
            assert cold_status["directory_scans"] == total_dirs

            # Warmup update so page/cache allocations are steady.
            warm_path = os.path.join(root, "Music", "Album-000", "track-00.mp3")
            write_file(warm_path, b"warmup", 2000)
            cache.changed("/Music/Album-000/track-00.mp3")
            cache.measure_get(root)

            print("== warm single-file updates ==")
            warm_wall: list[float] = []
            warm_get: list[float] = []
            warm_internal: list[int] = []
            warm_scans: list[int] = []
            for index in range(WARM_RUNS):
                folder = (index + 1) % DIRS
                file_index = index % FILES_PER_DIR
                rel = f"/Music/Album-{folder:03d}/track-{file_index:02d}.mp3"
                payload = (f"warm-{index}-" * (index % 7 + 1)).encode()
                write_file(os.path.join(root, rel.lstrip("/")), payload, 3000 + index)
                before = cache.status(root)
                begin = time.perf_counter_ns()
                cache.changed(rel)
                meta, get_ms = cache.measure_get(root)
                total_ms = (time.perf_counter_ns() - begin) / 1_000_000.0
                after = cache.status(root)
                assert after["incremental_builds"] == before["incremental_builds"] + 1
                assert after["full_builds"] == before["full_builds"]
                assert meta["entry_count"] == total_entries
                warm_wall.append(total_ms)
                warm_get.append(get_ms)
                warm_internal.append(meta["build_ms"])
                warm_scans.append(after["directory_scans"] - before["directory_scans"])
            mean_wall, med_wall, max_wall = summarize(warm_wall)
            mean_get, med_get, max_get = summarize(warm_get)
            print(
                f"runs={WARM_RUNS} total_ms_mean={mean_wall:.3f} "
                f"median={med_wall:.3f} max={max_wall:.3f}"
            )
            print(
                f"get_ms_mean={mean_get:.3f} median={med_get:.3f} "
                f"max={max_get:.3f} internal_build_ms_max={max(warm_internal)}"
            )
            print(
                f"directory_scans_delta_min={min(warm_scans)} "
                f"mean={statistics.mean(warm_scans):.2f} max={max(warm_scans)}"
            )

            print("== forced full walks ==")
            full_wall: list[float] = []
            full_get: list[float] = []
            full_internal: list[int] = []
            full_scans: list[int] = []
            for index in range(FULL_RUNS):
                folder = index % DIRS
                rel = f"/Music/Album-{folder:03d}/track-01.mp3"
                write_file(
                    os.path.join(root, rel.lstrip("/")),
                    b"full-" * (index + 2),
                    4000 + index,
                )
                before = cache.status(root)
                begin = time.perf_counter_ns()
                cache.changed(rel)
                meta, get_ms = cache.measure_get(root, True)
                total_ms = (time.perf_counter_ns() - begin) / 1_000_000.0
                after = cache.status(root)
                assert after["full_builds"] == before["full_builds"] + 1
                assert after["incremental_builds"] == before["incremental_builds"]
                full_wall.append(total_ms)
                full_get.append(get_ms)
                full_internal.append(meta["build_ms"])
                full_scans.append(after["directory_scans"] - before["directory_scans"])
            fmean_wall, fmed_wall, fmax_wall = summarize(full_wall)
            fmean_get, fmed_get, fmax_get = summarize(full_get)
            print(
                f"runs={FULL_RUNS} total_ms_mean={fmean_wall:.3f} "
                f"median={fmed_wall:.3f} max={fmax_wall:.3f}"
            )
            print(
                f"get_ms_mean={fmean_get:.3f} median={fmed_get:.3f} "
                f"max={fmax_get:.3f} internal_build_ms_max={max(full_internal)}"
            )
            print(
                f"directory_scans_delta_min={min(full_scans)} "
                f"mean={statistics.mean(full_scans):.2f} max={max(full_scans)}"
            )
            print(
                f"speedup_total_mean={fmean_wall / mean_wall:.1f}x "
                f"speedup_get_mean={fmean_get / mean_get:.1f}x "
                f"scan_ratio_mean={statistics.mean(full_scans) / statistics.mean(warm_scans):.1f}x"
            )

            # Correctness oracle after the timed updates.
            final_rel = "/Music/Album-000/track-02.mp3"
            write_file(os.path.join(root, final_rel.lstrip("/")), b"oracle", 5000)
            cache.changed(final_rel)
            warm_final = cache.get(root)
            full_final = cache.get(root, True)
            assert warm_final.by_path == full_final.by_path
            assert warm_final.manifest["tracks"] == full_final.manifest["tracks"]
            assert warm_final.entry_count == full_final.entry_count
            print("== correctness ==")
            print("warm incremental entries match forced full walk entries")

            # Probe that an unrelated directory is not traversed.
            unrelated = os.path.join(root, "Music", f"Album-{DIRS - 1:03d}")
            stashed = unrelated + ".stashed"
            probe_path = os.path.join(root, "Music", "Album-000", "track-03.mp3")
            write_file(probe_path, b"probe", 5100)
            cache.changed("/Music/Album-000/track-03.mp3")
            before = cache.status(root)
            os.rename(unrelated, stashed)
            probe = cache.get(root)
            after = cache.status(root)
            delta = after["directory_scans"] - before["directory_scans"]
            unrelated_child = f"/Music/Album-{DIRS - 1:03d}/track-19.mp3"
            assert delta == 1
            assert unrelated_child in probe.by_path
            assert f"/Music/Album-{DIRS - 1:03d}.stashed" not in probe.by_path
            os.rename(stashed, unrelated)
            print("== unrelated directory probe ==")
            print(
                f"directory_scans_delta={delta} cached_unrelated_child_preserved=true "
                "unjournaled_unrelated_rename_not_observed=true"
            )

        with tempfile.TemporaryDirectory(prefix="manifest-bench-flat-") as flat_root:
            flat_dir = os.path.join(flat_root, "Flat")
            os.mkdir(flat_dir)
            flat_files = 19950
            for index in range(flat_files):
                write_file(
                    os.path.join(flat_dir, f"f{index:05d}.mp3"), b"x", 100 + index
                )
            flat_meta, flat_cold_ms = cache.measure_get(flat_root)
            target = os.path.join(flat_dir, "f00000.mp3")
            write_file(target, b"flat-updated", 9000)
            cache.changed("/Flat/f00000.mp3")
            before = cache.status(flat_root)
            flat_meta2, flat_warm_ms = cache.measure_get(flat_root)
            after = cache.status(flat_root)
            print("== flat 20k-entry folder ==")
            print(
                f"entries={flat_meta['entry_count']} "
                f"cold_full_ms={flat_cold_ms:.3f} "
                f"warm_update_ms={flat_warm_ms:.3f} "
                f"internal_build_ms={flat_meta2['build_ms']} "
                f"directory_scans_delta="
                f"{after['directory_scans'] - before['directory_scans']}"
            )
            assert flat_meta["entry_count"] == flat_files + 1
            assert after["incremental_builds"] == before["incremental_builds"] + 1
            assert after["directory_scans"] - before["directory_scans"] == 1
    finally:
        cache.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
