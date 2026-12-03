#!/usr/bin/env python3
"""办公技能的标准库 ZIP 边界；先校验整包，再限量展开到私有目录，回包成功后才替换目标。"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from copy import copy
from dataclasses import dataclass
import ntpath
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import tempfile
import unicodedata
import zipfile
import zlib


class UnsafeArchive(ValueError):
    """归档、成员路径或实际展开量不符合办公脚本合同。"""


@dataclass(frozen=True)
class ArchiveLimits:
    max_archive_bytes: int = 200 * 1024 * 1024
    max_compressed_bytes: int = 200 * 1024 * 1024
    max_file_bytes: int = 128 * 1024 * 1024
    max_total_bytes: int = 512 * 1024 * 1024
    max_entries: int = 10_000

    def __post_init__(self) -> None:
        if any(type(value) is not int or value < 0 for value in vars(self).values()):
            raise ValueError("Archive limits must be non-negative integers")


DEFAULT_LIMITS = ArchiveLimits()
CHUNK_BYTES = 64 * 1024
_DEVICES = re.compile(r"^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$", re.I)
_SHORT_NAME = re.compile(r"^[^.]{1,6}~[0-9]+(?:\.[^.]{0,3})?$", re.I)


@dataclass(frozen=True)
class _RawMember:
    offset: int
    name: bytes
    flags: int
    method: int
    crc: int
    compressed: int
    original: int


def _link(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def _directory(path: Path) -> None:
    # Windows junction 亦属于 reparse point；不把词法父目录当作已核实的物理目录。
    for parent in (path, *path.parents):
        info = parent.lstat()
        if _link(info) or not stat.S_ISDIR(info.st_mode):
            raise UnsafeArchive(f"Archive path is not a physical directory: {parent}")


def _target(value: str | os.PathLike[str]) -> Path:
    path = Path(os.path.abspath(value))
    _directory(path.parent)
    if path.exists() or path.is_symlink():
        info = path.lstat()
        if _link(info) or not stat.S_ISREG(info.st_mode):
            raise UnsafeArchive(f"Archive target is not a regular file: {path}")
    return path


def _parts(name: str, directory: bool) -> tuple[str, ...]:
    if not name or "\\" in name or ntpath.splitdrive(name)[0] or name.startswith("/"):
        raise UnsafeArchive(f"Unsafe archive member path: {name!r}")
    raw = name[:-1] if directory else name
    parts = tuple(raw.split("/"))
    for part in parts:
        if (part in ("", ".", "..") or part.endswith((".", " ")) or
                any(ord(char) < 32 or char in '<>:"|?*' for char in part) or
                _DEVICES.fullmatch(part.split(".")[0].rstrip(" .")) or _SHORT_NAME.fullmatch(part)):
            raise UnsafeArchive(f"Unsafe archive member path: {name!r}")
    return parts


def _members(entries: list[zipfile.ZipInfo], limits: ArchiveLimits) -> list[tuple[zipfile.ZipInfo, tuple[str, ...]]]:
    if len(entries) > limits.max_entries:
        raise UnsafeArchive("Archive entry count exceeds limit")
    result = []
    declared: dict[tuple[str, ...], bool] = {}
    spellings: dict[tuple[str, ...], tuple[str, ...]] = {}
    total = compressed = 0
    for entry in entries:
        # ZipInfo.filename 会截断 NUL；原始名才是校验对象。
        name = entry.orig_filename
        directory = entry.is_dir()
        parts = _parts(name, directory)
        kind = stat.S_IFMT(entry.external_attr >> 16)
        if kind not in (0, stat.S_IFREG, stat.S_IFDIR) or entry.external_attr & 0x400:
            raise UnsafeArchive(f"Archive links/devices are forbidden: {name!r}")
        if (kind == stat.S_IFDIR or entry.external_attr & 0x10) and not directory:
            raise UnsafeArchive(f"Archive directory metadata disagrees with path: {name!r}")
        if directory and (kind == stat.S_IFREG or entry.file_size != 0):
            raise UnsafeArchive(f"Archive directory contains file data: {name!r}")
        if entry.flag_bits & (1 | 64):
            raise UnsafeArchive("Encrypted archives are forbidden")
        if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise UnsafeArchive("Unsupported archive compression")
        if entry.file_size < 0 or entry.compress_size < 0 or entry.file_size > limits.max_file_bytes:
            raise UnsafeArchive("Archive declared member bytes exceed limit")
        total += entry.file_size
        compressed += entry.compress_size
        if total > limits.max_total_bytes or compressed > limits.max_compressed_bytes:
            raise UnsafeArchive("Archive declared bytes exceed limit")
        key = tuple(unicodedata.normalize("NFC", part).casefold() for part in parts)
        if key in declared:
            raise UnsafeArchive(f"Duplicate archive member/alias: {name!r}")
        declared[key] = directory
        for length in range(1, len(key) + 1):
            prefix, spelling = key[:length], parts[:length]
            if prefix in spellings and spellings[prefix] != spelling:
                raise UnsafeArchive(f"Conflicting archive path alias: {name!r}")
            spellings[prefix] = spelling
        result.append((entry, parts))
    for key in declared:
        if any(prefix in declared and not declared[prefix] for prefix in (key[:length] for length in range(1, len(key)))):
            raise UnsafeArchive("Archive file conflicts with a parent directory")
    return result


def _copy_entries(archive: zipfile.ZipFile, entries: list[tuple[zipfile.ZipInfo, tuple[str, ...]]], limits: ArchiveLimits, destination: Path | None) -> None:
    total = 0
    for entry, parts in entries:
        if entry.is_dir():
            if destination is not None:
                destination.joinpath(*parts).mkdir(parents=True, exist_ok=True)
        written = 0
        output = None
        try:
            if destination is not None and not entry.is_dir():
                target = destination.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                output = target.open("xb")
            # ZipExtFile默认按file_size裁掉输出，伪造短声明+短CRC可能藏住尾部。
            # 只扩大本次读取副本到预算+1，不改目录真值；实际计数仍与原声明比较。
            readable = copy(entry)
            readable.file_size = min(limits.max_file_bytes, limits.max_total_bytes - total) + 1
            with archive.open(readable, "r") as source:
                while True:
                    chunk = source.read(min(CHUNK_BYTES, limits.max_file_bytes - written + 1, limits.max_total_bytes - total + 1))
                    if not chunk:
                        break
                    written += len(chunk)
                    total += len(chunk)
                    if written > limits.max_file_bytes or total > limits.max_total_bytes or written > entry.file_size:
                        raise UnsafeArchive("Archive actual expanded bytes exceed limit/declaration")
                    if output is not None:
                        output.write(chunk)
                # ZipExtFile在压缩字节耗尽时也会宣布EOF；正文/CRC碰巧完整仍不能接受缺失终止码或多余负载。
                if entry.compress_type == zipfile.ZIP_DEFLATED:
                    # 依赖随包CPython 3.12.14的ZipExtFile状态；升级必须回归，缺字段不能当作验证通过。
                    try:
                        decoder = source._decompressor
                        complete = decoder.eof and not source._compress_left and not decoder.unused_data and not decoder.unconsumed_tail
                    except AttributeError as error:
                        raise UnsafeArchive("Python runtime cannot verify complete DEFLATE consumption") from error
                    if not complete:
                        raise UnsafeArchive("Archive DEFLATE stream is truncated or contains trailing payload")
            if written != entry.file_size:
                raise UnsafeArchive("Archive expanded bytes disagree with declaration")
        finally:
            if output is not None:
                output.close()


def _open_archive(source: str | os.PathLike[str], limits: ArchiveLimits):
    path = _target(source)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > limits.max_archive_bytes:
        raise UnsafeArchive("Archive input is not a regular file or exceeds byte limit")
    stream = path.open("rb")
    try:
        # ZipFile构造时会整体读取中央目录并创建所有ZipInfo；先用固定头扫描阻止伪造条目数耗尽内存。
        stream.seek(max(0, info.st_size - 65_557))
        tail = stream.read(65_557)
        position = tail.rfind(b"PK\x05\x06")
        if position < 0 or len(tail) - position < 22:
            raise UnsafeArchive("Archive end record is missing")
        _, disk, central_disk, disk_count, count, central_bytes, central_offset, comment_bytes = struct.unpack_from("<4s4H2LH", tail, position)
        end_offset = info.st_size - len(tail) + position
        if (disk or central_disk or disk_count != count or count > limits.max_entries or
                count == 0xFFFF or central_bytes == 0xFFFFFFFF or central_offset == 0xFFFFFFFF or
                position + 22 + comment_bytes != len(tail) or central_offset + central_bytes != end_offset):
            raise UnsafeArchive("Archive is multi-volume, ZIP64, oversized or has inconsistent directory bounds")
        def exact(length: int, boundary: int) -> bytes:
            if stream.tell() + length > boundary:
                raise UnsafeArchive("Archive member header/payload exceeds bounds")
            data = stream.read(length)
            if len(data) != length:
                raise UnsafeArchive("Archive member header/payload is truncated")
            return data

        def check_extra(extra: bytes, name: bytes, flags: int) -> None:
            offset, unicode_path = 0, False
            while offset < len(extra):
                if offset + 4 > len(extra):
                    raise UnsafeArchive("Archive extra field is truncated")
                kind, size = struct.unpack_from("<2H", extra, offset)
                offset += 4
                if offset + size > len(extra):
                    raise UnsafeArchive("Archive extra field exceeds bounds")
                value = extra[offset:offset + size]
                if kind == 1:
                    raise UnsafeArchive("ZIP64 archive members are forbidden")
                if kind == 0x7075:
                    if (unicode_path or size < 5 or value[0] != 1 or
                            struct.unpack_from("<L", value, 1)[0] != zlib.crc32(name)):
                        raise UnsafeArchive("Archive Unicode path extra is malformed")
                    unicode_path = True
                    try:
                        same = value[5:].decode("utf-8") == name.decode("utf-8" if flags & 0x800 else "cp437")
                    except UnicodeError as error:
                        raise UnsafeArchive("Archive member name encoding is invalid") from error
                    if not same:
                        raise UnsafeArchive("Archive Unicode path extra disagrees with raw name")
                offset += size

        stream.seek(central_offset)
        visited, original_total, compressed_total = 0, 0, 0
        members: list[_RawMember] = []
        while stream.tell() < end_offset:
            header = exact(46, end_offset)
            if header[:4] != b"PK\x01\x02":
                raise UnsafeArchive("Archive central directory is malformed")
            name_bytes, extra_bytes, entry_comment_bytes = struct.unpack_from("<3H", header, 28)
            visited += 1
            if visited > limits.max_entries:
                raise UnsafeArchive("Archive actual entry count exceeds limit")
            version, flags, method = struct.unpack_from("<3H", header, 6)
            crc, compressed, original = struct.unpack_from("<3L", header, 16)
            local_offset = struct.unpack_from("<L", header, 42)[0]
            if (struct.unpack_from("<H", header, 34)[0] != 0 or
                    0xFFFFFFFF in (compressed, original, local_offset)):
                raise UnsafeArchive("Archive member is multi-volume or ZIP64")
            if version > 20 or flags & ~0x080E or method not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise UnsafeArchive("Unsupported archive member version, flags or compression")
            if ((method == zipfile.ZIP_STORED and compressed != original) or
                    (method == zipfile.ZIP_DEFLATED and compressed == 0)):
                raise UnsafeArchive("Archive compression sizes are inconsistent")
            original_total += original
            compressed_total += compressed
            if (original > limits.max_file_bytes or original_total > limits.max_total_bytes or
                    compressed_total > limits.max_compressed_bytes):
                raise UnsafeArchive("Archive declared member bytes exceed limit")
            name = exact(name_bytes, end_offset)
            check_extra(exact(extra_bytes, end_offset), name, flags)
            exact(entry_comment_bytes, end_offset)
            members.append(_RawMember(local_offset, name, flags, method, crc, compressed, original))
        if visited != count:
            raise UnsafeArchive("Archive entry count disagrees with directory")
        # ZipFile.open只比本地名字，不核方法/大小/CRC；在构造ZipInfo与任何展开前核原始字节和整段跨度。
        members.sort(key=lambda member: member.offset)
        expected = 0
        for index, member in enumerate(members):
            following = members[index + 1].offset if index + 1 < len(members) else central_offset
            if member.offset != expected:
                raise UnsafeArchive("Archive has overlapping, missing or unregistered local members")
            stream.seek(member.offset)
            header = exact(30, central_offset)
            version, flags, method = struct.unpack_from("<3H", header, 4)
            if (header[:4] != b"PK\x03\x04" or version > 20 or flags != member.flags or method != member.method):
                raise UnsafeArchive("Archive local header disagrees with central directory")
            name_bytes, extra_bytes = struct.unpack_from("<2H", header, 26)
            if exact(name_bytes, central_offset) != member.name:
                raise UnsafeArchive("Archive local raw filename disagrees with central directory")
            check_extra(exact(extra_bytes, central_offset), member.name, member.flags)
            descriptor = bool(member.flags & 8)
            for local, actual in zip(struct.unpack_from("<3L", header, 14), (member.crc, member.compressed, member.original)):
                if local != actual and not (descriptor and local == 0):
                    raise UnsafeArchive("Archive local size/CRC disagrees with central directory")
            data_end = stream.tell() + member.compressed
            if data_end > central_offset:
                raise UnsafeArchive("Archive compressed payload exceeds bounds")
            if descriptor:
                length = following - data_end
                if length not in (12, 16):
                    raise UnsafeArchive("Archive data descriptor has invalid bounds")
                stream.seek(data_end)
                data = exact(length, central_offset)
                start = 4 if length == 16 else 0
                if (length == 16 and data[:4] != b"PK\x07\x08") or struct.unpack_from("<3L", data, start) != (member.crc, member.compressed, member.original):
                    raise UnsafeArchive("Archive data descriptor disagrees with central directory")
                expected = following
            else:
                expected = data_end
            if expected != following:
                raise UnsafeArchive("Archive payload overlap or unregistered trailing data")
        if expected != central_offset:
            raise UnsafeArchive("Archive contains unregistered local members")
        stream.seek(0)
        return stream
    except BaseException:
        stream.close()
        raise


def validate_zip(source: str | os.PathLike[str], limits: ArchiveLimits = DEFAULT_LIMITS) -> None:
    """不落盘地验证整包和实际展开量，供会先调用 python-docx 的路径使用。"""
    with _open_archive(source, limits) as stream, zipfile.ZipFile(stream) as archive:
        _copy_entries(archive, _members(archive.infolist(), limits), limits, None)


def safe_extract_zip(source: str | os.PathLike[str], destination: str | os.PathLike[str], limits: ArchiveLimits = DEFAULT_LIMITS) -> Path:
    """只发布全新目录；既有目标一律拒绝，失败不留下半包或覆盖旧目录。"""
    target = Path(os.path.abspath(destination))
    _directory(target.parent)
    if target.exists() or target.is_symlink():
        raise UnsafeArchive("Archive extraction target already exists")
    staging: Path | None = None
    try:
        with _open_archive(source, limits) as stream, zipfile.ZipFile(stream) as archive:
            entries = _members(archive.infolist(), limits)
            staging = Path(tempfile.mkdtemp(prefix=".cogent-extract-", dir=target.parent))
            _copy_entries(archive, entries, limits, staging)
        _directory(target.parent)
        if target.exists() or target.is_symlink():
            raise UnsafeArchive("Archive extraction target appeared while extracting")
        os.rename(staging, target)
        staging = None
        return target
    finally:
        if staging is not None:
            shutil.rmtree(staging)


@contextmanager
def atomic_zip_output(destination: str | os.PathLike[str], limits: ArchiveLimits = DEFAULT_LIMITS):
    """第三方文档库也先写同目录临时文件；校验完成才替换，失败保留原件。"""
    target = _target(destination)
    handle, temporary = tempfile.mkstemp(prefix=".cogent-pack-", suffix=".zip", dir=target.parent)
    os.close(handle)
    try:
        yield Path(temporary)
        validate_zip(temporary, limits)
        with open(temporary, "r+b") as stream:
            stream.flush()
            os.fsync(stream.fileno())
        _target(target)
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def atomic_pack_zip(directory: str | os.PathLike[str], destination: str | os.PathLike[str], limits: ArchiveLimits = DEFAULT_LIMITS, *, skip_hidden: bool = False) -> Path:
    """仅打包物理普通文件，完整写好同目录临时 ZIP 后才原子替换目标。"""
    root = Path(os.path.abspath(directory))
    _directory(root)
    target = _target(destination)
    if root == target or root in target.parents:
        raise UnsafeArchive("Archive output must be outside the input directory")
    files: list[tuple[Path, zipfile.ZipInfo]] = []
    def walk_error(error: OSError) -> None:
        raise error
    for parent, dirs, names in os.walk(root, followlinks=False, onerror=walk_error):
        for name in dirs + names:
            path = Path(parent, name)
            info = path.lstat()
            if _link(info) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise UnsafeArchive(f"Archive links/devices are forbidden: {path}")
            if stat.S_ISDIR(info.st_mode):
                _parts(path.relative_to(root).as_posix() + "/", True)
                continue
            if skip_hidden and path.name.startswith(".") and path.parent.name != "_rels":
                continue
            entry = zipfile.ZipInfo(path.relative_to(root).as_posix())
            entry.file_size = info.st_size
            entry.compress_type = zipfile.ZIP_DEFLATED
            files.append((path, entry))
    _members([entry for _, entry in files], limits)
    files.sort(key=lambda item: (item[1].filename != "[Content_Types].xml", item[1].filename))
    with atomic_zip_output(target, limits) as temporary:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            total = 0
            for path, entry in files:
                _directory(path.parent)
                if _link(path.lstat()):
                    raise UnsafeArchive("Archive input changed to a link")
                size, expected = 0, entry.file_size
                with path.open("rb") as source, archive.open(entry, "w") as output:
                    while True:
                        chunk = source.read(CHUNK_BYTES)
                        if not chunk:
                            break
                        size += len(chunk)
                        total += len(chunk)
                        if size > limits.max_file_bytes or total > limits.max_total_bytes:
                            raise UnsafeArchive("Archive pack input bytes exceed limit")
                        output.write(chunk)
                if size != expected:
                    raise UnsafeArchive("Archive input changed while packing")
    return target


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("extract", "pack"))
    parser.add_argument("source")
    parser.add_argument("destination")
    parser.add_argument("--skip-hidden", action="store_true", help="pack时跳过隐藏杂项，保留_rels/.rels")
    args = parser.parse_args()
    if args.operation == "extract":
        if args.skip_hidden:
            parser.error("--skip-hidden is only valid for pack")
        safe_extract_zip(args.source, args.destination)
    else:
        atomic_pack_zip(args.source, args.destination, skip_hidden=args.skip_hidden)


if __name__ == "__main__":
    main()
