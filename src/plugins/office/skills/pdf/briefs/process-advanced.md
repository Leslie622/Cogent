# Process Brief: Advanced Reference (Cogent Offline Stack)

Edge-case tools and techniques using Cogent's bundled Python libraries (`pypdfium2`, `pdfplumber`, `pikepdf`, `pypdf`, `Pillow`) and built-in `office_render`. **Load only when `briefs/process.md` doesn't cover the task.**

```text
Edge case
  ├─ No text extracted (scanned PDF) → §Scanned PDFs (Visual / Multimodal)
  ├─ PDF is encrypted/locked         → §Encrypted PDFs (pypdf / pikepdf)
  ├─ PDF is damaged                  → §Damaged PDFs (pikepdf)
  ├─ Need precise text coordinates   → §pdfplumber Advanced
  ├─ Need fast rendering / text      → §pypdfium2
  ├─ Complex page ranges / optimize  → §pikepdf Page Manipulation & Optimization
  ├─ Batch process many PDFs         → §Batch Processing
  └─ Memory issues with large PDF    → §Performance Optimization
```

For basic operations (extract, merge, split, fill forms, convert), go back to `briefs/process.md`.

---

## §pypdfium2 (Apache/BSD License — Bundled)

Python bindings for PDFium (Chromium's PDF engine). Fast offline page rendering and text extraction (replaces PyMuPDF and Poppler/`pdf2image`).

#### Render PDF to Images
```python
import pypdfium2 as pdfium

pdf = pdfium.PdfDocument("document.pdf")

# Render single page at ~144 DPI (scale=2.0)
page = pdf[0]
bitmap = page.render(scale=2.0, rotation=0)
img = bitmap.to_pil()
img.save("page_1.png", "PNG")

# Batch render all pages
for i, page in enumerate(pdf):
    bitmap = page.render(scale=1.5)
    img = bitmap.to_pil()
    img.save(f"page_{i+1}.jpg", "JPEG", quality=90)
pdf.close()
```

#### Extract Text with pypdfium2
```python
import pypdfium2 as pdfium

pdf = pdfium.PdfDocument("document.pdf")
for i, page in enumerate(pdf):
    textpage = page.get_textpage()
    text = textpage.get_text_range()
    print(f"Page {i+1}: {len(text)} chars")
pdf.close()
```

---

## §pdfplumber Advanced Features (MIT — Bundled)

#### Extract Text with Precise Coordinates
```python
import pdfplumber

with pdfplumber.open("document.pdf") as pdf:
    page = pdf.pages[0]

    for char in page.chars[:10]:
        print(f"'{char['text']}' at x:{char['x0']:.1f} y:{char['y0']:.1f}")

    # Extract text within a specific bounding box (left, top, right, bottom)
    bbox_text = page.within_bbox((100, 100, 400, 200)).extract_text()
```

#### Advanced Table Extraction with Custom Settings
```python
import pdfplumber

with pdfplumber.open("complex_table.pdf") as pdf:
    page = pdf.pages[0]

    table_settings = {
        "vertical_strategy": "lines",
        "horizontal_strategy": "lines",
        "snap_tolerance": 3,
        "intersection_tolerance": 15,
    }
    tables = page.extract_tables(table_settings)
```

---

## §pikepdf Page Manipulation, Optimization & Encryption (MPL-2.0 — Bundled)

`pikepdf` (libqpdf C++ binding) provides qpdf-level manipulation directly in Python with zero external CLI binaries.

### Complex Page Ranges & Multi-Source Assembly
```python
import pikepdf

out = pikepdf.new()
with pikepdf.open("doc1.pdf") as d1, pikepdf.open("doc2.pdf") as d2:
    # 0-based slices: pages 1-3 of doc1 + pages 5-7 of doc2
    out.pages.extend(d1.pages[0:3])
    out.pages.extend(d2.pages[4:7])
    out.save("combined.pdf", linearize=True, compress_streams=True)
```

### Linearize & Compress Size
```python
import pikepdf

with pikepdf.open("input.pdf") as pdf:
    pdf.remove_unreferenced_resources()
    pdf.save("optimized.pdf", linearize=True, compress_streams=True, object_stream_mode=pikepdf.ObjectStreamMode.generate)
```

### §Encrypted PDFs
```python
import pikepdf

# Decrypt with known password into a new file
with pikepdf.open("encrypted.pdf", password="secret123") as pdf:
    pdf.save("decrypted.pdf")

# Encrypt a new deliverable copy
with pikepdf.open("plain.pdf") as pdf:
    enc = pikepdf.Encryption(user="user_pass", owner="owner_pass", R=6)
    pdf.save("encrypted_copy.pdf", encryption=enc)
```

### §Damaged PDFs
```python
import pikepdf

# pikepdf/libqpdf automatically attempts xref recovery on open
with pikepdf.open("damaged.pdf") as pdf:
    pdf.save("repaired.pdf")
```

---

## §Scanned PDFs (No Text Layer)

When `pdfplumber` extracts 0 characters, the PDF is likely a scanned image. **Tesseract OCR is not bundled offline.**

Recommended offline workflow in Cogent:
1. Render pages with Host tool `office_render` (or `cogent-python "scripts/pdf.py" form.render input.pdf ./pages --max-dim 1600`).
2. Inspect the rendered PNGs directly using the `read` tool if the active model supports vision.
3. If the active model does not support vision or bulk OCR is required, clearly report that the PDF is image-only and has no extractable text layer.

---

## §Batch Processing with Error Handling

```python
import os, glob, logging
from pypdf import PdfReader, PdfWriter

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

def batch_process_pdfs(input_dir, operation="merge"):
    pdf_files = sorted(glob.glob(os.path.join(input_dir, "*.pdf")))

    if operation == "merge":
        writer = PdfWriter()
        for pdf_file in pdf_files:
            try:
                reader = PdfReader(pdf_file)
                for page in reader.pages:
                    writer.add_page(page)
                logger.info(f"Processed: {pdf_file}")
            except Exception as e:
                logger.error(f"Failed: {pdf_file}: {e}")
        with open("batch_merged.pdf", "wb") as output:
            writer.write(output)

    elif operation == "extract_text":
        for pdf_file in pdf_files:
            try:
                reader = PdfReader(pdf_file)
                text = "\n".join(page.extract_text() or "" for page in reader.pages)
                output_file = pdf_file.replace(".pdf", ".txt")
                with open(output_file, "w", encoding="utf-8") as f:
                    f.write(text)
                logger.info(f"Extracted: {pdf_file}")
            except Exception as e:
                logger.error(f"Failed: {pdf_file}: {e}")
```

---

## §Performance Optimization

- **Fast text extraction**: `pypdfium2` (`page.get_textpage().get_text_range()`) is fastest for bulk plain text.
- **Structured tables & coordinates**: use `pdfplumber`.
- **Image extraction**: `scripts/pdf.py extract.image` (via `pikepdf`) extracts raw embedded streams without rasterizing pages.
- **Memory management for large PDFs**: process in chunks of 10–20 pages and close `PdfDocument` / `pikepdf` handles promptly.

## Bundled Offline Tooling Inventory

| Library / Tool | Role | License |
|----------------|------|---------|
| `reportlab` | Vector PDF generation & covers | BSD |
| `pikepdf` | Low-level PDF manipulation, encryption, repair, optimization | MPL-2.0 |
| `pdfplumber` | Text, coordinates, tables, QA inspection | MIT |
| `pypdfium2` | Fast offline page rendering & text/glyph extraction | Apache-2.0 / BSD |
| `pypdf` | Merge, split, annotations, form filling, metadata | BSD |
| `Pillow` / `matplotlib` / `numpy` | Charts, image sizing, form bounding box overlays | MIT / PSF / BSD |
| `office_convert` / `cogent-office` | Office → PDF conversion (bundled headless engine) | MPL-2.0 |
| `office_render` | Built-in PDF/Office → PNG visual QA rendering | MIT |
