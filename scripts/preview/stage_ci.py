"""Select the managed README preview files for CI artifacts.

Only files from the frozen manifest in readme_assets.py are copied; extra
capture frames produced by capture.py or Playwright never leave the runner.

  python scripts/preview/stage_ci.py en  --source <frames>      --out <dir>
  python scripts/preview/stage_ci.py ru  --source <frames>/ru   --out <dir>
  python scripts/preview/stage_ci.py web --source <shots>       --out <dir>
"""
from __future__ import annotations

import argparse
import os
import shutil
import stat
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import cli_io  # noqa: E402
import readme_assets as assets  # noqa: E402

GROUPS = {
    "en": tuple(
        path for path in assets.EXPECTED_PATHS
        if path.startswith("preview/")
        and not path.startswith("preview/ru/")
        and path.endswith(".png")
    ),
    "ru": tuple(
        path for path in assets.EXPECTED_PATHS
        if path.startswith("preview/ru/")
    ),
    "web": tuple(
        path for path in assets.EXPECTED_PATHS
        if path.endswith(".jpg")
    ),
}


def _relative_name(manifest_path: str, group: str) -> str:
    if group == "ru":
        if not manifest_path.startswith("preview/ru/"):
            raise assets.PreviewError(f"not a Russian preview path: {manifest_path}")
        return manifest_path[len("preview/ru/"):]
    if not manifest_path.startswith("preview/"):
        raise assets.PreviewError(f"not a preview path: {manifest_path}")
    return manifest_path[len("preview/"):]


def _check_regular(source: Path, source_root: Path, label: str) -> None:
    try:
        info = os.lstat(source)
    except OSError as exc:
        raise assets.PreviewError(f"{label}: missing staged file: {exc}") from exc
    if stat.S_ISLNK(info.st_mode):
        raise assets.PreviewError(f"{label}: symlinks are not allowed")
    if not stat.S_ISREG(info.st_mode):
        raise assets.PreviewError(f"{label}: not a regular file")
    real_root = os.path.realpath(source_root)
    real_file = os.path.realpath(source)
    if os.path.commonpath([real_root, real_file]) != real_root:
        raise assets.PreviewError(f"{label}: path escapes source directory")


def stage(group: str, source_dir, out_dir) -> list:
    """Copy exactly the manifest files for group into a fresh output dir."""
    if group not in GROUPS:
        raise assets.PreviewError(f"unknown group: {group}")
    source_root = Path(source_dir)
    out_dir = Path(out_dir)
    if os.path.islink(source_root):
        raise assets.PreviewError(f"source directory must not be a symlink: {source_root}")
    if not source_root.is_dir():
        raise assets.PreviewError(f"source directory does not exist: {source_root}")
    if os.path.islink(out_dir):
        raise assets.PreviewError(f"output directory must not be a symlink: {out_dir}")
    if out_dir.exists():
        if not out_dir.is_dir():
            raise assets.PreviewError(f"output path is not a directory: {out_dir}")
        if any(out_dir.iterdir()):
            raise assets.PreviewError(f"output directory must be empty: {out_dir}")

    out_dir.parent.mkdir(parents=True, exist_ok=True)
    temp_dir = Path(tempfile.mkdtemp(prefix=f".{out_dir.name}.tmp-",
                                     dir=str(out_dir.parent)))
    try:
        staged = []
        for manifest_path in GROUPS[group]:
            name = _relative_name(manifest_path, group)
            assets.validate_relative_path(name)
            source = source_root / name
            _check_regular(source, source_root, manifest_path)
            if manifest_path.endswith(".png"):
                assets.validate_png(source, manifest_path)
            elif manifest_path.endswith(".jpg"):
                assets.validate_jpeg(source, manifest_path)
            else:
                raise assets.PreviewError(f"{manifest_path}: unsupported extension")
            shutil.copyfile(str(source), str(temp_dir / name))
            staged.append(name)
        if out_dir.exists():
            out_dir.rmdir()
        os.replace(str(temp_dir), str(out_dir))
        temp_dir = None
        return staged
    finally:
        if temp_dir is not None:
            shutil.rmtree(str(temp_dir), ignore_errors=True)


def main(argv=None) -> int:
    cli_io.configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="group", required=True)
    for group in GROUPS:
        part = sub.add_parser(group)
        part.add_argument("--source", required=True)
        part.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    try:
        staged = stage(args.group, args.source, args.out)
    except assets.PreviewError as exc:
        print(f"stage_ci: {exc}", file=sys.stderr)
        return 1
    print(f"staged {len(staged)} files ({args.group}) into {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
