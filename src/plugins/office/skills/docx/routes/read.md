# Route: Read / Analyze / Extract

## Method 1: Structured Text & Table Extraction via python-docx (Fastest, Offline)

Run with `cogent-python`:

```python
from docx import Document

doc = Document("input.docx")
for i, para in enumerate(doc.paragraphs, 1):
    if para.text.strip():
        print(f"[P{i} | {para.style.name}] {para.text}")

for ti, table in enumerate(doc.tables, 1):
    print(f"\n--- Table {ti} ({len(table.rows)}x{len(table.columns)}) ---")
    for row in table.rows:
        print(" | ".join(cell.text.strip().replace("\n", " ") for cell in row.cells))
```

**Best for**: Quick content reading, outline extraction, table data, word/character count, searching.

## Method 2: Raw XML Access via Python zipfile (Cross-Platform, Detailed)

```python
import zipfile
import defusedxml.ElementTree as ET

with zipfile.ZipFile("input.docx") as zf:
    print("Parts:", zf.namelist())
    doc_xml = zf.read("word/document.xml")
    styles_xml = zf.read("word/styles.xml") if "word/styles.xml" in zf.namelist() else b""

root = ET.fromstring(doc_xml)
ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}

# Extract all text (including tracked changes / textboxes)
full_text = "".join(t.text for t in root.iter(f"{{{ns['w']}}}t") if t.text)
paras = root.findall(".//w:p", ns)
print(f"Paragraphs: {len(paras)}, Characters: {len(full_text)}")

# Find headings
for para in paras:
    pPr = para.find("w:pPr", ns)
    if pPr is not None:
        pStyle = pPr.find("w:pStyle", ns)
        if pStyle is not None and "Heading" in pStyle.get(f"{{{ns['w']}}}val", ""):
            text = "".join(t.text for t in para.iter(f"{{{ns['w']}}}t") if t.text)
            print(f"  {pStyle.get(f'{{{ns[\"w\"]}}}val')}: {text}")
```

**Best for**: Analyzing formatting, extracting styles, comments/revisions, inspecting document structure, debugging layout issues.

## Method 3: Render to Images (Visual Analysis)

- **Preferred (model tool)**: call **`office_render`** directly on `input.docx` to inspect rendered page PNGs in one call without creating temporary files.
- **Convert to PDF**: call **`office_convert`** (or in a script: `cogent-office convert input.docx --to pdf --output preview.pdf`).

**Best for**: Visual layout analysis, comparing formatting, generating previews, when user asks "what does it look like".

## Choosing the Right Method

| Need | Method |
|------|--------|
| Quick text content & tables | `python-docx` via `cogent-python` |
| Document structure / outline / word count | `python-docx` or Raw XML |
| Formatting details / comments / tracked changes | Raw XML (`zipfile` + `defusedxml`) |
| Style analysis | Raw XML (`word/styles.xml`) |
| Visual appearance | Built-in `office_render` tool |
| Legacy `.doc` input | Convert first via `office_convert` (`.doc` → `.docx`) |
