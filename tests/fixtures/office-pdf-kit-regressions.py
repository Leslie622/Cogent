"""PDF生产入口真实CLI回归；宏是随包依赖，图像与字体身份需另外实际检查。"""
from pathlib import Path
import json
import sys
import tempfile
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src/plugins/office/kit/pdf"))
from typst_kit import compile_pdf, digest

with tempfile.TemporaryDirectory(prefix="cogent-pdf-kit-") as temporary:
    root = Path(temporary); source = root / "report.typ"; output = root / "report.pdf"
    source.write_text('#import "report.typ": report, data-table\n#show: report.with(title: "PDF production")\n= Summary <summary>\n中文与 $a/b + x^2$。#footnote[来源说明。]\n#data-table(columns: (1fr,1fr), header: ([项目],[数量]), rows: ([交付],[72]))\nSee @summary.\n', encoding="utf-8")
    original = digest(source)
    report = compile_pdf(source, output, expected_sha256=original)
    assert digest(source) == original and report["status"] == "pass" and report["dependencies"]
    pdf = PdfReader(output)
    assert len(pdf.pages) == 1
    text = pdf.pages[0].extract_text()
    assert "PDF production" in text and "72" in text, text
    names = {str(value.get_object().get("/BaseFont")) for value in pdf.pages[0]["/Resources"]["/Font"].values()}
    assert any("NotoSansSC" in value for value in names), names
    assert any("STIXTwoMath" in value for value in names), names
    try: compile_pdf(source, root / "conflict.pdf", expected_sha256="0" * 64)
    except ValueError as error: assert "REVISION_CONFLICT" in str(error)
    else: raise AssertionError("Frozen source mismatch accepted")
    external = root / "external.typ"; external.write_text('#import "@preview/not-bundled:1.0.0": *', encoding="utf-8")
    try: compile_pdf(external, root / "external.pdf")
    except RuntimeError as error: assert "COMPILE_FAILED" in str(error)
    else: raise AssertionError("External package unexpectedly available")
    assert not (root / "external.pdf").exists()
print(json.dumps({"status": "pass", "pages": 1, "fonts": sorted(names)}))
