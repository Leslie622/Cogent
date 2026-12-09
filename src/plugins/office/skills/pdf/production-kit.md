# PDF production routes

Choose a route from the required output:

1. **New professional multi-page PDF**: author native `.typ` source and call bundled `cogent-office compile input.typ --output output.pdf`, or `lib/typst_kit.py`. Typst handles long tables, formulas, headings/outline, footnotes and references locally; use only core features or already bundled macros. Never download online packages during a task.
2. **Static HTML/CSS/SVG design**: use restricted `office_print_html` with a Host-authorized static HTML input. The print view cannot execute page JavaScript or fetch network/local resources; render chart data to self-contained SVG/images first. Do not start a browser server or add Playwright.
3. **Existing PDF, AcroForm, merge/split, encryption or object editing**: retain `scripts/pdf.py` with pypdf/pikepdf/ReportLab and existing form appearance/font validation. Typst does not edit original PDFs or fill AcroForms.
4. **Editable DOCX/PPTX/XLSX requested**: produce the original native Office format first and export PDF as a companion. Do not reverse-convert a PDF to claim original editability.

For an explicit bundled HTML font, use `shared/font_roles.py::html_font_faces(["Calibri"])` or `shared/font-roles.mjs::htmlFontFaces(["Calibri"])`, insert the returned CSS into `<style>`, and use that requested family in the document. The helper returns the actual family and SHA-256. Select the necessary faces only: the complete self-contained HTML, including data assets, must fit the 4 MiB print budget. Large CJK faces should use the Typst or ReportLab route. An absent font or unsupported glyph must be reported; system fallback is not evidence of a bundled face.

`lib/typst_kit.py` expands the exact bundled `#import "report.typ": report, data-table` declaration below into a private self-contained source and records the macro digest. Direct `cogent-office compile` requires self-contained source; arbitrary local files, packages and directory access are not transferred into the Host root. No external packages are required:

```typst
#import "report.typ": report, data-table
#show: report.with(title: "季度回顾", author: "内部草稿")
#outline(title: [目录])
= 摘要 <summary>
本报告包含可搜索文字与矢量数学：$a/b + x^2$。
#footnote[来源与口径说明。]
= 数据
#data-table(columns: (1fr, 2fr), header: ([项目], [说明]), rows: ([交付], [120 项]))
参见 @summary。
```

```bash
cogent-python "${COGENT_SKILL_DIR}/lib/typst_kit.py" input.typ output.pdf --sha256 "<actual input SHA-256>"
```

Compiler failures propagate and the source stays unchanged. The receipt reports `visual: unverified`. Run PDF QA, inspect final page count/text/fonts and actually review all rendered pages before certification. Fonts, imports and output bytes belong to the same candidate version; source or dependency changes invalidate old evidence. Complex forms, tagged PDF/PDF-A claims and uncommon publishing features need specific validators.
