"""真实DOCX/XLSX包上的生产库回归；只用临时目录，不修改用户或研究成品。"""
from pathlib import Path
import json
import os
import sys
import tempfile
import zipfile
from copy import copy

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src/plugins/office/python"))
sys.path.insert(0, str(ROOT / "src/plugins/office/kit/docx"))
sys.path.insert(0, str(ROOT / "src/plugins/office/kit/xlsx"))
sys.path.insert(0, str(ROOT / "src/plugins/office/kit/shared"))
from patch import patch_document, digest
from template import render_template
from sheet_kit import formula_compatibility, formula_state, fit_columns, inspect_preservation, assert_preserved, recalculate_checked, probe_inputs
from docx import Document
from openpyxl import Workbook
from lxml import etree
from font_roles import resolve_font_role, register_reportlab_role

def rejected(function, code):
    try: function()
    except Exception as error:
        assert code in str(error), str(error)
    else: raise AssertionError(f"Expected rejection: {code}")

with tempfile.TemporaryDirectory(prefix="cogent-kit-regression-") as temporary:
    root = Path(temporary)
    source, output = root / "source.docx", root / "output.docx"
    document = Document()
    paragraph = document.add_paragraph()
    paragraph.add_run("姓名 张").bold = True
    paragraph.add_run("三 余额 ").italic = True
    paragraph.add_run("268,").font.name = "Noto Sans SC"
    paragraph.add_run("000.00").bold = True
    document.sections[0].header.paragraphs[0].text = "Header unchanged"
    document.save(source)
    sha256 = digest(source)
    report = patch_document(source, output, sha256, [{"find": "张三", "replace": "李四"}, {"find": "268,000.00", "replace": "275,000.00"}])
    assert report["status"] == "pass" and digest(source) == sha256
    changed = Document(output)
    assert changed.paragraphs[0].text == "姓名 李四 余额 275,000.00"
    assert changed.paragraphs[0].runs[0].bold and changed.paragraphs[0].runs[1].italic and changed.paragraphs[0].runs[3].bold
    with zipfile.ZipFile(source) as before, zipfile.ZipFile(output) as after:
        assert before.namelist() == after.namelist()
        assert all(before.read(name) == after.read(name) for name in before.namelist() if name != "word/document.xml")
    # DOM 补丁必须兼容自闭合 <w:t/>、注释中的假 <w:t> 与默认命名空间 xmlns="..."
    dom_edge = root / "dom-edge.docx"
    dom_out = root / "dom-edge-out.docx"
    edge_doc = (
        '<document xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<!-- <w:t>注释干扰节点</w:t> -->'
        '<body><p><r><t/></r><r><t>发票抬头 旧公司</t></r></p></body></document>'
    ).encode("utf-8")
    with zipfile.ZipFile(source) as before, zipfile.ZipFile(dom_edge, "w") as after:
        for item in before.infolist():
            after.writestr(copy(item), edge_doc if item.filename == "word/document.xml" else before.read(item))
    edge_report = patch_document(dom_edge, dom_out, digest(dom_edge), [{"find": "旧公司", "replace": "新公司有限公司"}])
    assert edge_report["status"] == "pass"
    assert "新公司有限公司" in zipfile.ZipFile(dom_out).read("word/document.xml").decode("utf-8")
    assert "注释干扰节点" in zipfile.ZipFile(dom_out).read("word/document.xml").decode("utf-8")
    import importlib.util
    import xml.etree.ElementTree as ET
    postcheck_spec = importlib.util.spec_from_file_location("cogent_docx_postcheck", ROOT / "src/plugins/office/skills/docx/scripts/postcheck.py")
    postcheck_mod = importlib.util.module_from_spec(postcheck_spec)
    sys.modules["cogent_docx_postcheck"] = postcheck_mod
    postcheck_spec.loader.exec_module(postcheck_mod)
    font_doc_root = ET.fromstring(zipfile.ZipFile(source).read("word/document.xml"))
    font_res = postcheck_mod.check_font_fallback(font_doc_root)
    assert font_res.passed, font_res.message
    overlap_xml = ET.fromstring(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="12" w:space="8" w:color="1B365D"/></w:pBdr><w:spacing w:after="60"/></w:pPr><w:r><w:t>主标题</w:t></w:r></w:p>'
        '<w:p><w:r><w:t>副标题正文</w:t></w:r></w:p>'
        '</w:body></w:document>'
    )
    overlap_res = postcheck_mod.check_border_spacing(overlap_xml)
    assert not overlap_res.passed and overlap_res.severity == "error" and "BORDER_SPACING_OVERLAP" in overlap_res.message, overlap_res.message
    cleared_xml = ET.fromstring(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="12" w:space="6" w:color="1B365D"/></w:pBdr><w:spacing w:after="220"/></w:pPr><w:r><w:t>主标题</w:t></w:r></w:p>'
        '<w:p><w:r><w:t>副标题正文</w:t></w:r></w:p>'
        '</w:body></w:document>'
    )
    assert postcheck_mod.check_border_spacing(cleared_xml).passed
    rejected(lambda: patch_document(source, root / "conflict.docx", "0" * 64, [{"find":"张三", "replace":"李四"}]), "REVISION_CONFLICT")
    rejected(lambda: patch_document(source, root / "missing.docx", sha256, [{"find":"不存在", "replace":"李四"}]), "MATCH_NOT_UNIQUE")
    assert not (root / "conflict.docx").exists() and not (root / "missing.docx").exists()
    template = root / "template.docx"
    document = Document(); document.add_paragraph("Hello {{ name }}")
    document.sections[0].header.paragraphs[0].text = "Brand header"
    document.save(template)
    render_template(template, root / "filled.docx", {"name": "张三 & <保留>"}, digest(template))
    assert Document(root / "filled.docx").paragraphs[0].text == "Hello 张三 & <保留>"
    assert Document(root / "filled.docx").sections[0].header.paragraphs[0].text == "Brand header"
    rejected(lambda: render_template(template, root / "undefined.docx", {}, digest(template)), "undefined")
    malicious = Document(); malicious.add_paragraph("{{ name.__class__.__mro__ }}"); malicious.save(root / "malicious.docx")
    rejected(lambda: render_template(root / "malicious.docx", root / "escaped.docx", {"name":"x"}, digest(root / "malicious.docx")), "unsafe")
    assert not (root / "escaped.docx").exists()
    workbook = Workbook(); sheet = workbook.active; sheet.title = "Data"
    sheet.append(["项目", "说明", "公式"]); sheet.append([1, "这是中文列宽", "=A2+1"])
    fit_columns(sheet)
    assert sheet.column_dimensions["B"].width > 12
    path = root / "formulas.xlsx"; workbook.save(path)
    state = formula_state(path)
    assert state["status"] == "unverified" and state["formulaCount"] == 1 and state["missingCaches"]
    assert formula_compatibility('=IF(A1="IFS(",IFS(A1>0,1),0)', normalize=True)["formula"] == '=IF(A1="IFS(",_xlfn.IFS(A1>0,1),0)'
    assert formula_compatibility('=FILTER(A1:A3,A1:A3>0)')["status"] == "unverified"
    cached = root / "cached.xlsx"
    with zipfile.ZipFile(path) as original, zipfile.ZipFile(cached, "w") as target:
        for entry in original.infolist():
            data = original.read(entry)
            if entry.filename == "xl/worksheets/sheet1.xml": data = data.replace(b"<v></v>", b"<v>2</v>")
            target.writestr(copy(entry), data)
    assert formula_state(cached)["status"] == "pass"
    complex_path = root / "complex.xlsm"
    with zipfile.ZipFile(path) as original, zipfile.ZipFile(complex_path, "w") as target:
        for entry in original.infolist(): target.writestr(copy(entry), original.read(entry))
        target.writestr("xl/vbaProject.bin", b"macro-preserve")
        target.writestr("xl/pivotCache/pivotCacheDefinition1.xml", b"<pivot-cache/>")
    assert inspect_preservation(complex_path)["requiresPackagePatch"]
    rejected(lambda: assert_preserved(complex_path, path), "PROTECTED_PART_CHANGED")
    assert assert_preserved(complex_path, complex_path)["status"] == "pass"
    if os.environ.get("COGENT_OFFICE"):
        calculated = root / "recalculated.xlsx"
        assert recalculate_checked(path, calculated)["status"] == "pass"
        sha256 = digest(path)
        successful = probe_inputs(path, [{"sheet":"Data", "cell":"A2", "value":2}], [{"sheet":"Data", "cell":"C2", "expected":3}])
        assert successful["status"] == "pass", successful
        failed = probe_inputs(path, [{"sheet":"Data", "cell":"A2", "value":2}], [{"sheet":"Data", "cell":"C2", "expected":99}])
        assert failed["status"] == "fail", failed
        rejected(lambda: probe_inputs(path, [{"sheet":"Data", "cell":"A2", "value":2}], [{"sheet":"Data", "cell":"A2", "expected":2}]), "REQUIRES_LIVE_FORMULA")
        assert digest(path) == sha256
        assert recalculate_checked(complex_path, root / "unsafe.xlsx")["status"] == "unverified"
        assert not (root / "unsafe.xlsx").exists()
    if os.environ.get("COGENT_OFFICE_FONTS_DIR"):
        from reportlab.pdfgen.canvas import Canvas
        import pypdfium2 as pdfium
        identities = [register_reportlab_role("Calibri", text="Office 123"), register_reportlab_role("宋体", text="中文命中"), register_reportlab_role("楷体", text="中文楷体")]
        output = root / "role-fonts.pdf"
        drawing = Canvas(str(output))
        for index, identity in enumerate(identities):
            drawing.setFont(identity["reportlabName"], 16); drawing.drawString(40, 750 - index * 40, "Office 123" if index == 0 else "中文命中")
        drawing.save()
        from pypdf import PdfReader
        names = {str(font.get_object().get("/BaseFont")) for font in PdfReader(output).pages[0]["/Resources"]["/Font"].values()}
        assert any("Carlito" in name for name in names), names
        assert any("NotoSerifSC" in name for name in names), names
        assert any("LXGWWenKai" in name for name in names), names
        document = pdfium.PdfDocument(str(output)); bitmap = document[0].render(scale=1); bitmap.to_pil().save(root / "role-fonts.png"); document.close()
        rejected(lambda: resolve_font_role("Calibri", text="中文"), "MISSING_GLYPHS")
print(json.dumps({"status": "pass", "docx": "native-patch-template", "xlsx": "formula-preservation"}))
