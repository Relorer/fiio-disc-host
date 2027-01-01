"""README preview assets: frozen manifest, assembler and verifier.

The root README.md and README.ru.md reference a managed set of preview
screenshots.  Non-managed assets (photos, icons and extra capture frames)
stay in the repository but are never published by the preview pipeline.

Managed set (45 unique files):
  * 21 English/shared PNGs: preview/<name>.png
  * 17 Russian PNGs: preview/ru/<name>.png
  * 7 shared JPEGs: preview/web-*.jpg

Links in the READMEs may be local (preview/...) or the exact published URL
prefix https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/...

CLI:
  python3 scripts/preview/readme_assets.py check --root .
      Check README.md and README.ru.md image references against the frozen
      per-language manifest.  Every managed frame must use its exact
      published URL (RAW_REPO_ROOT + path).  --links published|local|any
      selects the accepted link form (default: published); local and any
      exist for historical/original README revisions and tests.

  python3 scripts/preview/readme_assets.py assemble --en-dir DIR --ru-dir DIR --out preview
      Select the managed files from clean render directories into a fresh
      preview/ directory.  The English directory holds the root PNGs and the
      web JPEGs; the Russian directory holds the preview/ru PNGs.  Extra
      frames in either source directory are ignored.  Missing or invalid
      files, symlinks and path escapes abort the assembly; the output is only
      replaced after the complete set passes verification.

  python3 scripts/preview/readme_assets.py verify --dir preview
      Strictly verify a prepared preview/ directory: exactly the 45 expected
      files, no extras, missing files, symlinks or files outside the
      directory, PNGs are 360x360 RGBA with the circular mask, and JPEGs
      decode with normal (non-rotated) orientation.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import stat
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

import cli_io

RAW_REPO_ROOT = "https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/"
FUTURE_PREFIX = RAW_REPO_ROOT + "preview/"
PNG_SIZE = (360, 360)
PNG_MASK = Image.new("L", PNG_SIZE, 0)
ImageDraw.Draw(PNG_MASK).ellipse((0, 0, PNG_SIZE[0] - 1, PNG_SIZE[1] - 1), fill=255)

READMES = {
    "en": "README.md",
    "ru": "README.ru.md",
}

EN_PNGS = tuple(f"preview/{name}.png" for name in (
    "01-main-idle",
    "02-main-speed",
    "05-main-no-wifi",
    "07-drawer",
    "08-drawer-language",
    "09-drawer-connections",
    "10-drawer-access",
    "11-drawer-pin",
    "13-updates",
    "16-exit-dialog",
    "17-main-open-share",
    "18-pin-hidden",
    "19-qr",
    "20-menu",
    "21-mode",
    "22-wifi",
    "23-clients",
    "24-progress",
    "25-stats",
    "26-layouts",
    "27-usb",
))

RU_ONLY_PNGS = tuple(f"preview/ru/{name}.png" for name in (
    "05-main-no-wifi",
    "07-drawer",
    "08-drawer-language",
    "09-drawer-connections",
    "10-drawer-access",
    "11-drawer-pin",
    "13-updates",
    "16-exit-dialog",
    "17-main-open-share",
    "20-menu",
    "21-mode",
    "22-wifi",
    "23-clients",
    "24-progress",
    "25-stats",
    "26-layouts",
    "27-usb",
))

SHARED_IN_RU = (
    "preview/01-main-idle.png",
    "preview/02-main-speed.png",
    "preview/18-pin-hidden.png",
    "preview/19-qr.png",
)

SHARED_JPGS = tuple(f"preview/{name}.jpg" for name in (
    "web-albums-dark",
    "web-albums",
    "web-card",
    "web-phone",
    "web-podcasts",
    "web-stats",
    "web-wave",
))

EXPECTED_BY_LANG = {
    "en": tuple(sorted(EN_PNGS + SHARED_JPGS)),
    "ru": tuple(sorted(SHARED_IN_RU + RU_ONLY_PNGS + SHARED_JPGS)),
}

EXPECTED_PATHS = tuple(sorted(set(EXPECTED_BY_LANG["en"]) | set(EXPECTED_BY_LANG["ru"])))
EXPECTED_INSIDE_PATHS = tuple(path[len("preview/"):] for path in EXPECTED_PATHS)

IGNORED_REFERENCES = frozenset({
    "preview/icon.svg",
    "preview/hero-device.jpg",
})

_MARKDOWN_IMAGE = re.compile(
    r"!\[[^\]]*\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:\"[^\"]*\"|'[^']*'|\([^)]*\)))?\s*\)"
)
_HTML_IMAGE = re.compile(r"<img\b[^>]*>", re.IGNORECASE | re.DOTALL)
_HTML_SRC = re.compile(
    r"""\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))""",
    re.IGNORECASE,
)
_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


class PreviewError(Exception):
    """Raised when preview assets or README references violate the manifest."""


@dataclass(frozen=True)
class Reference:
    style: str
    path: str
    ignored: bool
    target: str = ""


def validate_relative_path(path: str) -> str:
    """Return a safe repository-relative POSIX path or raise PreviewError."""
    if not isinstance(path, str) or not path:
        raise PreviewError("empty preview path")
    if "\x00" in path or "\\" in path or path.startswith("/"):
        raise PreviewError(f"unsafe preview path: {path!r}")
    if any(ch in path for ch in "?#"):
        raise PreviewError(f"preview path must not contain query or fragment: {path!r}")
    parts = path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise PreviewError(f"preview path escapes its directory: {path!r}")
    if _SCHEME.match(path):
        raise PreviewError(f"preview path is not relative: {path!r}")
    return path


def extract_image_targets(text: str) -> list:
    """Extract Markdown and HTML image URLs in document order."""
    targets = []
    for match in _MARKDOWN_IMAGE.finditer(text):
        target = match.group(1).strip()
        if target.startswith("<") and target.endswith(">"):
            target = target[1:-1].strip()
        targets.append((match.start(), target))
    for tag in _HTML_IMAGE.finditer(text):
        src = _HTML_SRC.search(tag.group(0))
        if src:
            target = next(group for group in src.groups() if group is not None)
            targets.append((tag.start(), target))
    targets.sort(key=lambda item: item[0])
    return [target for _, target in targets]


def classify_target(target: str):
    """Classify one image target as a README preview Reference or external.

    Returns None for external badge images.  Local preview paths and the
    exact published prefix are recognized; other source URLs are rejected.
    """
    target = target.strip()
    if not target:
        raise PreviewError("empty image target")
    if target.startswith(FUTURE_PREFIX):
        path = validate_relative_path(target[len(RAW_REPO_ROOT):])
        if not path.startswith("preview/"):
            raise PreviewError(f"published preview must be under preview/: {target!r}")
        return Reference("published", path, path in IGNORED_REFERENCES, target)
    if target.startswith("https://raw.githubusercontent.com/"):
        raise PreviewError(
            f"unsupported raw URL (expected prefix {FUTURE_PREFIX}): {target!r}"
        )
    if target.startswith("./preview/"):
        target = target[2:]
    if target.startswith("preview/"):
        path = validate_relative_path(target)
        return Reference("local", path, path in IGNORED_REFERENCES, target)
    if target.startswith("//") or _SCHEME.match(target):
        return None
    raise PreviewError(f"unsupported local image target (expected preview/...): {target!r}")


def parse_readme_references(text: str) -> list:
    """Return preview References found in README Markdown/HTML image tags."""
    references = []
    for target in extract_image_targets(text):
        reference = classify_target(target)
        if reference is not None:
            references.append(reference)
    return references


def check_readmes(root, links: str = "published") -> list:
    """Return a list of README manifest errors (empty when valid)."""
    if links not in ("any", "local", "published"):
        raise PreviewError(f"unsupported links mode: {links!r}")
    root = Path(root)
    errors = []
    for lang, filename in READMES.items():
        readme = root / filename
        try:
            text = readme.read_text(encoding="utf-8")
        except OSError as exc:
            errors.append(f"{filename}: cannot read: {exc}")
            continue
        try:
            references = parse_readme_references(text)
        except PreviewError as exc:
            errors.append(f"{filename}: {exc}")
            continue
        for reference in references:
            if reference.ignored:
                if reference.style != "local":
                    errors.append(
                        f"{filename}: non-managed asset must stay local: {reference.path}"
                    )
            elif links != "any" and reference.style != links:
                errors.append(
                    f"{filename}: {reference.path} uses {reference.style} link, expected {links}"
                )
            elif reference.style == "published":
                expected_url = RAW_REPO_ROOT + reference.path
                if reference.target != expected_url:
                    errors.append(
                        f"{filename}: {reference.path} must use exact published URL "
                        f"{expected_url}, got {reference.target!r}"
                    )
            if reference.style == "local":
                candidate = root / reference.path
                if not candidate.is_file():
                    errors.append(
                        f"{filename}: local preview file is missing: {reference.path}"
                    )
        managed = {ref.path for ref in references if not ref.ignored}
        expected = set(EXPECTED_BY_LANG[lang])
        for path in sorted(expected - managed):
            errors.append(f"{filename}: missing managed preview reference: {path}")
        for path in sorted(managed - expected):
            errors.append(f"{filename}: unexpected managed preview reference: {path}")
    return errors


def _label(path: Path, label) -> str:
    return f"{label or path}: "


def validate_png(path: Path, label=None) -> None:
    """Verify a PNG is a decodable 360x360 RGBA image with the circular mask."""
    prefix = _label(path, label)
    try:
        with Image.open(path) as image:
            if image.format != "PNG":
                raise PreviewError(f"{prefix}expected PNG, got {image.format}")
            if image.size != PNG_SIZE:
                raise PreviewError(
                    f"{prefix}expected {PNG_SIZE[0]}x{PNG_SIZE[1]} PNG, got {image.size[0]}x{image.size[1]}"
                )
            if image.mode != "RGBA":
                raise PreviewError(f"{prefix}expected RGBA PNG with mask, got {image.mode}")
            image.verify()
        with Image.open(path) as image:
            image.load()
            alpha = image.getchannel("A")
            if ImageChops.difference(alpha, PNG_MASK).getbbox() is not None:
                raise PreviewError(f"{prefix}PNG alpha does not match the circular mask")
    except PreviewError:
        raise
    except Exception as exc:
        raise PreviewError(f"{prefix}invalid PNG: {exc}") from exc


def validate_jpeg(path: Path, label=None) -> None:
    """Verify a JPEG decodes and has normal (non-rotated) EXIF orientation."""
    prefix = _label(path, label)
    try:
        with Image.open(path) as image:
            if image.format != "JPEG":
                raise PreviewError(f"{prefix}expected JPEG, got {image.format}")
            image.verify()
        with Image.open(path) as image:
            image.load()
            orientation = image.getexif().get(274)
            if orientation not in (None, 1):
                raise PreviewError(
                    f"{prefix}JPEG EXIF orientation must be normal, got {orientation}"
                )
    except PreviewError:
        raise
    except Exception as exc:
        raise PreviewError(f"{prefix}invalid JPEG: {exc}") from exc


def validate_managed_file(path: Path, relative_path: str) -> None:
    """Validate one expected managed file by its manifest extension and lstat type."""
    validate_relative_path(relative_path)
    try:
        info = os.lstat(path)
    except OSError as exc:
        raise PreviewError(f"{relative_path}: cannot stat: {exc}") from exc
    if stat.S_ISLNK(info.st_mode):
        raise PreviewError(f"{relative_path}: symlinks are not allowed")
    if not stat.S_ISREG(info.st_mode):
        raise PreviewError(f"{relative_path}: not a regular file")
    if relative_path.endswith(".png"):
        validate_png(path, relative_path)
    elif relative_path.endswith(".jpg"):
        validate_jpeg(path, relative_path)
    else:
        raise PreviewError(f"{relative_path}: unsupported managed extension")


def _scan_directory(root: Path):
    files, directories, errors = [], [], []
    stack = [(root, "")]
    while stack:
        current, prefix = stack.pop()
        with os.scandir(current) as entries:
            for entry in entries:
                relative = prefix + entry.name
                if entry.is_symlink():
                    errors.append(f"{relative}: symlinks are not allowed")
                elif entry.is_dir(follow_symlinks=False):
                    directories.append(relative)
                    stack.append((entry.path, relative + "/"))
                elif entry.is_file(follow_symlinks=False):
                    files.append(relative)
                else:
                    errors.append(f"{relative}: not a regular file or directory")
    return sorted(files), sorted(directories), sorted(errors)


def verify_preview_dir(preview_dir) -> None:
    """Raise PreviewError unless preview_dir is exactly the managed 45-file set."""
    preview_dir = Path(preview_dir)
    if os.path.islink(preview_dir):
        raise PreviewError(f"{preview_dir}: directory must not be a symlink")
    if not preview_dir.is_dir():
        raise PreviewError(f"{preview_dir}: preview directory does not exist")
    root_real = os.path.realpath(preview_dir)
    files, directories, errors = _scan_directory(preview_dir)
    expected = set(EXPECTED_INSIDE_PATHS)
    present = set(files)
    for relative in sorted(expected - present):
        errors.append(f"{relative}: missing from preview set")
    for relative in sorted(present - expected):
        errors.append(f"{relative}: unexpected file in preview set")
    for relative in directories:
        if relative != "ru":
            errors.append(f"{relative}: unexpected directory in preview set")
    for relative in sorted(expected & present):
        candidate = preview_dir / relative
        try:
            validate_relative_path(relative)
            real = os.path.realpath(candidate)
            if os.path.commonpath([root_real, real]) != root_real:
                raise PreviewError(f"{relative}: path escapes preview directory")
            validate_managed_file(candidate, relative)
        except PreviewError as exc:
            errors.append(str(exc))
    if errors:
        raise PreviewError("\n".join(errors))


def _within(path: Path, parent: Path) -> bool:
    try:
        return os.path.commonpath([path, parent]) == parent
    except ValueError:
        return False


def _check_directory_argument(path: Path, label: str, errors: list) -> None:
    if os.path.islink(path):
        errors.append(f"{label} must not be a symlink: {path}")
    elif not path.is_dir():
        errors.append(f"{label} does not exist: {path}")


def assemble_preview(en_dir, ru_dir, out_dir) -> None:
    """Select the managed files from clean render dirs into a fresh preview dir."""
    en_dir = Path(en_dir)
    ru_dir = Path(ru_dir)
    out_dir = Path(out_dir)
    errors = []
    _check_directory_argument(en_dir, "English render directory", errors)
    _check_directory_argument(ru_dir, "Russian render directory", errors)
    if os.path.islink(out_dir):
        errors.append(f"output directory must not be a symlink: {out_dir}")
    elif out_dir.exists() and not out_dir.is_dir():
        errors.append(f"output path is not a directory: {out_dir}")
    if not errors:
        out_real = os.path.realpath(out_dir)
        for label, source in (("English render directory", en_dir),
                              ("Russian render directory", ru_dir)):
            source_real = os.path.realpath(source)
            if _within(out_real, source_real) or _within(source_real, out_real):
                errors.append(f"output directory must be separate from {label}: {out_dir}")
    if errors:
        raise PreviewError("\n".join(errors))

    out_parent = out_dir.parent
    out_parent.mkdir(parents=True, exist_ok=True)
    temp_dir = Path(tempfile.mkdtemp(prefix=f".{out_dir.name}.tmp-", dir=str(out_parent)))
    try:
        for relative in EXPECTED_PATHS:
            validate_relative_path(relative)
            if relative.startswith("preview/ru/"):
                source_root = ru_dir
                subpath = relative[len("preview/ru/"):]
            elif relative.startswith("preview/"):
                source_root = en_dir
                subpath = relative[len("preview/"):]
            else:
                raise PreviewError(f"{relative}: unsupported managed path")
            validate_relative_path(subpath)
            source = source_root / subpath
            try:
                info = os.lstat(source)
            except OSError as exc:
                raise PreviewError(f"{relative}: missing render file: {exc}") from exc
            if stat.S_ISLNK(info.st_mode):
                raise PreviewError(f"{relative}: symlinks are not allowed in render directory")
            if not stat.S_ISREG(info.st_mode):
                raise PreviewError(f"{relative}: render entry is not a regular file")
            if not _within(os.path.realpath(source), os.path.realpath(source_root)):
                raise PreviewError(f"{relative}: source path escapes render directory")
            if relative.endswith(".png"):
                validate_png(source, relative)
            elif relative.endswith(".jpg"):
                validate_jpeg(source, relative)
            else:
                raise PreviewError(f"{relative}: unsupported managed extension")
            target = temp_dir / relative[len("preview/"):]
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        verify_preview_dir(temp_dir)
        backup_dir = temp_dir.with_name(temp_dir.name + ".backup")
        had_out = out_dir.exists()
        if had_out:
            os.replace(str(out_dir), str(backup_dir))
        try:
            os.replace(str(temp_dir), str(out_dir))
        except BaseException:
            if had_out and backup_dir.exists() and not out_dir.exists():
                os.replace(str(backup_dir), str(out_dir))
            raise
        temp_dir = None
        if had_out:
            shutil.rmtree(backup_dir, ignore_errors=True)
    finally:
        if temp_dir is not None:
            shutil.rmtree(temp_dir, ignore_errors=True)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    subparsers = parser.add_subparsers(dest="command", required=True)

    check = subparsers.add_parser("check", help="check README preview references")
    check.add_argument("--root", default=".", help="repository root (default: .)")
    check.add_argument("--links", choices=("published", "local", "any"), default="published",
                       help="accepted preview link form (default: published)")

    assemble = subparsers.add_parser("assemble", help="assemble preview/ from render dirs")
    assemble.add_argument("--en-dir", required=True, help="clean render dir with root PNGs and web JPEGs")
    assemble.add_argument("--ru-dir", required=True, help="clean render dir with Russian PNGs")
    assemble.add_argument("--out", default="preview", help="output preview directory")

    verify = subparsers.add_parser("verify", help="strictly verify a preview directory")
    verify.add_argument("--dir", default="preview", help="preview directory to verify")
    return parser


def main(argv=None) -> int:
    cli_io.configure_stdio()
    args = _build_parser().parse_args(argv)
    try:
        if args.command == "check":
            errors = check_readmes(args.root, args.links)
            if errors:
                for error in errors:
                    print(error, file=sys.stderr)
                return 1
            print(f"ok: README preview references match {len(EXPECTED_PATHS)} managed files")
            return 0
        if args.command == "assemble":
            assemble_preview(args.en_dir, args.ru_dir, args.out)
            print(f"assembled {len(EXPECTED_PATHS)} preview files into {args.out}")
            return 0
        if args.command == "verify":
            verify_preview_dir(args.dir)
            print(f"ok: {args.dir} contains exactly {len(EXPECTED_PATHS)} valid preview files")
            return 0
    except PreviewError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 2


if __name__ == "__main__":
    sys.exit(main())
