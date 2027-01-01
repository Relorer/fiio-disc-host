"""Prepare the Windows preview build environment for CI.

Downloads the verified build-deps-v1 snapshots, checks their SHA-256 against
ci/SHA256SUMS before touching the files, inspects the archive composition and
extracts only what the preview needs:

  * sdk.tar.gz -> <env-root>/sdk/{include,third_party}
  * deps.tar.gz -> the firmware SourceHanSans-Regular.ttc, kept only when it
    actually covers the Cyrillic and CJK UI text

The firmware TTC in the deps snapshot is a reduced font without CJK glyphs.
When its coverage check fails, a pinned open Source Han Sans OTC is fetched
from the Adobe release branch, verified by SHA-256 and checked for the same
Cyrillic and CJK coverage.  SDK files and fonts stay in the runner temp
directory and are never uploaded as artifacts.

The module is importable on macOS/Linux for unit tests; only the CLI writes a
GitHub Actions environment file.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import struct
import sys
import tarfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

import cli_io

RELEASE_BASE = "https://github.com/Relorer/fiio-disc-host/releases/download/build-deps-v1"

# Pinned open font (Source Han Sans Regular OTC, SIL Open Font License 1.1):
# raw file on the adobe-fonts/source-han-sans "release" branch at the
# commit below.  Unlike the firmware stub in deps.tar.gz this face covers
# Latin, Cyrillic, CJK ideographs, kana and Hangul.
OPEN_FONT_URL = (
    "https://raw.githubusercontent.com/adobe-fonts/source-han-sans/"
    "a4f7cf94edfb9d7ffbdfc4841de276358bd7e0f2/OTC/SourceHanSans-Regular.ttc"
)
OPEN_FONT_SHA256 = "a6c02f75f3b56f36938bcc662eff728d6808d852db4d65835a47b489f042c5f7"
OPEN_FONT_FILENAME = "SourceHanSans-Regular.ttc"

SDK_PREFIXES = ("include", "third_party")
DEPS_FONT_MEMBER = "v273/usr/project/config/fonts/SourceHanSans-Regular.ttc"

SDK_REQUIRED_MEMBERS = (
    "include/disc_hw.h",
    "third_party/lvgl/source/lvgl.h",
    "third_party/lvgl/source/src/lv_conf.h",
    "third_party/lvgl/include/lvgl/lvgl.h",
    "third_party/freetype/source/CMakeLists.txt",
    "third_party/freetype/source/src/base/ftsystem.c",
    "third_party/freetype/include/freetype2/freetype/freetype.h",
)

# UI language names and shared labels from app/src/localization.c plus the
# full Russian alphabet.  The preview font must cover every one of them.
CYRILLIC = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдеёжзийклмнопрстуфхцчшщъыьэюя"
CJK_UI_TEXT = (
    "简体中文繁體中文日本語한국어"
    "更新设置语言键盘布局返回主页播放列表播客搜索下载统计"
    "文件音乐相册艺术家专辑流派年连接访问密码主题"
)
REQUIRED_GLYPHS = CYRILLIC + CJK_UI_TEXT

_SHA256_LINE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(\S.*)$")
_UNSAFE_NAME = re.compile(r"^[A-Za-z]:")


class PrepareError(RuntimeError):
    """Raised when the CI environment cannot be prepared safely."""


def parse_sha256sums(text: str) -> dict:
    """Parse a sha256sums file into {filename: lowercase hex digest}."""
    sums = {}
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = _SHA256_LINE.match(line)
        if not match:
            raise PrepareError(f"malformed SHA256SUMS line {number}: {raw!r}")
        digest, name = match.group(1).lower(), match.group(2).strip()
        if "/" in name or "\\" in name or name in (".", ".."):
            raise PrepareError(f"unsafe SHA256SUMS name on line {number}: {name!r}")
        if name in sums and sums[name] != digest:
            raise PrepareError(f"conflicting SHA256SUMS entries for {name}")
        sums[name] = digest
    return sums


def sha256_file(path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_file(path, expected_sha256: str, label: str = None) -> None:
    """Raise PrepareError unless path exists and matches expected_sha256."""
    path = Path(path)
    label = label or str(path)
    if not path.is_file():
        raise PrepareError(f"missing file: {label}")
    actual = sha256_file(path)
    expected = expected_sha256.lower()
    if actual != expected:
        raise PrepareError(
            f"SHA-256 mismatch for {label}: expected {expected}, got {actual}")


def download_file(url: str, dest, expected_sha256: str, *, attempts: int = 3,
                  timeout: int = 120, log=print) -> Path:
    """Download url to dest atomically after verifying the SHA-256 digest."""
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file():
        try:
            verify_file(dest, expected_sha256, str(dest))
            log(f"reusing verified {dest.name}")
            return dest
        except PrepareError:
            dest.unlink()
    tmp = dest.with_name(dest.name + f".part-{os.getpid()}")
    last_error = None
    for attempt in range(1, attempts + 1):
        try:
            log(f"downloading {url} (attempt {attempt}/{attempts})")
            request = urllib.request.Request(url, headers={"User-Agent": "fiio-disc-host-preview-ci"})
            with urllib.request.urlopen(request, timeout=timeout) as response, \
                    open(tmp, "wb") as output:
                shutil.copyfileobj(response, output, 1024 * 1024)
            verify_file(tmp, expected_sha256, str(dest))
            os.replace(str(tmp), str(dest))
            return dest
        except (OSError, urllib.error.URLError, PrepareError) as exc:
            last_error = exc
            if tmp.exists():
                tmp.unlink()
            if attempt < attempts:
                time.sleep(2 * attempt)
    raise PrepareError(f"failed to download {url}: {last_error}")


def validate_member_name(name: str) -> str:
    """Validate an archive member name is relative POSIX and stays inside."""
    if not isinstance(name, str) or not name or "\x00" in name:
        raise PrepareError(f"unsafe archive member name: {name!r}")
    if "\\" in name or name.startswith("/") or _UNSAFE_NAME.match(name):
        raise PrepareError(f"unsafe archive member name: {name!r}")
    path = PurePosixPath(name)
    if path.is_absolute():
        raise PrepareError(f"unsafe archive member name: {name!r}")
    parts = [part for part in path.parts if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts):
        raise PrepareError(f"unsafe archive member name: {name!r}")
    return "/".join(parts)


def _validate_link_target(name: str, target: str) -> None:
    if not target or "\x00" in target or "\\" in target:
        raise PrepareError(f"unsafe symlink target for {name}: {target!r}")
    if target.startswith("/") or _UNSAFE_NAME.match(target):
        raise PrepareError(f"unsafe symlink target for {name}: {target!r}")
    # Resolve relative to the link's directory and make sure it stays inside.
    base = PurePosixPath(name).parent
    depth = len([p for p in base.parts if p not in ("", ".")])
    for part in PurePosixPath(target).parts:
        if part in ("", "."):
            continue
        if part == "..":
            depth -= 1
            if depth < 0:
                raise PrepareError(f"escaping symlink target for {name}: {target!r}")
        else:
            depth += 1


def _is_under(name: str, prefix: str) -> bool:
    prefix = prefix.rstrip("/")
    return name == prefix or name.startswith(prefix + "/")


@dataclass
class ArchiveManifest:
    names: tuple = ()
    regular_files: frozenset = frozenset()
    skipped_links: tuple = ()
    components: tuple = ()


def inspect_archive(path, *, required=(), prefixes=(), require_match: bool = True) -> ArchiveManifest:
    """Check archive composition before extraction.

    Rejects unsafe names (absolute, drive letters, backslashes, ".."),
    escaping links and special files anywhere in the archive.  Symlinks and
    hardlinks under the selected prefixes are recorded and later skipped.
    """
    names = []
    regular = set()
    skipped_links = []
    components = set()
    seen = set()
    try:
        archive = tarfile.open(str(path), "r:gz")
    except (OSError, tarfile.TarError) as exc:
        raise PrepareError(f"cannot read archive {path}: {exc}") from exc
    with archive:
        for member in archive:
            name = validate_member_name(member.name)
            if name in seen:
                raise PrepareError(f"duplicate archive member: {name}")
            seen.add(name)
            names.append(name)
            if "/" in name:
                components.add(name.split("/", 1)[0])
            else:
                components.add(name)
            if member.isdir():
                continue
            if member.isreg():
                regular.add(name)
                continue
            if member.issym() or member.islnk():
                if any(_is_under(name, prefix) for prefix in prefixes):
                    _validate_link_target(name, member.linkname)
                    skipped_links.append(name)
                continue
            raise PrepareError(f"special archive member not allowed: {name}")
    for required_name in required:
        if required_name not in regular:
            raise PrepareError(
                f"{Path(path).name}: required member missing from archive: {required_name}")
    if prefixes and require_match:
        matched = any(_is_under(name, prefix) for name in regular for prefix in prefixes)
        if not matched:
            raise PrepareError(
                f"{Path(path).name}: no files match selected paths {', '.join(prefixes)}")
    return ArchiveManifest(
        names=tuple(names),
        regular_files=frozenset(regular),
        skipped_links=tuple(skipped_links),
        components=tuple(sorted(components)),
    )


@dataclass
class ExtractionResult:
    extracted_files: int = 0
    extracted_bytes: int = 0
    skipped_links: tuple = ()


def _safe_target(root: Path, relative: str) -> Path:
    parts = relative.split("/")
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise PrepareError(f"unsafe extraction path: {relative!r}")
    target = root.joinpath(*parts)
    root_real = os.path.realpath(root)
    parent = target.parent
    parent.mkdir(parents=True, exist_ok=True)
    if os.path.commonpath([root_real, os.path.realpath(parent)]) != root_real:
        raise PrepareError(f"extraction path escapes destination: {relative!r}")
    return target


def extract_selected(path, destination, prefixes) -> ExtractionResult:
    """Safely extract only members under prefixes into destination.

    Directory entries and regular files are extracted; symlinks and hardlinks
    are skipped (never created) and reported.  Every member name and link
    target is validated again so the function does not trust a previous
    inspection pass.
    """
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    result = ExtractionResult()
    skipped = []
    try:
        archive = tarfile.open(str(path), "r:gz")
    except (OSError, tarfile.TarError) as exc:
        raise PrepareError(f"cannot read archive {path}: {exc}") from exc
    with archive:
        for member in archive:
            name = validate_member_name(member.name)
            if not any(_is_under(name, prefix) for prefix in prefixes):
                continue
            if member.issym() or member.islnk():
                _validate_link_target(name, member.linkname)
                skipped.append(name)
                continue
            if member.isdir():
                _safe_target(destination, name).mkdir(parents=True, exist_ok=True)
                continue
            if not member.isreg():
                raise PrepareError(f"special archive member not allowed: {name}")
            target = _safe_target(destination, name)
            if target.is_symlink() or (target.exists() and not target.is_file()):
                raise PrepareError(f"refusing to overwrite non-file: {target}")
            source = archive.extractfile(member)
            if source is None:
                raise PrepareError(f"cannot read archive member: {name}")
            with source, open(target, "wb") as output:
                shutil.copyfileobj(source, output, 1024 * 1024)
            mode = 0o755 if (member.mode & 0o111) else 0o644
            try:
                os.chmod(str(target), mode)
            except OSError:
                pass
            result.extracted_files += 1
            result.extracted_bytes += member.size
    result.skipped_links = tuple(skipped)
    return result


def _parse_cmap_subtable(data: bytes, offset: int):
    """Yield codepoints covered by one cmap subtable (formats 0/4/6/12)."""
    if offset + 2 > len(data):
        return set()
    fmt = struct.unpack_from(">H", data, offset)[0]
    points = set()
    if fmt == 0:
        if offset + 262 > len(data):
            return points
        for code, glyph in enumerate(data[offset + 6:offset + 262]):
            if glyph:
                points.add(code)
    elif fmt == 4:
        if offset + 14 > len(data):
            return points
        length, _lang, seg_x2 = struct.unpack_from(">HHH", data, offset + 2)
        end = offset + length
        if end > len(data) or seg_x2 < 2 or seg_x2 % 2:
            return points
        seg_count = seg_x2 // 2
        ends_at = offset + 14
        starts_at = ends_at + seg_x2 + 2
        deltas_at = starts_at + seg_x2
        ranges_at = deltas_at + seg_x2
        if ranges_at + seg_x2 > end:
            return points
        for index in range(seg_count):
            end_code = struct.unpack_from(">H", data, ends_at + 2 * index)[0]
            start_code = struct.unpack_from(">H", data, starts_at + 2 * index)[0]
            delta = struct.unpack_from(">h", data, deltas_at + 2 * index)[0]
            range_offset = struct.unpack_from(">H", data, ranges_at + 2 * index)[0]
            if start_code > end_code:
                continue
            for code in range(start_code, end_code + 1):
                if code == 0xFFFF:
                    continue
                if range_offset == 0:
                    glyph = (code + delta) & 0xFFFF
                else:
                    glyph_at = ranges_at + 2 * index + range_offset + 2 * (code - start_code)
                    if glyph_at + 2 > end:
                        continue
                    glyph = struct.unpack_from(">H", data, glyph_at)[0]
                    if glyph:
                        glyph = (glyph + delta) & 0xFFFF
                if glyph:
                    points.add(code)
    elif fmt == 6:
        if offset + 10 > len(data):
            return points
        _length, _lang, first_code, entry_count = struct.unpack_from(">HHHH", data, offset + 2)
        if offset + 10 + 2 * entry_count > len(data):
            return points
        for index in range(entry_count):
            glyph = struct.unpack_from(">H", data, offset + 10 + 2 * index)[0]
            if glyph:
                points.add(first_code + index)
    elif fmt == 12:
        if offset + 16 > len(data):
            return points
        _length, _lang, num_groups = struct.unpack_from(">III", data, offset + 4)
        if offset + 16 + 12 * num_groups > len(data):
            return points
        for index in range(num_groups):
            start_char, end_char, start_glyph = struct.unpack_from(
                ">III", data, offset + 16 + 12 * index)
            if start_char > end_char:
                continue
            for code in range(start_char, end_char + 1):
                if start_glyph + (code - start_char):
                    points.add(code)
    return points


def font_codepoints(path, face_index: int = 0) -> set:
    """Return the Unicode codepoints mapped by one face of a TTF/OTC font."""
    path = Path(path)
    try:
        with open(path, "rb") as handle:
            header = handle.read(12)
            if len(header) < 12:
                raise PrepareError(f"truncated font: {path}")
            tag = header[:4]
            if tag == b"ttcf":
                num_fonts = struct.unpack_from(">I", header, 8)[0]
                if face_index >= num_fonts:
                    raise PrepareError(f"font face {face_index} not in {path} ({num_fonts})")
                handle.seek(12 + 4 * face_index)
                face_offset = struct.unpack(">I", handle.read(4))[0]
            elif tag in (b"\x00\x01\x00\x00", b"OTTO", b"true", b"typ1"):
                face_offset = 0
            else:
                raise PrepareError(f"not a TrueType/OpenType font: {path}")
            handle.seek(face_offset)
            face_header = handle.read(12)
            if len(face_header) < 12:
                raise PrepareError(f"truncated font header: {path}")
            num_tables = struct.unpack_from(">H", face_header, 4)[0]
            records = handle.read(16 * num_tables)
            if len(records) < 16 * num_tables:
                raise PrepareError(f"truncated table directory: {path}")
            cmap_offset = None
            for index in range(num_tables):
                entry = records[16 * index:16 * index + 16]
                if entry[:4] == b"cmap":
                    cmap_offset = struct.unpack_from(">I", entry, 8)[0]
                    break
            if cmap_offset is None:
                raise PrepareError(f"font has no cmap table: {path}")
            handle.seek(cmap_offset)
            cmap = handle.read(4)
            if len(cmap) < 4:
                raise PrepareError(f"truncated cmap table: {path}")
            _version, num_subtables = struct.unpack_from(">HH", cmap, 0)
            records = handle.read(8 * num_subtables)
            if len(records) < 8 * num_subtables:
                raise PrepareError(f"truncated cmap records: {path}")
            offsets = []
            for index in range(num_subtables):
                platform, encoding, sub_offset = struct.unpack_from(">HHI", records, 8 * index)
                if platform not in (0, 3):
                    continue
                if (platform, encoding) == (3, 0):
                    continue  # symbol encoding, not Unicode
                offsets.append(sub_offset)
            points = set()
            for sub_offset in sorted(set(offsets)):
                handle.seek(cmap_offset + sub_offset)
                fmt = handle.read(2)
                if len(fmt) < 2:
                    continue
                fmt_value = struct.unpack(">H", fmt)[0]
                if fmt_value == 0:
                    handle.seek(cmap_offset + sub_offset)
                    data = handle.read(262)
                    points |= _parse_cmap_subtable(data, 0)
                elif fmt_value == 4:
                    handle.seek(cmap_offset + sub_offset)
                    raw_len = handle.read(4)
                    if len(raw_len) < 4:
                        continue
                    length = struct.unpack_from(">H", raw_len, 2)[0]
                    handle.seek(cmap_offset + sub_offset)
                    data = handle.read(length)
                    points |= _parse_cmap_subtable(data, 0)
                elif fmt_value == 6:
                    handle.seek(cmap_offset + sub_offset)
                    raw = handle.read(10)
                    if len(raw) < 10:
                        continue
                    entry_count = struct.unpack_from(">H", raw, 8)[0]
                    handle.seek(cmap_offset + sub_offset)
                    data = handle.read(10 + 2 * entry_count)
                    points |= _parse_cmap_subtable(data, 0)
                elif fmt_value == 12:
                    handle.seek(cmap_offset + sub_offset)
                    raw = handle.read(16)
                    if len(raw) < 16:
                        continue
                    num_groups = struct.unpack_from(">I", raw, 12)[0]
                    handle.seek(cmap_offset + sub_offset)
                    data = handle.read(16 + 12 * num_groups)
                    points |= _parse_cmap_subtable(data, 0)
            return points
    except OSError as exc:
        raise PrepareError(f"cannot read font {path}: {exc}") from exc


def missing_glyphs(codepoints, text: str = REQUIRED_GLYPHS) -> dict:
    """Return {'cyrillic': str, 'cjk': str} of required characters missing."""
    missing_cyr = "".join(ch for ch in CYRILLIC if ord(ch) not in codepoints)
    missing_cjk = "".join(ch for ch in CJK_UI_TEXT if ord(ch) not in codepoints)
    return {"cyrillic": missing_cyr, "cjk": missing_cjk}


def check_font_coverage(path) -> list:
    """Return human-readable coverage errors for a preview font (empty = ok)."""
    try:
        points = font_codepoints(path)
    except PrepareError as exc:
        return [str(exc)]
    missing = missing_glyphs(points)
    errors = []
    if missing["cyrillic"]:
        errors.append(f"missing Cyrillic glyphs: {missing['cyrillic']}")
    if missing["cjk"]:
        errors.append(f"missing CJK glyphs: {missing['cjk']}")
    return errors


def _clean_targets(env_root: Path) -> None:
    for relative in ("sdk/include", "sdk/third_party", "deps", "fonts"):
        target = env_root / relative
        if target.is_symlink() or target.is_file():
            target.unlink()
        elif target.is_dir():
            shutil.rmtree(str(target))


def _verify_sdk_tree(sdk_root: Path) -> None:
    for relative in (
        "include/disc_hw.h",
        "third_party/lvgl/source/lvgl.h",
        "third_party/lvgl/source/src/lv_conf.h",
        "third_party/freetype/source/CMakeLists.txt",
        "third_party/freetype/source/src/base/ftsystem.c",
    ):
        if not (sdk_root / relative).is_file():
            raise PrepareError(f"SDK extraction is incomplete: missing {relative}")


def _resolve_archive(name: str, workspace: Path, env_root: Path, sums: dict,
                     local_path, base_url: str, log) -> tuple:
    if name not in sums:
        raise PrepareError(f"ci/SHA256SUMS has no entry for {name}")
    expected = sums[name]
    if local_path:
        source = Path(local_path)
        verify_file(source, expected, f"{name} ({source})")
        return source, expected
    dest = env_root / "downloads" / name
    return download_file(f"{base_url}/{name}", dest, expected, log=log), expected


def prepare_environment(workspace, env_root, *, deps_archive=None, sdk_archive=None,
                        font_file=None, base_url: str = RELEASE_BASE,
                        open_font_url: str = OPEN_FONT_URL,
                        open_font_sha256: str = OPEN_FONT_SHA256,
                        env_file=None, log=print) -> dict:
    """Verify, inspect and extract the preview environment.

    Returns the environment variables to export; writes them to env_file
    (GitHub Actions GITHUB_ENV syntax) when given.
    """
    workspace = Path(workspace)
    env_root = Path(env_root)
    env_root.mkdir(parents=True, exist_ok=True)
    sums_path = workspace / "ci" / "SHA256SUMS"
    try:
        sums = parse_sha256sums(sums_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise PrepareError(f"cannot read {sums_path}: {exc}") from exc

    _clean_targets(env_root)

    # Verify digests before opening either archive.
    deps_path, _ = _resolve_archive(
        "deps.tar.gz", workspace, env_root, sums, deps_archive, base_url, log)
    sdk_path, _ = _resolve_archive(
        "sdk.tar.gz", workspace, env_root, sums, sdk_archive, base_url, log)

    # Inspect composition before extracting anything.
    sdk_manifest = inspect_archive(sdk_path, required=SDK_REQUIRED_MEMBERS,
                                   prefixes=SDK_PREFIXES)
    log(f"sdk.tar.gz composition ok: components {', '.join(sdk_manifest.components)}; "
        f"{len(sdk_manifest.regular_files)} files, "
        f"{len(sdk_manifest.skipped_links)} skipped links under "
        f"{', '.join(SDK_PREFIXES)}")
    deps_manifest = inspect_archive(
        deps_path, prefixes=(DEPS_FONT_MEMBER,), require_match=False)
    log(f"deps.tar.gz composition ok: components {', '.join(deps_manifest.components)}; "
        f"{len(deps_manifest.regular_files)} files")

    sdk_root = env_root / "sdk"
    sdk_result = extract_selected(sdk_path, sdk_root, SDK_PREFIXES)
    _verify_sdk_tree(sdk_root)
    log(f"extracted SDK include/third_party: {sdk_result.extracted_files} files "
        f"({sdk_result.extracted_bytes} bytes), skipped {len(sdk_result.skipped_links)} links")

    font_path = None
    if DEPS_FONT_MEMBER in deps_manifest.regular_files:
        deps_root = env_root / "deps"
        deps_result = extract_selected(deps_path, deps_root, (DEPS_FONT_MEMBER,))
        candidate = deps_root / DEPS_FONT_MEMBER
        if deps_result.extracted_files and candidate.is_file():
            errors = check_font_coverage(candidate)
            if errors:
                log("firmware font from deps.tar.gz rejected: " + "; ".join(errors))
            else:
                font_path = candidate
                log(f"using firmware font from deps.tar.gz: {candidate}")
    else:
        log("deps.tar.gz has no firmware font; using the pinned open font")

    if font_path is None:
        fonts_dir = env_root / "fonts"
        fonts_dir.mkdir(parents=True, exist_ok=True)
        pinned = fonts_dir / OPEN_FONT_FILENAME
        if font_file:
            verify_file(font_file, open_font_sha256, f"pinned font ({font_file})")
            if Path(font_file).resolve() != pinned.resolve():
                shutil.copyfile(str(font_file), str(pinned))
        else:
            download_file(open_font_url, pinned, open_font_sha256, log=log)
        verify_file(pinned, open_font_sha256, pinned.name)
        errors = check_font_coverage(pinned)
        if errors:
            raise PrepareError("pinned open font failed coverage: " + "; ".join(errors))
        font_path = pinned
        log(f"using pinned open font: {font_path}")

    environment = {
        "FIO_DISC_HOST_DEPS": (env_root / "deps").as_posix(),
        "FIO_DISC_HOST_SDK": sdk_root.as_posix(),
        "HOST_PREVIEW_FONT": font_path.as_posix(),
    }
    if env_file:
        env_file = Path(env_file)
        with open(env_file, "a", encoding="utf-8", newline="\n") as handle:
            for key, value in environment.items():
                handle.write(f"{key}={value}\n")
    for key, value in environment.items():
        log(f"{key}={value}")
    return environment


def main(argv=None) -> int:
    cli_io.configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--workspace", default=str(Path(__file__).resolve().parents[2]),
                        help="repository root containing ci/SHA256SUMS")
    parser.add_argument("--env-root", required=True,
                        help="directory for the extracted preview environment")
    parser.add_argument("--env-file", help="append KEY=value lines (GITHUB_ENV)")
    parser.add_argument("--base-url", default=RELEASE_BASE)
    parser.add_argument("--deps-archive", help="use a local deps.tar.gz instead of downloading")
    parser.add_argument("--sdk-archive", help="use a local sdk.tar.gz instead of downloading")
    parser.add_argument("--font-file", help="use a local pinned open font instead of downloading")
    args = parser.parse_args(argv)
    try:
        prepare_environment(
            args.workspace, args.env_root,
            deps_archive=args.deps_archive, sdk_archive=args.sdk_archive,
            font_file=args.font_file, base_url=args.base_url,
            env_file=args.env_file or os.environ.get("GITHUB_ENV") or None,
        )
    except PrepareError as exc:
        print(f"prepare_ci: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
