"""安全 ZIP 的标准库恶意夹具与办公脚本真实行为；预算用小字节值验证。"""
import contextlib
from dataclasses import replace
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
from unittest.mock import patch
import warnings
import zipfile
import zlib

sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[2]
SKILLS = REPO / "src/plugins/office/skills"
HELPER = REPO / "src/plugins/office/python/cogent_archive.py"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


archive = load("cogent_archive", HELPER)


def make_zip(path, entries):
    with warnings.catch_warnings(), zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as output:
        warnings.simplefilter("ignore", UserWarning)
        for name, data in entries:
            output.writestr(name, data)


def rejected(source, target, limits=archive.DEFAULT_LIMITS):
    try:
        archive.safe_extract_zip(source, target, limits)
    except (archive.UnsafeArchive, zipfile.BadZipFile):
        pass
    else:
        raise AssertionError("Unsafe archive was accepted")
    assert not target.exists()
    assert not list(target.parent.glob(".cogent-extract-*")), "Extraction staging leaked"


def paths(root):
    source = root / "bad.zip"
    for name in ("../escape", "/absolute", "C:/drive", "a\\b", "a//b", "a/../b", "a:stream", "NUL.txt", "COM¹.txt", "trailing.", "space ", "SHORT~1.TXT"):
        make_zip(source, [(name, b"x")])
        if name == "a\\b":
            # Windows的ZIP写者会自动规范分隔符；修改原始归档字节才能覆盖外部反斜杠输入。
            source.write_bytes(source.read_bytes().replace(b"a/b", b"a\\b"))
        rejected(source, root / "output")
    make_zip(source, [("badXname", b"x")])
    source.write_bytes(source.read_bytes().replace(b"badXname", b"bad\0name"))
    rejected(source, root / "output")
    for names in (("same", "same"), ("Word/a", "word/b"), ("same", "SAME"), ("é", "e\u0301"), ("parent", "parent/child"), ("parent/child", "parent")):
        make_zip(source, [(name, b"x") for name in names])
        rejected(source, root / "output")
    assert not (root.parent / "escape").exists()


def metadata(root):
    source = root / "bad.zip"
    for mode in (stat.S_IFLNK, stat.S_IFCHR, stat.S_IFBLK, stat.S_IFIFO, stat.S_IFSOCK):
        info = zipfile.ZipInfo("unsafe")
        info.create_system = 3
        info.external_attr = (mode | 0o600) << 16
        make_zip(source, [(info, b"target")])
        rejected(source, root / "output")
    make_zip(source, [("encrypted", b"x")])
    data = bytearray(source.read_bytes())
    local, central = data.index(b"PK\x03\x04"), data.index(b"PK\x01\x02")
    struct.pack_into("<H", data, local + 6, 1)
    struct.pack_into("<H", data, central + 8, 1)
    source.write_bytes(data)
    rejected(source, root / "output")
    # 元数据跨度看似完整，但compressedSize把额外尾字节包进负载；ZipExtFile会忽略zlib EOF后的垃圾。
    make_zip(source, [("body", b"hello" * 100)])
    data = bytearray(source.read_bytes())
    central = data.index(b"PK\x01\x02")
    compressed = struct.unpack_from("<L", data, 18)[0]
    data = data[:central] + b"junk" + data[central:]
    struct.pack_into("<L", data, 18, compressed + 4)
    struct.pack_into("<L", data, central + 4 + 20, compressed + 4)
    struct.pack_into("<L", data, len(data) - 22 + 16, central + 4)
    source.write_bytes(data)
    rejected(source, root / "output")


def headers(root):
    source = root / "header.zip"
    make_zip(source, [("body.txt", b"valid-body")])
    original = source.read_bytes()
    central = original.index(b"PK\x01\x02")
    for offset, fmt, value in ((8, "<H", 0), (6, "<H", 1), (22, "<L", 16 * 1024 * 1024), (14, "<L", 0)):
        data = bytearray(original)
        struct.pack_into(fmt, data, offset, value)
        source.write_bytes(data)
        rejected(source, root / "output")
    for offset, fmt, value in ((central + 8, "<H", 0x10), (central + 34, "<H", 1), (central + 20, "<L", 0xFFFFFFFF)):
        data = bytearray(original)
        struct.pack_into(fmt, data, offset, value)
        source.write_bytes(data)
        rejected(source, root / "output")
    for level in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        with zipfile.ZipFile(source, "w", compression=level) as output:
            output.writestr("body.txt", b"descriptor body PK\x07\x08 payload")
        raw = source.read_bytes()
        central = raw.index(b"PK\x01\x02")
        for signed in (False, True):
            descriptor = (b"PK\x07\x08" if signed else b"") + raw[central + 16:central + 28]
            data = bytearray(raw[:central] + descriptor + raw[central:])
            new_central = central + len(descriptor)
            struct.pack_into("<H", data, 6, struct.unpack_from("<H", raw, 6)[0] | 8)
            struct.pack_into("<H", data, new_central + 8, struct.unpack_from("<H", raw, central + 8)[0] | 8)
            for field in (14, 18, 22):
                struct.pack_into("<L", data, field, 0)
            struct.pack_into("<L", data, len(data) - 22 + 16, new_central)
            source.write_bytes(data)
            archive.validate_zip(source)
            target = root / "valid-descriptor"
            archive.safe_extract_zip(source, target)
            assert (target / "body.txt").read_bytes() == b"descriptor body PK\x07\x08 payload"
            shutil.rmtree(target)
            data[central + (4 if signed else 0)] ^= 1
            source.write_bytes(data)
            rejected(source, root / "output")
    # 额外未登记字节、两个中央条目借同一本地头、真实压缩流缺终止码均拒绝。
    central = original.index(b"PK\x01\x02")
    data = bytearray(original[:central] + b"extra" + original[central:])
    struct.pack_into("<L", data, len(data) - 22 + 16, central + 5)
    source.write_bytes(data)
    rejected(source, root / "output")
    make_zip(source, [("first", b"a"), ("second", b"b")])
    data = bytearray(source.read_bytes())
    first = data.index(b"PK\x01\x02")
    second = data.index(b"PK\x01\x02", first + 4)
    struct.pack_into("<L", data, second + 42, 0)
    source.write_bytes(data)
    rejected(source, root / "output")
    make_zip(source, [("body", b"hello" * 100)])
    data = bytearray(source.read_bytes())
    central = data.index(b"PK\x01\x02")
    compressed = struct.unpack_from("<L", data, 18)[0]
    data = data[:central - 1] + data[central:]
    struct.pack_into("<L", data, 18, compressed - 1)
    struct.pack_into("<L", data, central - 1 + 20, compressed - 1)
    struct.pack_into("<L", data, len(data) - 22 + 16, central - 1)
    source.write_bytes(data)
    rejected(source, root / "output")


def limits(root):
    source = root / "budget.zip"
    make_zip(source, [("a", b"abc"), ("b", b"def")])
    for changes in ({"max_archive_bytes": 1}, {"max_compressed_bytes": 1}, {"max_entries": 1}, {"max_file_bytes": 2}, {"max_total_bytes": 5}):
        rejected(source, root / "output", replace(archive.DEFAULT_LIMITS, **changes))
    data = bytearray(source.read_bytes())
    end = data.rindex(b"PK\x05\x06")
    struct.pack_into("<H", data, end + 8, 1)
    struct.pack_into("<H", data, end + 10, 1)
    source.write_bytes(data)
    # EOCD也伪造小数量：构造ZipInfo前的有界头扫描必须拒绝真实第二项。
    with patch.object(archive.zipfile, "ZipFile", side_effect=AssertionError("ZipFile allocated before count validation")):
        rejected(source, root / "output", replace(archive.DEFAULT_LIMITS, max_entries=1))
    for value in (-1, 1.5, True):
        try:
            archive.ArchiveLimits(max_file_bytes=value)
        except ValueError:
            pass
        else:
            raise AssertionError("Invalid budget accepted")


def actual(root):
    source = root / "actual.zip"
    make_zip(source, [("a", b"x")])
    reads = []
    class Expanded(io.BytesIO):
        def read(self, size=-1):
            reads.append(size)
            assert 0 < size <= archive.CHUNK_BYTES, "Unbounded ZIP read"
            return super().read(size)
    expanded = Expanded(b"z" * 1000)
    with patch.object(archive.zipfile.ZipFile, "open", return_value=expanded):
        rejected(source, root / "output", replace(archive.DEFAULT_LIMITS, max_file_bytes=8))
    assert reads == [9], reads
    # 未来runtime若不再提供已钉ZipExtFile内部状态，不能把普通read成功当作完整DEFLATE验证。
    with patch.object(archive.zipfile.ZipFile, "open", return_value=io.BytesIO(b"x")):
        rejected(source, root / "output")
    # ZipExtFile原生会按伪造file_size截断，再用伪造短CRC判断成功；助手必须读出真实尾部。
    for directory in (False, True):
        make_zip(source, [("payload/" if directory else "payload", b"z" * 1024)])
        data = bytearray(source.read_bytes())
        local, central = data.index(b"PK\x03\x04"), data.index(b"PK\x01\x02")
        declared = 0 if directory else 1
        crc = zlib.crc32(b"z" * declared)
        struct.pack_into("<I", data, local + 14, crc)
        struct.pack_into("<I", data, central + 16, crc)
        struct.pack_into("<I", data, local + 22, declared)
        struct.pack_into("<I", data, central + 24, declared)
        source.write_bytes(data)
        rejected(source, root / "output", replace(archive.DEFAULT_LIMITS, max_file_bytes=8))
    # 真正损坏的压缩数据也不得留下已展开的早期文件。
    with zipfile.ZipFile(source, "w", compression=zipfile.ZIP_STORED) as output:
        output.writestr("first", b"kept-in-staging")
        output.writestr("second", b"original-payload")
    source.write_bytes(source.read_bytes().replace(b"original-payload", b"modified-payload"))
    rejected(source, root / "output")


def atomic(root):
    tree = root / "tree"
    (tree / "_rels").mkdir(parents=True)
    (tree / "[Content_Types].xml").write_bytes(b"types")
    (tree / "_rels/.rels").write_bytes(b"rels")
    (tree / ".DS_Store").write_bytes(b"stray")
    target = root / "output.docx"
    target.write_bytes(b"old-target")
    with patch.object(archive.os, "replace", side_effect=PermissionError("replace denied")):
        try:
            archive.atomic_pack_zip(tree, target)
        except PermissionError:
            pass
        else:
            raise AssertionError("Replace error swallowed")
    assert target.read_bytes() == b"old-target"
    assert not list(root.glob(".cogent-pack-*"))
    try:
        with archive.atomic_zip_output(target) as temporary:
            temporary.write_bytes(b"partial")
            raise RuntimeError("writer failed")
    except RuntimeError:
        pass
    assert target.read_bytes() == b"old-target"
    assert not list(root.glob(".cogent-pack-*"))
    archive.atomic_pack_zip(tree, target, skip_hidden=True)
    with zipfile.ZipFile(target) as result:
        assert result.namelist() == ["[Content_Types].xml", "_rels/.rels"]
    original = target.read_bytes()
    try:
        archive.safe_extract_zip(target, tree)
    except archive.UnsafeArchive:
        pass
    else:
        raise AssertionError("Existing extraction target replaced")
    assert (tree / "_rels/.rels").read_bytes() == b"rels"
    # 现有用户链接不是可写入的普通目标；平台不允许创建链接时由ZIP链接夹具覆盖。
    link = root / "linked.docx"
    try:
        link.symlink_to(target)
    except OSError:
        return
    try:
        archive.atomic_pack_zip(tree, link)
    except archive.UnsafeArchive:
        pass
    else:
        raise AssertionError("Output symlink accepted")
    assert target.read_bytes() == original


def scripts(root):
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from reportlab.pdfgen import canvas
    footer = load("cogent_footer_test", SKILLS / "docx/scripts/fix_footer_fields.py")
    toc = load("cogent_toc_test", SKILLS / "docx/scripts/add_toc_placeholders.py")
    pdf_toc = load("cogent_pdf_toc_test", SKILLS / "pdf/scripts/toc_validate.py")
    source = root / "source.docx"
    doc = Document()
    doc.add_heading("Heading", 1)
    start = doc.add_paragraph()
    for kind in ("begin", "separate"):
        field = OxmlElement("w:fldChar")
        field.set(qn("w:fldCharType"), kind)
        start.add_run()._r.append(field)
        if kind == "begin":
            code = OxmlElement("w:instrText")
            code.text = ' TOC \\o "1-3" \\h '
            start.add_run()._r.append(code)
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    doc.add_paragraph().add_run()._r.append(end)
    instruction = OxmlElement("w:instrText")
    instruction.text = " PAGE "
    doc.sections[0].footer.paragraphs[0].add_run()._r.append(instruction)
    doc.save(source)
    original = source.read_bytes()
    assert footer.fix_footer_fields(source, dry_run=True)
    assert source.read_bytes() == original
    with patch.object(footer, "atomic_pack_zip", side_effect=PermissionError("save denied")):
        try:
            footer.fix_footer_fields(source)
        except PermissionError:
            pass
        else:
            raise AssertionError("Footer save failure swallowed")
    assert source.read_bytes() == original
    footer.fix_footer_fields(source)
    with zipfile.ZipFile(source) as result:
        assert b"MERGEFORMAT" in result.read("word/footer1.xml")
    original = source.read_bytes()
    with patch.object(toc, "atomic_pack_zip", side_effect=PermissionError("save denied")), contextlib.redirect_stdout(io.StringIO()):
        try:
            toc.add_toc_placeholders(source, [])
        except PermissionError:
            pass
        else:
            raise AssertionError("TOC save failure swallowed")
    assert source.read_bytes() == original
    pdf = root / "layout.pdf"
    drawing = canvas.Canvas(str(pdf))
    drawing.drawString(50, 700, "Heading")
    drawing.save()
    with patch.object(pdf_toc, "atomic_pack_zip", side_effect=PermissionError("save denied")):
        try:
            pdf_toc.fix_docx_accurate_pages(str(source), str(pdf))
        except PermissionError:
            pass
        else:
            raise AssertionError("PDF TOC save failure swallowed")
    assert source.read_bytes() == original
    assert pdf_toc.fix_docx_accurate_pages(str(source), str(pdf))["pass"]
    archive.validate_zip(source)
    malicious = root / "malicious.docx"
    make_zip(malicious, [("../outside", b"payload")])
    for operation in (lambda: footer.fix_footer_fields(malicious), lambda: toc.add_toc_placeholders(malicious, []), lambda: pdf_toc.fix_docx_accurate_pages(str(malicious), str(pdf))):
        try:
            operation()
        except archive.UnsafeArchive:
            pass
        else:
            raise AssertionError("Office script accepted unsafe input")
    assert not (root.parent / "outside").exists()


def exported(root):
    from docx import Document
    source = root / "source.docx"
    Document().save(source)
    for skill, name, args in (("docx", "add_toc_placeholders.py", [str(source), "--entries", "[]"]), ("docx", "fix_footer_fields.py", [str(source), "--dry-run"]), ("pdf", "toc_validate.py", ["check-docx", str(source)])):
        folder = root / (skill + name) / "scripts"
        folder.mkdir(parents=True)
        shutil.copy2(HELPER, folder / "cogent_archive.py")
        shutil.copy2(SKILLS / skill / "scripts" / name, folder / name)
        result = subprocess.run([sys.executable, str(folder / name), *args], cwd=root, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}, capture_output=True, text=True)
        assert result.returncode in (0, 1), (name, result.stdout, result.stderr)
        assert "No module named" not in result.stderr


if __name__ == "__main__":
    case = sys.argv[1]
    with tempfile.TemporaryDirectory(prefix="cogent-archive-test-") as directory:
        globals()[case](Path(directory))
    print(json.dumps({"case": case, "ok": True}))
