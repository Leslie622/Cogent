"""办公技能脚本的真实行为回归：使用随包 Python 库，不需要模型或网络。"""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile

sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[2]
SKILLS = REPO / "src/plugins/office/skills"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def command(module, name, *args):
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            module._COMMANDS[name](list(map(str, args)))
        except SystemExit as exc:
            assert exc.code in (None, 0), (name, exc.code)


def forms(root):
    from reportlab.pdfgen import canvas
    from PIL import Image, ImageChops
    import pikepdf

    module = load("cogent_pdf_forms_regression", SKILLS / "pdf/scripts/pdf.py")
    source = root / "form.pdf"
    drawing = canvas.Canvas(str(source), pagesize=(300, 220))
    drawing.drawString(30, 195, "Editable form")
    drawing.acroForm.textfield(name="name", x=30, y=140, width=240, height=28, fontSize=12)
    drawing.acroForm.textfield(name="notes", x=30, y=60, width=240, height=55, fontSize=12, fieldFlags="multiline")
    drawing.acroForm.checkbox(name="agree", x=30, y=25, checked=False)
    drawing.showPage()
    drawing.save()

    # 同一字段的命名父节点与 Widget 分开，覆盖继承 /FT、/Ff 和多 Widget 表达。
    with pikepdf.open(source) as document:
        widget = document.Root.AcroForm.Fields[0]
        parent = document.make_indirect(pikepdf.Dictionary(T=widget["/T"], FT=widget["/FT"], Kids=pikepdf.Array([widget])))
        del widget["/T"]
        del widget["/FT"]
        widget["/Parent"] = parent
        document.Root.AcroForm.Fields[0] = parent
        document.save(root / "source.pdf")
    source = root / "source.pdf"
    filled = root / "filled.pdf"
    command(module, "form.fill", source, "-o", filled, "-d", json.dumps({"name": "张三 中文", "notes": "第一行\n第二行", "agree": "true"}, ensure_ascii=False))
    with pikepdf.open(filled) as document:
        fields = document.Root.AcroForm.Fields
        assert str(fields[0]["/V"]) == "张三 中文"
        assert str(fields[1]["/V"]) == "第一行\n第二行"
        assert str(fields[2]["/V"]) != "/Off"
        assert not document.Root.AcroForm.NeedAppearances
        appearance = fields[0].Kids[0].AP.N
        fonts = appearance.Resources.Font
        assert any("/FontDescriptor" in font and "/FontFile2" in font.FontDescriptor for font in fonts.values()), "CJK font was not embedded"
        assert appearance.read_bytes(), "Missing widget appearance"
        default_font = str(fields[0].DA).split()[0]
        editable_font = document.Root.AcroForm.DR.Font[default_font]
        assert str(editable_font.Subtype) == "/Type0"
        assert str(editable_font.Encoding) == "/Identity-H"
        assert len(editable_font.DescendantFonts[0].FontDescriptor.FontFile2.read_bytes()) > 100_000
        # 默认嵌入常用字子集（GB2312 一级 + ASCII + 已填值），不再是 10 MB 整嵌。
        embedded = len(editable_font.DescendantFonts[0].FontDescriptor.FontFile2.read_bytes())
        assert 400_000 < embedded < 2_500_000, f"Editable font subset size unexpected: {embedded}"
        assert str(editable_font.DescendantFonts[0].CIDToGIDMap) == "/Identity"
    full = root / "filled-full.pdf"
    command(module, "form.fill", source, "-o", full, "--full-font", "-d", json.dumps({"name": "张三 中文"}, ensure_ascii=False))
    with pikepdf.open(full) as document:
        font_file = document.Root.AcroForm.DR.Font[str(document.Root.AcroForm.Fields[0].DA).split()[0]].DescendantFonts[0].FontDescriptor.FontFile2
        assert len(font_file.read_bytes()) > 5_000_000, "--full-font did not embed the complete font"
    command(module, "form.render", source, root / "before", "--max-dim", "1000")
    command(module, "form.render", filled, root / "after", "--max-dim", "1000")
    with Image.open(root / "before/page_1.png") as before, Image.open(root / "after/page_1.png") as after:
        width, height = after.size
        crop = (int(width * 32 / 300), int(height * 54 / 220), int(width * 268 / 300), int(height * 78 / 220))
        difference = ImageChops.difference(before.convert("RGB"), after.convert("RGB")).crop(crop)
        assert difference.getbbox() is not None, "Text widget is absent from form rendering"
        assert sum(max(pixel) > 40 for pixel in difference.get_flattened_data()) > 50, "No visible Chinese form value"
    # 第二次编辑由另一实现按 /DA 和 /DR 重建外观，验证不依赖首个值的字体子集。
    from pypdf import PdfWriter
    edited = PdfWriter(clone_from=filled)
    edited.update_page_form_field_values(edited.pages[0], {"name": "李四更新"}, auto_regenerate=False)
    updated_widget = edited.pages[0]["/Annots"][0].get_object()
    from reportlab.pdfbase import pdfmetrics
    face = pdfmetrics.getFont("CogentFormNotoSansSCRegular").face
    expected = "".join(f"{face.charToGlyph[ord(char)]:04x}" for char in "李四更新").encode("ascii")
    assert expected in updated_widget["/AP"]["/N"].get_data().lower(), "Secondary editor fell back to unsupported font encoding"
    with (root / "edited-again.pdf").open("wb") as stream:
        edited.write(stream)
    command(module, "form.render", root / "edited-again.pdf", root / "edited", "--max-dim", "1000")
    with Image.open(root / "after/page_1.png") as before, Image.open(root / "edited/page_1.png") as after:
        difference = ImageChops.difference(before.convert("RGB"), after.convert("RGB")).crop(crop)
        assert sum(max(pixel) > 40 for pixel in difference.get_flattened_data()) > 50, "Editing with the full Unicode DA/DR font failed"
    # 缺字体或不能可靠编码的非 BMP 值必须明确失败，不能输出空白/方块外观。
    import os
    for text, font_directory in [("𠀀", os.environ["COGENT_OFFICE_FONTS_DIR"]), ("中文", str(root / "missing-fonts"))]:
        previous = os.environ["COGENT_OFFICE_FONTS_DIR"]
        os.environ["COGENT_OFFICE_FONTS_DIR"] = font_directory
        try:
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                try:
                    module.form_fill([str(source), "-o", str(root / "rejected.pdf"), "-d", json.dumps({"name": text})])
                except SystemExit as exc:
                    assert exc.code not in (None, 0)
                else:
                    raise AssertionError("Unsupported form value was silently accepted")
            assert not (root / "rejected.pdf").exists()
        finally:
            os.environ["COGENT_OFFICE_FONTS_DIR"] = previous


def metadata(root):
    from pypdf import PdfReader, PdfWriter
    module = load("cogent_pdf_metadata_regression", SKILLS / "pdf/scripts/pdf.py")
    source, output = root / "metadata.pdf", root / "branded.pdf"
    writer = PdfWriter()
    writer.add_blank_page(200, 200)
    writer.add_metadata({"/Subject": "Original subject", "/Keywords": "preserve,metadata", "/Title": "Original title"})
    writer.add_outline_item("Original bookmark", 0)
    writer.add_attachment("original.txt", b"preserved attachment")
    writer.page_mode = "/UseOutlines"
    with source.open("wb") as stream:
        writer.write(stream)
    command(module, "meta.brand", source, "-o", output, "-a", "Cogent regression")
    reader = PdfReader(output)
    assert reader.metadata.subject == "Original subject"
    assert reader.metadata.get("/Keywords") == "preserve,metadata"
    assert reader.metadata.title == "Original title"
    assert reader.metadata.author == "Cogent regression"
    assert reader.outline[0].title == "Original bookmark"
    assert reader.attachments["original.txt"] == [b"preserved attachment"]
    assert reader.page_mode == "/UseOutlines"


def row_heights(root):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment
    module = load("cogent_xlsx_heights_regression", SKILLS / "xlsx/templates/base.py")
    sheet = Workbook().active
    sheet["B1"] = "Header"
    sheet["B2"] = "=SUM(" + ",".join(["1"] * 120) + ")"
    sheet["B3"] = "中文长文字" * 20
    sheet.column_dimensions["B"].width = 12
    for cell in (sheet["B2"], sheet["B3"]):
        cell.alignment = Alignment(wrap_text=True)
    sheet.row_dimensions[2].height = 30
    module.auto_fit_row_heights(sheet, header_row=1)
    assert sheet.row_dimensions[2].height == 30, "Formula source expanded row height"
    assert sheet.row_dimensions[3].height > 30, "Literal wrapped text no longer expands"
    cache = Workbook().active
    cache["B2"] = "公式返回的多行文字\n" * 4
    module.auto_fit_row_heights(sheet, header_row=1, cached_ws=cache)
    assert sheet.row_dimensions[2].height > 30, "Cached formula result ignored"


def add_toc_field(document):
    """夹具保留真实 TOC 域，便于同时覆盖回填和最终只读校验。"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    start = document.add_paragraph()
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    start.add_run()._r.append(begin)
    instruction = OxmlElement("w:instrText")
    instruction.text = ' TOC \\o "1-3" \\h '
    start.add_run()._r.append(instruction)
    separate = OxmlElement("w:fldChar")
    separate.set(qn("w:fldCharType"), "separate")
    start.add_run()._r.append(separate)
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    document.add_paragraph().add_run()._r.append(end)


def toc(root):
    from docx import Document
    from docx.enum.section import WD_SECTION
    from docx.shared import Twips
    from lxml import etree
    import zipfile
    module = load("cogent_docx_toc_regression", SKILLS / "docx/scripts/add_toc_placeholders.py")
    document = Document()
    add_toc_field(document)
    for index in range(20):
        document.add_paragraph("正文 " * 20)
    document.add_heading("真实标题", 1)
    path = root / "toc.docx"
    document.save(path)
    entries = module._extract_headings_from_docx(str(path))
    assert entries == [{"level": 1, "text": "真实标题", "page": "待更新"}]
    with contextlib.redirect_stdout(io.StringIO()):
        # 重复调用必须复用书签，不能丢失 PAGEREF 链接。
        module.add_toc_placeholders(path, entries)
        module.add_toc_placeholders(path, entries)
    with zipfile.ZipFile(path) as archive:
        xml = etree.fromstring(archive.read("word/document.xml"))
        namespace = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
        codes = xml.xpath("//w:instrText/text()", namespaces=namespace)
        assert any("TOC " in code for code in codes)
        assert any("PAGEREF _Toc" in code for code in codes)
        assert "待更新" in xml.xpath("//w:t/text()", namespaces=namespace)
        assert len(xml.xpath("//w:bookmarkStart", namespaces=namespace)) == 1
        assert xml.xpath('//w:fldChar[@w:fldCharType="begin"]/@w:dirty', namespaces=namespace) == ["true", "true"]
        assert xml.xpath('//w:p[.//w:instrText[contains(text(), "PAGEREF ")]]/w:pPr/w:pStyle/@w:val', namespaces=namespace) == ["9"]
    from pypdf import PdfWriter
    from pypdf.constants import PageLabelStyle
    writer = PdfWriter()
    for _ in range(7):
        writer.add_blank_page(200, 200)
    writer.add_outline_item("真实标题", 1)
    with (root / "toc-layout.pdf").open("wb") as stream:
        writer.write(stream)
    resolved = module._entries_from_pdf(path, root / "toc-layout.pdf", entries)
    with contextlib.redirect_stdout(io.StringIO()):
        module.add_toc_placeholders(path, resolved)
    module._verify_pdf_pages(path, root / "toc-layout.pdf", entries)
    writer.set_page_label(0, 6, style=PageLabelStyle.DECIMAL, start=2)
    with (root / "shifted-layout.pdf").open("wb") as stream:
        writer.write(stream)
    try:
        module._verify_pdf_pages(path, root / "shifted-layout.pdf", entries)
    except ValueError:
        pass
    else:
        raise AssertionError("Changed final pagination was silently accepted")

    # 使用实际节几何；中间目录节不能误取封面节或文末节。
    for index, (width, left, right, gutter, middle_section) in enumerate([
        (11906, 1701, 1417, 0, False),
        (16838, 1200, 900, 240, False),
        (12500, 1400, 1100, 240, True),
    ]):
        layout = Document()
        if middle_section:
            section = layout.sections[0]
            section.page_width = Twips(20000)
            section.left_margin = section.right_margin = Twips(0)
            layout.add_paragraph("Cover")
            section = layout.add_section(WD_SECTION.NEW_PAGE)
        else:
            section = layout.sections[0]
        section.page_width = Twips(width)
        section.left_margin = Twips(left)
        section.right_margin = Twips(right)
        section.gutter = Twips(gutter)
        add_toc_field(layout)
        if middle_section:
            section = layout.add_section(WD_SECTION.NEW_PAGE)
            section.page_width = Twips(10000)
            section.left_margin = section.right_margin = Twips(1800)
            section.gutter = Twips(0)
        for level in range(1, 4):
            layout.add_heading(f"Level {level}", level)
        layout_path = root / f"toc-width-{index}.docx"
        layout.save(layout_path)
        headings = module._extract_headings_from_docx(layout_path)
        for _ in range(2):
            with contextlib.redirect_stdout(io.StringIO()):
                module.add_toc_placeholders(layout_path, headings)
            with zipfile.ZipFile(layout_path) as archive:
                xml = etree.fromstring(archive.read("word/document.xml"))
                styles = etree.fromstring(archive.read("word/styles.xml"))
            actual = xml.xpath('//w:p[.//w:instrText[contains(text(), "PAGEREF ")]]/w:pPr/w:tabs/w:tab[@w:val="right"]/@w:pos', namespaces=namespace)
            expected = str(width - left - right - gutter)
            assert actual == [expected] * 3, (index, actual, expected)
            for name in ("toc 1", "toc 2", "toc 3"):
                actual = styles.xpath('//w:style[w:name/@w:val="' + name + '"]/w:pPr/w:tabs/w:tab[@w:val="right"]/@w:pos', namespaces=namespace)
                assert actual == [expected], (name, actual, expected)

        # 修改既有目录节宽后再运行：Word 更新域所用样式也必须同步，保留其余格式。
        resized = Document(layout_path)
        target = resized.sections[1 if middle_section else 0]
        target.page_width = Twips(width + 600)
        resized.save(layout_path)
        with contextlib.redirect_stdout(io.StringIO()):
            module.add_toc_placeholders(layout_path, headings)
        with zipfile.ZipFile(layout_path) as archive:
            styles = etree.fromstring(archive.read("word/styles.xml"))
        actual = styles.xpath('//w:style[w:name/@w:val="toc 1"]/w:pPr/w:tabs/w:tab[@w:val="right"]/@w:pos', namespaces=namespace)
        assert actual == [str(width + 600 - left - right - gutter)], actual


def toc_pdf(root):
    from docx import Document
    from docx.enum.section import WD_SECTION
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from pypdf import PdfReader, PdfWriter
    from pypdf.constants import PageLabelStyle
    from reportlab.pdfgen import canvas
    module = load("cogent_docx_pdf_toc_regression", SKILLS / "docx/scripts/add_toc_placeholders.py")
    document = Document()
    for title in ["Alpha", "Beta", "Gamma"]:
        document.add_heading(title, 1)
    path = root / "source.docx"
    document.save(path)
    entries = module._extract_headings_from_docx(path)
    writer = PdfWriter()
    for _ in range(7):
        writer.add_blank_page(200, 200)
    for title, index in [("Alpha", 1), ("Beta", 3), ("Gamma", 5)]:
        writer.add_outline_item(title, index)
    pdf_path = root / "layout.pdf"
    with pdf_path.open("wb") as stream:
        writer.write(stream)
    assert [entry["page"] for entry in module._entries_from_pdf(path, pdf_path, entries)] == ["2", "4", "6"]
    # PDF 的显式逻辑页标签优先于物理页：封面罗马页，正文从 1 起。
    writer.set_page_label(0, 1, style=PageLabelStyle.LOWERCASE_ROMAN, start=1)
    writer.set_page_label(2, 6, style=PageLabelStyle.DECIMAL, start=1)
    with (root / "labeled.pdf").open("wb") as stream:
        writer.write(stream)
    assert [entry["page"] for entry in module._entries_from_pdf(path, root / "labeled.pdf", entries)] == ["ii", "2", "4"]
    # 源 Word 重启页码但 PDF 未导出标签时不能冒充物理页码正确。
    numbering = OxmlElement("w:pgNumType")
    numbering.set(qn("w:fmt"), "lowerRoman")
    document.sections[0]._sectPr.append(numbering)
    document.save(path)
    try:
        module._entries_from_pdf(path, pdf_path, entries)
    except ValueError:
        pass
    else:
        raise AssertionError("Physical pages accepted for Roman section numbering")
    document.sections[0]._sectPr.remove(numbering)
    document.add_heading("Alpha", 1)
    document.save(path)
    duplicates = module._extract_headings_from_docx(path)
    try:
        module._entries_from_pdf(path, pdf_path, duplicates)
    except ValueError:
        pass
    else:
        raise AssertionError("Duplicate title was silently mapped to one outline page")
    # 独立命名目标可消除同名标题歧义。
    for index, paragraph in enumerate(document.paragraphs):
        bookmark = OxmlElement("w:bookmarkStart")
        bookmark.set(qn("w:id"), str(index + 1))
        bookmark.set(qn("w:name"), f"_Toc{index + 1}")
        paragraph._p.insert(0, bookmark)
        writer.add_named_destination(f"_Toc{index + 1}", index + 1)
    document.save(path)
    with (root / "named.pdf").open("wb") as stream:
        writer.write(stream)
    assert len(module._entries_from_pdf(path, root / "named.pdf", duplicates)) == 4

    # LibreOffice 常见的无 /PageLabels 三节文档：只认导航目标和实际印刷页码。
    restarted = Document()
    restarted.add_paragraph("Cover")
    roman_section = restarted.add_section(WD_SECTION.NEW_PAGE)
    numbering = OxmlElement("w:pgNumType")
    numbering.set(qn("w:fmt"), "lowerRoman")
    numbering.set(qn("w:start"), "1")
    roman_section._sectPr.append(numbering)
    restarted.add_heading("Preface", 1)
    add_toc_field(restarted)
    body_section = restarted.add_section(WD_SECTION.NEW_PAGE)
    numbering = body_section._sectPr.find(qn("w:pgNumType"))
    numbering.set(qn("w:fmt"), "decimal")
    numbering.set(qn("w:start"), "1")
    restarted.add_heading("Alpha", 1)
    restarted.add_heading("Beta", 2)
    restarted_path = root / "restarted.docx"
    restarted.save(restarted_path)
    headings = module._extract_headings_from_docx(restarted_path)
    with contextlib.redirect_stdout(io.StringIO()):
        module.add_toc_placeholders(restarted_path, headings)

    def exported_pdf(name, last_footer="Page 2 of 2", beta_outline=True):
        pdf = root / name
        drawing = canvas.Canvas(str(pdf), pagesize=(300, 400))
        drawing.setFont("Helvetica", 12)
        drawing.drawString(40, 320, "Cover")
        drawing.showPage()
        for index, (title, footer) in enumerate([
            ("Preface", "i"), ("Alpha", "1 / 2"), ("Beta", last_footer)
        ]):
            drawing.bookmarkPage(f"heading-{index}")
            if title != "Beta" or beta_outline:
                drawing.addOutlineEntry(title, f"heading-{index}", level=0)
            drawing.drawString(40, 330, title)
            if title == "Preface":
                # 正文标题也出现在目录中，不得误当目标页。
                drawing.drawString(40, 280, "Alpha ............... 1")
                drawing.drawString(40, 250, "Beta ................ 2")
            if footer is not None:
                if isinstance(footer, list):
                    for x, text in footer:
                        drawing.drawString(x, 20, text)
                else:
                    drawing.drawString(100, 20, footer)
            drawing.showPage()
        drawing.save()
        assert "/PageLabels" not in PdfReader(pdf).trailer["/Root"]
        return pdf

    exported = exported_pdf("restarted.pdf")
    resolved = module._entries_from_pdf(restarted_path, exported, headings)
    assert [entry["page"] for entry in resolved] == ["i", "1", "2"], resolved
    with contextlib.redirect_stdout(io.StringIO()):
        module.add_toc_placeholders(restarted_path, resolved)
    before = restarted_path.read_bytes()
    module._verify_pdf_pages(restarted_path, exported, headings)
    assert restarted_path.read_bytes() == before, "Final verification modified the DOCX"
    spaced = exported_pdf("restarted-spaced-footer.pdf", [(40, "Confidential"), (230, "Page 2")])
    module._verify_pdf_pages(restarted_path, spaced, headings)

    for name, footer, beta_outline in [
        ("restarted-shift.pdf", "Page 3 of 3", True),
        ("restarted-missing-footer.pdf", None, True),
        ("restarted-ambiguous-footer.pdf", "1 2", True),
        ("restarted-year-footer.pdf", "Copyright 2026 Example", True),
        ("restarted-spaced-year.pdf", [(40, "Copyright"), (170, "2026")], True),
        ("restarted-two-elements.pdf", [(40, "1"), (230, "2")], True),
        ("restarted-mixed-elements.pdf", [(40, "1"), (230, "Page 2")], True),
        ("restarted-missing-navigation.pdf", "Page 2 of 2", False),
    ]:
        invalid = exported_pdf(name, footer, beta_outline)
        try:
            module._verify_pdf_pages(restarted_path, invalid, headings)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Invalid final PDF was accepted: {name}")
        assert restarted_path.read_bytes() == before, name

    duplicate_document = Document(restarted_path)
    duplicate_document.add_heading("Alpha", 1)
    duplicate_path = root / "restarted-duplicate.docx"
    duplicate_document.save(duplicate_path)
    try:
        module._entries_from_pdf(duplicate_path, exported, module._extract_headings_from_docx(duplicate_path))
    except ValueError:
        pass
    else:
        raise AssertionError("Duplicate titles were resolved without unique PDF destinations")


def page_map(root):
    """普通地图可给出文本线索，严格回填只认导航；缺失页脚不能伪装成物理页码。
    夹具用标准字体与 ASCII 标题：ReportLab 动态子集字体的后续分片缺 ToUnicode，会让 pdfplumber 读出错误字符，
    真实 LibreOffice 导出的中文 PDF 不受影响（03/04 场景实测）。"""
    from docx import Document
    from docx.enum.section import WD_SECTION
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from reportlab.pdfgen import canvas
    import subprocess

    module = load("cogent_docx_page_map_regression", SKILLS / "docx/scripts/page_map.py")

    def entries_command(source):
        # 走真实 CLI 的模块查找环境，覆盖互相调用脚本时的同目录依赖。
        return subprocess.run([
            sys.executable, "-B", str(SKILLS / "docx/scripts/page_map.py"),
            str(pdf_path), "--docx", str(source), "--entries"
        ], capture_output=True, text=True, encoding="utf-8", check=False, timeout=15)
    for text, expected in [
        ("1/20", "1"), ("1 / 20", "1"), ("Page 1 of 20", "1"),
        ("第 1 页 共 20 页", "1"), ("第 1 页", "1"), ("iv", "iv"),
        ("1 2", None), ("", None), ("Page 1 of 20 2026", None),
        ("Copyright 2026 Example", None), ("Section IV", None), ("CIVIC", None),
    ]:
        assert module.printed_page_number(text) == expected, (text, expected)
    document = Document()
    for title in ["Cover", "Contents", "Chapter 1 General", "1.1 Scope", "Chapter 2 Details", "Appendix No Bookmark"]:
        document.add_heading(title, 1 if not title[0].isdigit() else 2)
    docx_path = root / "source.docx"
    document.save(docx_path)
    pdf_path = root / "exported.pdf"
    drawing = canvas.Canvas(str(pdf_path), pagesize=(300, 400))
    # 第 1 页封面（无页码），第 2 页目录（罗马 I，点线引导），第 3–5 页正文（页脚 1–3）。
    drawing.setFont("Helvetica", 14)
    drawing.drawString(40, 300, "Cover")
    drawing.showPage()
    drawing.drawString(40, 360, "Contents")
    for offset, title in enumerate(["Chapter 1 General", "1.1 Scope", "Chapter 2 Details"]):
        drawing.drawString(40, 320 - offset * 24, title + " " + "." * 20 + " " + str(offset + 1))
    drawing.drawString(150, 20, "I")
    drawing.showPage()
    for index, title in enumerate(["Chapter 1 General", "1.1 Scope", "Chapter 2 Details"]):
        key = "bm%d" % (index + 2)
        drawing.bookmarkPage(key)
        drawing.addOutlineEntry(title, key, level=0)
        drawing.drawString(40, 340, title)
        if index == 2:
            # 附录标题只出现在正文，不进书签：验证正文检索兜底（同页）。
            drawing.drawString(40, 300, "Appendix No Bookmark")
        drawing.drawString(150, 20, str(index + 1))
        drawing.showPage()
    drawing.save()

    buffer = io.StringIO()
    with contextlib.redirect_stdout(buffer):
        code = module.main([str(pdf_path), "--docx", str(docx_path), "--json"])
    assert code == 0, buffer.getvalue()
    report = json.loads(buffer.getvalue())
    assert report["pages"] == 5 and report["tocPages"] == [2], report
    assert report["printedPageNumbers"] == {"1": None, "2": "I", "3": "1", "4": "2", "5": "3"}, report["printedPageNumbers"]
    by_title = {item["text"]: item for item in report["headings"]}
    assert by_title["Chapter 1 General"]["page"] == 3 and by_title["Chapter 1 General"]["printed"] == "1" and by_title["Chapter 1 General"]["via"] == "outline"
    assert by_title["Appendix No Bookmark"]["page"] == 5 and by_title["Appendix No Bookmark"]["via"] == "text"
    assert by_title["Cover"]["page"] == 1 and by_title["Cover"]["printed"] is None, by_title["Cover"]
    assert by_title["Contents"]["page"] == 2 and by_title["Contents"]["printed"] == "I", by_title["Contents"]
    result = entries_command(docx_path)
    assert result.returncode == 3 and not result.stdout, (result.returncode, result.stdout, result.stderr)

    # 严格回填的标题均有 PDF 导航；分节编号强制读取实际页脚。
    strict = Document()
    numbering = OxmlElement("w:pgNumType")
    numbering.set(qn("w:fmt"), "upperRoman")
    strict.sections[0]._sectPr.append(numbering)
    section = strict.add_section(WD_SECTION.NEW_PAGE)
    numbering = section._sectPr.find(qn("w:pgNumType"))
    numbering.set(qn("w:fmt"), "decimal")
    numbering.set(qn("w:start"), "1")
    for title in ["Chapter 1 General", "1.1 Scope", "Chapter 2 Details"]:
        strict.add_heading(title, 1 if not title[0].isdigit() else 2)
    strict_path = root / "strict.docx"
    strict.save(strict_path)
    result = entries_command(strict_path)
    assert result.returncode == 0 and json.loads(result.stdout) == [
        {"level": 1, "text": "Chapter 1 General", "page": "1"}, {"level": 2, "text": "1.1 Scope", "page": "2"},
        {"level": 1, "text": "Chapter 2 Details", "page": "3"}
    ], (result.returncode, result.stdout, result.stderr)
    # 正文出现、完全缺失或同名标题都不能让严格模式猜测落页。
    for index, title in enumerate(["Appendix No Bookmark", "Missing Heading", "Chapter 1 General"]):
        invalid = Document(strict_path)
        invalid.add_heading(title, 1)
        invalid_path = root / f"strict-invalid-{index}.docx"
        invalid.save(invalid_path)
        result = entries_command(invalid_path)
        assert result.returncode == 3 and not result.stdout, (title, result.returncode, result.stdout, result.stderr)

def docx_zipfile(root):
    """DOCX 批注 OOXML 流程只依赖随包标准库 zipfile（不调用系统 zip/unzip）：
    解包到工作目录、补 comments.xml 与关系/内容类型、回包到新的兄弟 *_updated.docx，跳过隐藏文件，原件字节不变。"""
    import zipfile
    from docx import Document

    helper = load("cogent_archive", REPO / "src/plugins/office/python/cogent_archive.py")

    source = root / "input.docx"
    document = Document()
    document.add_paragraph("Text being commented on")
    document.save(source)
    original = source.read_bytes()

    work = root / "work"
    helper.safe_extract_zip(source, work)
    assert not (work / "word/comments.xml").exists()
    (work / "word/comments.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:comment w:id="1" w:author="Reviewer" w:date="2026-12-03T00:00:00Z" w:initials="R">'
        '<w:p><w:r><w:t>This section needs more detail.</w:t></w:r></w:p></w:comment></w:comments>',
        encoding="utf-8",
    )
    rels = work / "word/_rels/document.xml.rels"
    rels.write_text(rels.read_text(encoding="utf-8").replace(
        "</Relationships>",
        '<Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>',
    ), encoding="utf-8")
    types = work / "[Content_Types].xml"
    types.write_text(types.read_text(encoding="utf-8").replace(
        "</Types>",
        '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>',
    ), encoding="utf-8")
    body = work / "word/document.xml"
    text = body.read_text(encoding="utf-8")
    assert text.count("<w:r>") >= 1
    text = text.replace("<w:r>", '<w:commentRangeStart w:id="1"/><w:r>', 1)
    text = text.replace("</w:r>", '</w:r><w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r>', 1)
    body.write_text(text, encoding="utf-8")
    (work / ".DS_Store").write_bytes(b"")

    deliverable = root / "input_updated.docx"
    assert deliverable != source
    helper.atomic_pack_zip(work, deliverable, skip_hidden=True)

    assert source.read_bytes() == original, "original docx was modified"
    with zipfile.ZipFile(deliverable) as archive:
        assert archive.testzip() is None
        names = archive.namelist()
    assert "word/comments.xml" in names and "[Content_Types].xml" in names and not any(".DS_Store" in name for name in names), names
    reopened = Document(deliverable)
    comments = getattr(reopened, "comments", None)
    if comments is not None:
        assert len(list(comments)) == 1 and "more detail" in list(comments)[0].text, list(comments)
    assert reopened.paragraphs[0].text == "Text being commented on"

if __name__ == "__main__":
    case = sys.argv[1]
    with tempfile.TemporaryDirectory(prefix="cogent-office-scripts-") as directory:
        globals()[case](Path(directory))
    print(json.dumps({"case": case, "ok": True}))
