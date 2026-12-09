---
name: pdf
description: "创建、编辑、提取、合并拆分、填表、转换 PDF 并做视觉校验（ReportLab / pypdf / pdfplumber / pypdfium2，离线）：生成报告/方案/简历，读取 PDF 文字/表格/图片，Office 转 PDF，修复版式/目录/字体。聊天附件常规文本提取用 read_attachment；已在协同面板打开的选区用 pdf-viewer。"
license: Apache-2.0
---

# PDF - Document Production Workbench

## Cogent Offline Runtime & Production Routes

**Production routes:** read `production-kit.md` first. New professional PDFs can use bundled Typst (`cogent-office compile` / `lib/typst_kit.py`); static HTML uses restricted `office_print_html`; existing forms and PDF object operations retain ReportLab/pypdf/pikepdf. Follow `office-routing` and actually inspect final candidate pages after new or substantially changed layouts.

- **100% Offline Bundled Stack**: Run all skill scripts with `cogent-python` (pre-installed: `reportlab`, `pypdf`, `pypdfium2`, `pikepdf`, `pdfplumber`, `Pillow`, `matplotlib`, `numpy`). Convert Office → PDF via Host tool `office_convert` (or `scripts/pdf.py convert.office` / `cogent-office convert`). Render PDF pages to PNG for visual QA via Host tool `office_render` (or `scripts/pdf.py form.render` powered by `pypdfium2`).
- **Bundled TrueType Fonts (`COGENT_OFFICE_FONTS_DIR`)**: Always embed pre-bundled TrueType `.ttf` fonts (`Noto Sans SC`, `Noto Serif SC`, `Carlito`, `Caladea`, `LXGW WenKai`, `JetBrains Mono`, `STIX Two Math`, `Noto Sans Symbols 2`) — guaranteed cross-platform CJK/Latin rendering on Windows and Linux with zero network access.
- **Phase 1 Production Routes**:
  - **Report / Structured / Resume**: Pure ReportLab (`briefs/report.md`, `briefs/resume.md`, `scripts/cover_render.py`, `scripts/design_engine.py`, `typesetting/*`).
  - **PDF Processing / Conversion / Forms**: `briefs/process.md`, `briefs/process-advanced.md`, `scripts/pdf.py`, `scripts/toc_validate.py`, `scripts/pdf_qa.py`.
  - **Academic papers / Complex documents**: Prefer bundled Typst when PDF is final; retain ReportLab (`briefs/report.md`) and DOCX→PDF when editable Office source is needed. LaTeX/Tectonic and Playwright remain unbundled.
- **Source Safety**: Treat user input PDFs and Office files as read-only by default; always write modified/converted deliverables to a new file path (e.g. `<stem>_updated.pdf`) unless the user explicitly asks for in-place modification.
- **Path Resolution**: In `SKILL.md`, script paths use `${COGENT_SKILL_DIR}`. In auxiliary markdown briefs/typesetting docs loaded via `read`, resolve relative paths like `scripts/pdf.py` against the skill Base directory shown in this skill header.
- **Cross-platform commands**: The default execution tool is `bash` on Windows and Linux; Bash quoting, `&&`, variables, and heredocs are supported. Use `cogent-python` for this skill's bundled libraries, quote paths, and put complex logic in script files. **Never truncate diagnostics with unguarded `| head` / `| tail` without `set -o pipefail`.** Never name Python scripts `inspect.py`, `json.py`, `typing.py`, `pathlib.py`, or other standard-library module names: they shadow Python's own imports.
- **Form appearances**: `form.fill` embeds a bundled TrueType font in text/choice widget appearances and provides a complete Unicode default font for continued editing. Chinese values remain visible without reader-side font substitution. Unsupported glyphs, non-BMP values, or missing required fonts fail explicitly; inspect the output using `form.render` or `office_render`.
- **Visual QA Loop**: After generating or modifying a PDF, run `scripts/pdf_qa.py`, `scripts/pdf.py font.check`, `scripts/pdf.py toc.check` (if TOC present), and verify pages via **`office_prepare` → `office_render` → `office_review` → `report_outputs`** when the PDF is newly created or heavily re-laid-out (when vision is available; if vision is unavailable, state that visual inspection was not performed). Pure content reads and small text tweaks do not need a render loop. **One QA loop**: visual inspection, programmatic layout checks and rebuilds share the same defect priorities and stopping conditions. Gather independent blocking issues into one edit, then rebuild and check affected output once; do not restart a separate polishing loop after script or visual checks pass. Use an available image input or visual tool; if no visual channel succeeds, report visual inspection as unverified. **Converge on blocking layout defects only**: text overflow, truncation or overlap; missing glyphs (`□`); blank pages; tables or figures cut by the page boundary; TOC or page numbers that disagree with the rendered pages. Natural text wrapping, tables continuing with repeated headers, reasonable last-page whitespace, wording preferences and punctuation that do not affect readability do not trigger another rebuild. Finalize TOC/page references after layout stabilizes, then verify the final export; repeat only for a real mismatch or later layout change. **Stop when converged**: normally converge within 1–2 batched repair rounds; if only non-blocking details remain, or a residual deviation cannot be removed because of format or engine constraints, stop iterating and state the current state honestly in the final reply instead of looping. Do not mark an unresolved blocking defect as passed.


## Quick Environment Check

```bash
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" env.check -j  # Verify bundled offline libraries, fonts, and cogent-office
```

All core dependencies (`reportlab`, `pypdf`, `pypdfium2`, `pikepdf`, `pdfplumber`, `Pillow`, `matplotlib`, `numpy`, bundled TrueType fonts in `COGENT_OFFICE_FONTS_DIR`, and `cogent-office`) are pre-bundled offline. Do NOT attempt online installs (`pip install`, `npm install`, Playwright/Chromium, or Tectonic).

## Triage

Determine task weight to control how much context to load:

| Weight | Triggers | What to Load |
|--------|----------|--------------|
| **Light** | Format conversion, form fill, text/table/image extract, merge/split, rotate/crop, metadata, blank page cleanup | SKILL.md + `briefs/process.md` only |
| **Standard** | Multi-page report, proposal, white paper, academic report, resume, exam paper, template-guided reformat | SKILL.md + matched brief (`briefs/report.md` or `briefs/resume.md`) + `typesetting/*` on demand |

Light tasks skip typesetting files entirely. Standard tasks load them on demand per the brief's instructions.

### ⚠️ Pre-Routing Checks (run BEFORE matching brief)

1. **Emoji Check** - ReportLab renders color emoji (📊🎯🔥) as □ squares. Replace decorative emoji with clean typographic hierarchy, numbered badges, or vector shapes (or use `pptx`/`docx` if visual slides/editable docs are better suited).
2. **CJK Font Check** - Chinese/Japanese/Korean content MUST register bundled TrueType fonts from `COGENT_OFFICE_FONTS_DIR` (`NotoSansSC`, `NotoSerifSC`, `LiberationSerif`, `LiberationSans`, `LiberationMono`) and call `install_font_fallback()`. Never use unembedded built-in Helvetica/Courier for CJK text.
3. **Page Size Check** - Standard A4/Letter/A3 or custom ReportLab page sizes (`pagesize=(w, h)`) are supported natively; always set symmetric left/right margins (`leftMargin == rightMargin`).
4. **Character Safety Check** - Before writing any content string, scan for Japanese kana (の、が、は etc.), unusual Unicode symbols, or rare codepoints that may corrupt during encoding transit. Replace with plain Chinese equivalents where appropriate (`の`→`之/的/缔`), and run `scripts/pdf.py code.sanitize` before executing ReportLab scripts.

---

## Briefing

Match the user's intent to a Cogent Phase 1 offline production brief:

```text
User Request
│
├─ Work with existing PDF? ─────────────┬─ Extract / merge / split / rotate / crop / fill forms / convert → briefs/process.md
│                                       ├─ Edge cases (pypdfium2, pikepdf encrypt/repair, scanned PDFs, batch) → briefs/process-advanced.md
│                                       └─ Reformat / redesign / match style of existing PDF
│                                          → briefs/process.md (extract) → briefs/report.md (regenerate)
│
├─ Report / proposal / white paper / contract / analysis / invoice / exam paper?
│  └─ ────────────────────────────────── → briefs/report.md   (ReportLab + cover_render.py + design_engine.py)
│
├─ Academic paper / thesis / formal research report?
│  └─ ────────────────────────────────── → briefs/report.md   (ReportLab + cover templates 06–09)
│                                          or author in the `docx` skill → convert via `office_convert`
│
├─ Resume / CV?
│  └─ ────────────────────────────────── → briefs/resume.md   (ReportLab ATS-safe single-column or structured layout)
│
└─ Complex embedded diagrams (flowcharts, architecture)?
   └─ ────────────────────────────────── → ReportLab Drawing() (vector) or matplotlib 300 DPI PNG → embed_image()
```

### Detection Keywords

| Brief | Keywords |
|-------|----------|
| `briefs/report.md` | 报告, report, 分析, analysis, 白皮书, white paper, 提案, proposal, 合同, contract, 方案, 规划, 发票, invoice, 收据, receipt, 试卷, exam, quiz, test paper, 论文, paper, 学术, academic, 开题报告, 学位, dissertation, 证书, certificate, 信息图, infographic |
| `briefs/resume.md` | 简历, resume, CV, 求职, 个人简介 |
| `briefs/process.md` | 提取, extract, 合并, merge, 拆分, split, 填写, fill, 表单, form, 转换, convert, 重排, reformat, 模板, template, 压缩, compress, 水印, watermark, 加密, encrypt, 旋转, rotate, 裁剪, crop |

### Complete Scenario Routing Matrix

#### 📄 Creation (Generate PDF from scratch — 100% Offline)

| Scenario | Route | Notes |
|----------|-------|-------|
| Report / white paper / analysis / proposal | `briefs/report.md` | ReportLab structured document + `cover_render.py` (templates 01–05) |
| Academic paper / thesis / dissertation | `briefs/report.md` (or `docx` → `office_convert`) | ReportLab + academic/institutional cover templates 06–09 |
| Contract / legal document | `briefs/report.md` | Numbered clauses + signature placeholders |
| Invoice / receipt | `briefs/report.md` | Table-heavy, precision alignment |
| Exam / quiz / test paper / worksheet | `briefs/report.md` | Indented options, answer space reservation, structured numbering |
| Resume / CV (ATS or structured) | `briefs/resume.md` | Tight 1.5cm margins, no cover/TOC, ≥85% page fill |
| Book / long document (10+ pages) | `briefs/report.md` | `TocDocTemplate` + `multiBuild()`, validate with `toc_validate.py` |
| Certificate / award / batch mail merge | `briefs/report.md` | ReportLab `Canvas`/`SimpleDocTemplate` + bundled fonts |

#### 🔧 Processing (Manipulate existing PDF — 100% Offline)

| Scenario | Route | Command / Method |
|----------|-------|------------------|
| Merge multiple PDFs | `briefs/process.md` | `scripts/pdf.py pages.merge a.pdf b.pdf -o out.pdf` |
| Split PDF | `briefs/process.md` | `scripts/pdf.py pages.split input.pdf -o ./output/` |
| Extract text | `briefs/process.md` | `scripts/pdf.py extract.text input.pdf` |
| Extract tables | `briefs/process.md` | `scripts/pdf.py extract.table input.pdf` |
| Extract images | `briefs/process.md` | `scripts/pdf.py extract.image input.pdf -o ./images/` |
| Fill forms (AcroForm or annotation) | `briefs/process.md` | `scripts/pdf.py form.info` / `form.fill` / `form.render` / `form.annotate` |
| Office → PDF | `briefs/process.md` | Host tool `office_convert` or `scripts/pdf.py convert.office input.docx -o out.pdf` |
| PDF → PNG pages | `briefs/process.md` | Host tool `office_render` or `scripts/pdf.py form.render input.pdf ./pages/` (`pypdfium2`) |
| Image → PDF / watermark / encrypt / repair / optimize | `briefs/process-advanced.md` | Bundled `pikepdf` / `pypdf` |
| Scanned PDF (no text layer) | `briefs/process-advanced.md` | `office_render` → multimodal `read` (no local Tesseract OCR) |
| Rotate / crop / clean blank pages | `briefs/process.md` | `pages.rotate` / `pages.crop` / `pages.clean` |
| Reformat by template | `briefs/process.md` → `briefs/report.md` | Extract content → regenerate via ReportLab |
| Edit metadata | `briefs/process.md` | `scripts/pdf.py meta.set input.pdf -o out.pdf -d '{...}'` |

---

## Shared Assets

These are referenced by multiple briefs. **Do not load upfront** — each brief tells you when and what to load.

| Asset | Path | Purpose |
|-------|------|---------|
| Palette & Typography | `typesetting/palette.md` | Color system (`palette.cascade`), font rules, anti-patterns, spacing |
| Cover Engine V4.0 | `typesetting/cover.md` | 9 pure ReportLab templates (01–05 report/light, 06–08 academic/dark, 09 institutional) via `scripts/cover_render.py` |
| Chart Styling & Anti-Stacking | `typesetting/charts.md` | Chart defaults, pure matplotlib+numpy collision prevention, axis/grid/legend rules |
| Overflow Prevention | `typesetting/overflow.md` | Bounding box system, text/image/table overflow prevention, fallback strategies |
| Fill Engine (Anti-Void) | `typesetting/fill-engine.md` | Anti-Void Engine V2.0: font floor enforcement, fill ratio calculation, spacing calibration |
| Pagination & Flow Control | `typesetting/pagination.md` | Cross-page integrity, orphan/widow control, CJK punctuation rules |
| Typography System | `typesetting/typography.md` | Font size scale, line-height, spacing hierarchy |
| Geometric Anchors | `typesetting/geometry.md` | Decorative geometric elements, anchor placement rules |
| Cover Backgrounds | `typesetting/cover-backgrounds.md` | Cover background rendering, transparency constraints |
| Visual Framework | `configs/visual_framework.md` | Palette mode, color harmony, SVG background params |
| Components Library | `configs/components.md` | Composition components and card proportions |
| Font Stacks | `configs/fonts.md` | Bundled TrueType font registration (`COGENT_OFFICE_FONTS_DIR`) |

---

## Content Rules

- **Language**: Match user's query language. Chinese query → Chinese PDF.
- **Page/word count**: Respect explicit constraints (±20%). Unspecified → completeness over brevity.
- **Outline**: User-provided outlines are sacred. No reordering without asking.
- **Citations**: No fabrication. Chinese → GB/T 7714, English → APA. Search to verify.
- **Multi-part requests**: Generate ALL parts — never silently drop a component.
- **Original file preserved**: User-provided input files are read-only by default. Deliverables go to new files (`<stem>_updated.pdf` next to the input); edit an original in place only when the user explicitly asks — and copy it to `<stem>_backup.pdf` next to it first. Every `-o` target must be a new path; never pass the input path to `-o`. See `briefs/process.md`.

---

## Figure & Diagram Embedding

### Iron Rule: Figures Are Block-Level

Figures, diagrams, and charts MUST be independent block elements occupying full width (`story.append(embed_image(...))` or `KeepTogether([image, caption])`). **Never** float/wrap figures alongside body text — this causes text-diagram overlap.

### Complex Diagram Strategy

When a diagram has **>12 nodes, >3 subgroups, or intricate connections**, do NOT try to render it as one giant figure. Instead:

1. **Table for details** - structured data (phases, components, specs) goes into a proper table
2. **Simplified overview diagram** - a stripped-down flowchart/Mermaid showing only the top-level flow (≤8 nodes)
3. **Cross-reference** - table caption + diagram caption reference each other

This "table + simple diagram" pattern prevents:
- Diagrams overflowing page boundaries
- Text becoming unreadably small to fit everything
- Layout engines mishandling oversized graphics

### Diagram Content Quality Rules (Cross-reference: charts)

The rules above handle **how** to embed diagrams in PDF. For **what the diagram itself looks like** (node layout, connector routing, color, readability), follow the `charts` skill rules:

**Before generating ANY flowchart/diagram for PDF embedding, check these:**

1. **Connectors must not pass through nodes** - If 3+ layers exist, connect adjacent layers only (top→mid, mid→bottom). Never draw top→bottom lines through middle nodes. Use detour paths if cross-layer links are needed.
2. **Multiple arrows into one node must not pile up** - Distribute entry points evenly along target edge, or use merge-then-enter pattern (sources converge to a vertical merge line, then single arrow to target).
3. **Low-saturation fills only** - Node backgrounds must be pale (`#EFF6FF`, `#F0FDF4`). High-saturation colors (`#3B82F6`, `#10B981`) only for borders or small accents. No children's-art color schemes.
4. **Phase titles vs sub-steps must be visually distinct** - Different background color, font size, and font weight. Never same-style boxes for both.
5. **Font sizes must be readable at final output size** - Sizes depend on the embedding context:
   | Output context | Node title min | Description min | Label min |
   |---------------|----------------|-----------------|-----------|
   | Standalone PNG (web/presentation, ≥1200px wide) | 14px | 12px | 11px |
   | Embedded in A4 PDF (ReportLab/LaTeX, ~450pt content width) | 10pt | 8pt | 7pt |
   | Embedded in slide deck (landscape, ~720pt wide) | 12pt | 10pt | 9pt |

   **Principle**: After embedding, the smallest text in the diagram must still be legible when the document is viewed at 100% zoom. If the diagram is scaled down to fit page width, recalculate: `effective_size = original_size × (display_width / canvas_width)`. If effective size drops below the minimum, either increase original font size or reduce diagram complexity.
6. **Legend/annotations must not overlap content** - Separate container, ≥ 40px gap from last node, fully within canvas bounds.

**For Playwright-rendered diagrams**: Use low-saturation fills (`#EFF6FF`, `#F0FDF4`), CSS flexbox/grid for node layout, SVG `<line>`/`<path>` for connectors, and verify no overlap at final render size.
**For ReportLab-drawn diagrams**: Same principles apply - use `Drawing()` with explicit coordinates, check node bounding boxes for overlap before finalizing.

### Diagram Generation Strategy (Per-Brief)

Diagram rendering depends on the target brief - **NOT** a one-size-fits-all TikZ pipeline.

| Target Brief | Diagram Method | Rationale |
|---|---|---|
| **Report** (ReportLab) | ReportLab `Drawing()` or matplotlib 300dpi PNG → `embed_image()` | 100% offline, bundled NotoSansSC font |
| **Creative** (Playwright) | Directly in HTML (CSS flexbox/grid + JS connectors) | Already in browser context |
| **Academic** (Tectonic) - simple (≤6 nodes) | TikZ native `tikzpicture` | Vector output, font consistency, LaTeX-native |
| **Academic** (Tectonic) - complex (>6 nodes) | Playwright+CSS → PNG @2× → `\includegraphics` | TikZ branch logic is error-prone for models; 300dpi PNG is publication-ready |

**Offline diagram pipeline (Report brief):**
Generate flowcharts/architecture diagrams via ReportLab `Drawing()` or `matplotlib` (`FancyBboxPatch` + `FancyArrowPatch`, 300 DPI PNG using bundled `NotoSansSC-Regular.ttf`) and embed via `embed_image()` as a block-level `Image()` flowable.

---

## Vector Rendering Iron Rule

**The final PDF uses native Typst/ReportLab vectors, `office_convert` from Office, or restricted `office_print_html` from static HTML. Never wrap whole-page screenshots to impersonate searchable vector output.**

| Scenario | Correct Method | Forbidden |
|----------|---------------|-----------|
| Creative pipeline (single/multi-page) | `page.pdf()` via `convert.blueprint` or `html2pdf-next.js` | `page.screenshot()` → image → wrap as PDF |
| Report cover (ReportLab) | `cover_render.py` → merge via pypdf | Screenshot cover → embed as image |
| Academic cover (ReportLab) | `cover_render.py` → merge via pypdf | Screenshot → `\includegraphics` for cover |
| Full-page posters/infographics | `html2poster.js` (auto overflow:hidden + height measurement + `page.pdf()`) | Any raster pipeline for the final output |

**Why:** `page.pdf()` produces vector text + vector shapes. Text remains selectable, sharp at any zoom, and file size is smaller. Screenshot-based PDFs are raster images - blurry when zoomed, unsearchable, and 3-5× larger.

**The ONLY place screenshot/PNG embedding is acceptable:**
- **Diagrams** embedded as sub-elements inside a larger document (e.g., flowcharts in a Report). These use `page.screenshot()` at 2× device scale factor for 300dpi print quality, then embed via `Image()` (ReportLab) or `\includegraphics` (LaTeX).
- **Chart images** generated by matplotlib/plotly saved as PNG, then embedded.

These are sub-elements, not the document itself. The document-level PDF output must always be vector.

**Quick test:** Open the generated PDF, zoom to 400%. If text is blurry, you used a screenshot pipeline. Fix it.

## Preflight (Quality Assurance)

Every PDF must pass preflight checks before delivery. Each brief specifies the exact commands.

### Overflow Prevention System

**→ Full spec: `typesetting/overflow.md`** - read it for any document with tables, images, or multi-column layouts.

Core principles:
1. **Measure first, draw second** - never render content without pre-calculating its dimensions
2. **Bounding Box constraint** - every element's width ≤ its parent container's `Max_Width`
3. **Text: use font metrics**, not character count, for width calculation
4. **Images: proportional scaling** - never insert at original size
5. **Tables: weight-based column width** + `Paragraph()` wrapping (never plain strings)
6. **Fallback ladder**: wrap → shrink font (max -3pt) → reduce padding → split element → log warning
7. **Vertical: KeepTogether** for heading+body, chart+caption; `repeatRows=1` for long tables

### Table Overflow Prevention (ReportLab)
**Most common layout bug: table columns exceed page margins.**

Before building any ReportLab Table:
1. Calculate `available_width = page_width - left_margin - right_margin`
2. Use proportional colWidths (`[0.25, 0.40, 0.20, 0.15]` × available_width) or fixed+flex pattern
3. `sum(colWidths)` must be ≤ `available_width` - **verify this in code**
4. Long text columns must use `Paragraph()` wrapping, not plain strings (plain strings don't wrap)
5. CJK text is wider: budget ~12pt per character at 10pt font size

See `briefs/report.md` § "Table Width Management" for code patterns.

### PDF Metadata (all briefs)
ALL PDFs must have: Title, Author (default "Cogent" or document author), Creator, Subject.

### Delivery Summary (all briefs)
Report to user: file path, size, page count. Academic adds word/image count. Creative adds per-page verification.

**Delivery Report**: Report the output file path, file size, page count, automated QA results (`pdf_qa.py`, `font.check`, `toc.check`), and visual QA status (`office_render`).

---

## Tooling Reference

### CLI: `cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" <command>`

```bash
# Environment
env.check                    # Check deps

# Quality
code.sanitize <script>       # Sanitize forbidden Unicode
content.sanitize <file> [--apply]  # Fix content issues (CJK, encoding)
meta.brand <pdf>             # Add clean PDF metadata
font.check <pdf>             # Scan for missing glyphs
toc.check <pdf>              # Validate TOC

# Conversion
convert.office <file>         # Office → PDF (LibreOffice)

# Processing
extract.text <pdf>            # Extract text
extract.table <pdf>           # Extract tables
extract.image <pdf>           # Extract images
pages.merge a.pdf b.pdf -o out.pdf
pages.split <pdf>
pages.clean <pdf>             # Remove blank pages
form.info <pdf>               # Inspect form fields
form.fill <pdf>               # Fill form
form.annotate <pdf>           # Fill via annotations
meta.get <pdf>
meta.set <pdf> -o out.pdf -d '{"Title": "..."}'
```

### Design Engine: `cogent-python "${COGENT_SKILL_DIR}/scripts/design_engine.py"`
```bash
compile --blueprint <json_file> --output poster.html  # CRITICAL: Compile JSON blueprint to HTML
derive "document title or description"         # Auto-derive intent from content
palette --intent calm --mode dark               # Generate HSL-locked palette
palette-cascade --intent cold --mode minimal    # Generate role-based cascade palette (V2, preferred)
svg --intent flow --dimensions 720x960         # Generate SVG background
full --intent energy --mode dark --dimensions 720x960 --output-dir ./assets/
audit --palette-json palette.json              # Check palette constraints
```

### Palette Generator (for Report route): `cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" palette.generate`
```bash
palette.generate --title "document title" --mode minimal   # Output: ready-to-paste ReportLab Python code
palette.generate --title "..." --format json               # Output: raw JSON
palette.generate --title "..." --format css                # Output: CSS custom properties
palette.generate --title "..." --mode dark --harmony complementary --seed 42
```

### Cascade Palette (V2 - Preferred): `cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" palette.cascade`
```bash
palette.cascade --title "document title" --mode minimal    # Output: summary table with all 12 roles
palette.cascade --title "..." --format json                # Full structured JSON (roles + cover + body + charts + semantic)
palette.cascade --title "..." --format css                 # CSS custom properties by tier
palette.cascade --title "..." --format reportlab           # Ready-to-paste ReportLab Python code
```
**⚠️ Cascade palette is the preferred palette system.** It enforces area ∝ 1/saturation (larger areas = lower saturation) and outputs unified color subsets for cover, body, and charts from one base hue. Use `palette.cascade` instead of `palette.generate` for new documents.

**⚠️ Report route MUST call `palette.cascade` (or `palette.generate`) before writing any ReportLab code.** The output is copy-paste ready - no manual hex picking allowed.

> **Note**: `design_engine.py compile` produces **HTML** from a JSON blueprint. To get a **PDF**, use `pdf.py convert.blueprint` which internally calls `compile` → Playwright render → PDF output. In the Creative pipeline, always use `convert.blueprint` for the final PDF.

### Tech Stack per Brief

| Brief | Primary Tool | Secondary | Emoji Support | Custom Page Size |
|-------|-------------|-----------|---------------|-----------------|
| Report | ReportLab + pypdf | **ReportLab cover (`cover_render.py`)** | ❌ (tofu □) | Manual pagination |
| Creative | Playwright *(optional)* | html2pdf-next.js (pdf-lib for post-processing) | ✅ native | ✅ any size |
| Academic | Tectonic *(optional)* + pypdf | **ReportLab cover (`cover_render.py`)** | ❌ (dropped) | Template-dependent |
| Process | pikepdf, pdfplumber | LibreOffice (soffice) *(install on demand — not substitutable)* | N/A | N/A |

> **Cover System (V4.0)**: Report and Academic covers are rendered with **ReportLab** via
> `scripts/cover_render.py` (templates 01–05 report, 06–08 academic dark, 09 institutional) and
> merged as page 1 via pypdf — **no HTML/Playwright/Chromium**. Creative composes its cover inside
> its own HTML document. Fonts are auto-detected from the host and chosen by cover style (see
> `typesetting/cover.md` Part 3).
>
> **Optional engines**: Playwright/Chromium (Creative/poster/HTML→PDF) and Tectonic (Academic/LaTeX)
> are optional — probe first and ask the user before installing (large downloads / long waits).
>
> **Office Conversion**: Use Host tool `office_convert` or `scripts/pdf.py convert.office` (runs on bundled `cogent-office` with `COGENT_OFFICE_FONTS_DIR`).
>
> **Emoji note**: ReportLab cannot render color emoji (renders □); replace decorative emoji with clean typographic/vector markers.

---

## File Map

```
SKILL.md                            ← You are here
briefs/
  report.md                         ← Report production: ReportLab workflow + API + resume(ATS)
  process.md                        ← PDF processing: extract/merge/split/form/convert/reformat
  process-advanced.md               ← Advanced reference (encrypted/corrupted/OCR/batch/perf) - load on demand
configs/
  visual_framework.md               ← Palette mode, color harmony, SVG background params
  components.md                     ← Non-grid composition components (floating cards, etc.)
  fonts.md                          ← Font stacks per pipeline (Creative/Report/Academic)
typesetting/
  palette.md                        ← Color system + typography + anti-patterns + spacing
  cover.md                          ← ReportLab cover engine V4.0 (templates 01–09) + selection matrix + font strategy + color rules
  cover-backgrounds.md              ← Cover background rendering rules + transparency constraints
  charts.md                         ← Chart styling + anti-stacking rules + axis/grid/legend treatment
  overflow.md                       ← Bounding box system, text/image/table overflow prevention
  pagination.md                     ← Cross-page integrity, orphan/widow control, CJK punctuation
  typography.md                     ← Font size scale, line-height, spacing system
  geometry.md                       ← Geometric anchor system (decorative elements, lines, shapes)
  fill-engine.md                    ← Adaptive anti-void layout engine V2.0
scripts/
  pdf.py                            ← CLI tool (30 subcommands)
  cover_render.py                   ← ReportLab cover engine (templates 01–09, host font detection). Report/Academic covers.
  pdf_qa.py                         ← PDF quality checker (metadata, fonts, overflow, margins, tables, formulas)
  design_engine.py                  ← Generative SVG + palette engine (palette/svg/compile/derive/audit)
  toc_validate.py                   ← TOC validator
```

### Loading Protocol

1. **Always read**: This file (SKILL.md)
2. **Read ONE brief**: The matched brief file - it contains the complete workflow
3. **Read typesetting on demand**: Only when the brief says to (standard tasks)
4. **Never load all files upfront** - briefs reference what they need

### Script Path Setup (MANDATORY before any script call)

All paths are relative to `${COGENT_SKILL_DIR}` — the single root variable for this skill. Resolve it once before calling any script:

```bash
PDF_SKILL_DIR="<skill_directory>"   # ← parent directory of this SKILL.md

# Then all commands use ${COGENT_SKILL_DIR}:
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" code.sanitize generate_pdf.py
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" meta.brand output.pdf
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" font.check output.pdf
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" toc.check output.pdf
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf.py" pages.clean output.pdf -o output_clean.pdf
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf_qa.py" output.pdf
```

**For Python imports** (when generation code needs to import skill modules):

```python
import sys, os
PDF_SKILL_DIR = "<skill_directory>"
_scripts = os.path.join(PDF_SKILL_DIR, "scripts")
if _scripts not in sys.path:
    sys.path.insert(0, _scripts)
```

**⚠️ NEVER use bare `cogent-python scripts/pdf.py ...`** - it only works if cwd happens to be the skill directory. Always use `${COGENT_SKILL_DIR}/scripts/` as the absolute prefix.

---

## 8. Quality Checklist (Mandatory after every PDF generation)

> The following checks come from the `typesetting/` spec files and are **mandatory** quality gates.

### Automated Detection (Must Run)

```bash
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf_qa.py" <output.pdf>
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf_qa.py" --poster <output.pdf>   # poster mode: skip content fill ratio, check all pages for full-bleed
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf_qa.py" --skip-cover --formulas <output.pdf>   # academic mode: skip cover for margin check, enable formula overflow
cogent-python "${COGENT_SKILL_DIR}/scripts/pdf_qa.py" --no-tables <output.pdf>   # creative mode: skip table centering check
```

> **Offline Engine**: `scripts/pdf_qa.py` runs natively on bundled `pdfplumber` + `pypdf` (zero PyMuPDF dependency).

Run `pdf_qa.py` after generating a PDF. It auto-detects: metadata completeness, page size consistency, blank pages, CJK punctuation placement, color count, font embedding status, content overflow, content fill ratio, cover full-bleed, margin symmetry, table centering, formula overflow.
- **`--poster` mode**: skips content fill ratio check (poster last page naturally has less content), checks ALL pages for full-bleed (not just cover)
- **`--skip-cover`**: skips page 1 when checking margin symmetry (for documents with separately-generated covers)
- **`--no-tables`**: disables table centering check (for creative/poster documents that rarely have traditional tables)
- **`--formulas`**: enables formula overflow detection (checks if formula-like content extends past right content margin)
- Result PASS → deliver directly
- Result WARN → evaluate whether fix is needed, non-blocking
- Result FAIL → **must fix and regenerate**

### Pagination & Layout (pagination.md)

- [ ] **Last page fill ratio ≥ 40%**: No large blank areas on the final page. If insufficient, backtrack to compress spacing/line-height/font-size
- [ ] **Major section 3/4 threshold**: H1-level headings must NOT start in the bottom 25% of a page. If remaining space < 25%, force page break and start on fresh page. Use `CondPageBreak(available_height * 0.25)` in ReportLab, `\needspace{0.25\textheight}` in LaTeX
- [ ] **Tables don’t split across pages**: Table header and data rows must stay together. Small tables: `break-inside: avoid`. Large tables: `thead { display: table-header-group }`
- [ ] **Punctuation placement rules**: Commas, periods, etc. must not appear at line start. Set `line-break: strict` in CSS
- [ ] **No orphan headings**: Headings must not appear alone at page bottom. Use `break-after: avoid`
- [ ] **Cards/images not cut**: `break-inside: avoid`

### Overflow Prevention (overflow.md)

- [ ] **All table cells use Paragraph() wrapping** (ReportLab): Never plain strings - they don't wrap and overflow
- [ ] **sum(colWidths) ≤ available_width**: Verified in code, not assumed
- [ ] **Images/charts proportionally scaled**: Never inserted at original dimensions; always `fit_image()` or `max-width: 100%`
- [ ] **Long tables have repeatRows=1**: Table header repeats on every page when table breaks across pages
- [ ] **Heading + first paragraph in KeepTogether**: Prevents orphan headings at page bottom
- [ ] **Chart + caption in KeepTogether**: Prevents chart on one page, caption on next
- [ ] **CJK text uses wordWrap='CJK'**: Required for proper line-breaking of Chinese/Japanese/Korean
- [ ] **URLs/long strings have word-break**: `overflow-wrap: break-word` (HTML) or manual splitting (ReportLab)
- [ ] **Font degradation fallback**: Tight columns can shrink font by up to 3pt before clipping

### Color (palette.md) - Report & Creative only

> **Academic (LaTeX) documents are exempt** from this color system. LaTeX uses template-defined styling.
- [ ] **Entire document ≤ 5 colors**: Primary + secondary + accent + neutral + background
- [ ] **All colors traceable to primary**: Secondary and accent derived via lightness/saturation/micro-hue shift
- [ ] **Sibling elements not differentiated by different hues**: Use opacity/lightness/borders instead
- [ ] **Gradient endpoints hue difference < 20°**: No warm-to-cool gradients
- [ ] **No high-saturation color blocks**: Avoid eye strain

### Cover V2 (cover.md)

- [ ] **Evaluate whether a cover is needed**: Reports, proposals, analysis, white papers, manuals ≥ 3 pages → **always add cover (default ON)**. Skip cover ONLY for: resumes, CVs, letters, memos, forms, checklists, invoices, internal notes, or documents ≤ 2 pages
- [ ] **Single PDF output**: Cover is merged into the final PDF as page 1. **Report/Academic**: cover rendered by `cover_render.py` (ReportLab) → merged as page 1 via pypdf. **Creative**: cover is part of the same HTML document. NEVER deliver a separate cover file
- [ ] **Page isolation**: Cover NEVER shares a page with TOC or body content. **Report/Academic**: inherent via pypdf merge (separate PDFs). **Creative**: CSS page-break ensures isolation
- [ ] **Absolute Anchor Grid**: All elements use percentage Y-anchors (Part 0, A0.1). NO flow-based layout
- [ ] **Z-Index Layers**: Render in strict order: Layer 0 (bg fill) → Layer 1 (decorative, CLIPPED) → Layer 2 (structure lines) → Layer 3 (text)
- [ ] **Typography Weight System**: Use weight/spacing/opacity hierarchy per A0.2 (Kicker: 16pt+3pt spacing+60% opacity; Hero: 45-65pt Heavy; Meta: 20-22pt; Summary: 16-18pt Regular line-height 1.6)
- [ ] **Mandatory Summary Block** 🆕: Every cover MUST include a Summary/Description drawer (2-4 lines). If user provides none, auto-generate placeholder text (S3.5)
- [ ] **Safety checks**: Hero title overflow (max 3 lines, auto-reduce font S3.1); Zone collision detection (S3.2); Uppercase lock for Latin kickers/footers/watermarks (S3.3); Hard width boundary enforcement (S3.4); Summary auto-generation (S3.5); **Background watermark full-display enforcement (S3.6)**
- [ ] **Background watermark complete** 🆕: All background layer watermark text (year, document type, sidebar text) must be 100% visible within page bounds - auto-shrink font if needed, NEVER clip/truncate
- [ ] **Data binding correct** 🆕: Hero Title = company/entity name (biggest, heaviest text); Kicker = report type/subtitle (small decorative text). NEVER reverse this mapping
- [ ] **Fill Engine applied** 🆕: Font floor enforced (body ≥ 14pt single-col / 12pt dual-col, H1 ≥ 32pt, H2 ≥ 24pt, H3 ≥ 18pt); Fill Ratio calculated; inflation triggered when < 65%; Y-axis golden-ratio anchor when < 40%
- [ ] **Selected one of templates 01–09**: Report templates 01–05 (light) + Academic 06–08 (dark) + Institutional 09. Autonomously select the best-fit template by analyzing document intent (Calm/Tension/Energy/Authority/Warmth) and document type per Part 2 Intent × Type matrix. Thesis proposals/dissertations/institutional submissions → **default Template 09**. No global default - every selection must be a deliberate design decision
- [ ] **Typography weight hierarchy**: Hero 45-65pt Heavy, Meta 20-22pt Regular, Kicker/Footer 16pt with 3pt letter-spacing + 60% opacity, Summary 16-18pt Regular
- [ ] **Base spacing unit**: `U = W * 0.05` - all spacing should be multiples of U
- [ ] **Bounding box via absolute anchors**: Each block anchored to fixed Y%, grows only within its own zone, never pushes adjacent blocks
- [ ] **Safe zone margin**: 8-12% on all sides per template spec (corner marks for Template 04 at 8%)
- [ ] **Cover whitespace ≥ 60%**: Restraint > clutter (but Summary block fills mid-page void intentionally)
- [ ] **Cover colors consistent with body**: No independent color scheme; white/light backgrounds only
- [ ] **Clip-path on Layer 1**: All background decorative elements must be clipped to page bounds
- [ ] **Clip scope = Layer 1 ONLY** �F: `saveState()`/`clipPath()` must `restoreState()` BEFORE rendering Layer 2 lines and Layer 3 text. Text rendered inside clip scope = text gets cut off
- [ ] **No page border/frame** �F: Cover page must have `showBoundary=0`, no `canvas.rect(0,0,W,H)`, no CSS border/outline on cover container
- [ ] **Line-to-text minimum gap** �F: Decorative lines (Layer 2) must be at least `U` (= `W * 0.05`) away from any text content
- [ ] **No dark/gradient backgrounds**: No dark fills, no gradients, no high-saturation schemes
- [ ] **Hard width enforcement**: Text wraps vertically at zone boundary, NEVER bleeds horizontally past assigned width
- [ ] **✅ Report/Academic covers use ReportLab** — render via `scripts/cover_render.py` (templates 01–09) and merge as page 1 via pypdf. Do NOT build Report/Academic covers with HTML/Playwright. (Creative composes its cover inside its own HTML document.) Pick a template per `typesetting/cover.md` Part 2; pass a palette from `palette.cascade`.
- [ ] **Line-length alignment (S3.7)**: Vertical lines match text block height (± 1U); horizontal lines ≥ widest text element width (never shorter than text)
- [ ] **Vertical balance (S3.8)**: No >40% dead whitespace at bottom; sparse content uses centered distribution; CJK titles 15-20% larger than Latin equivalent
- [ ] **Percentage positioning safety (S3.9)**: Every element with `top: XX%` must have a containing block with deterministic height (`height: 100%`, `inset: 0`, or `top+bottom` pair). Wrappers without explicit height + percentage-positioned children = overlap bug. Prefer px values over percentages
- [ ] **Cover colors from palette system**: All `:root` CSS variables populated by `palette.cascade` output. Template HTML uses `--c-bg`, `--c-accent`, `--c-text`, `--c-muted` — no hardcoded hex values in generated HTML

### Geometric Anchors (geometry.md)

- [ ] **Anchors use only the primary color**: Layer via opacity, don't mix colors
- [ ] **Strokes over fills**: Solid elements ≤ 30%
- [ ] **Ultra-thin lines**: stroke-width 0.3-0.8px
- [ ] **Asymmetric placement**: Offset creates tension
- [ ] **Elements ≤ 8**: Restraint, don't clutter

### Charts (charts.md)

- [ ] **No text stacking/overlap**: All chart labels, values, and legends must be collision-free
- [ ] **Chart-to-text separation**: Minimum 24pt gap above and below charts; 8pt between chart and caption; 30pt between consecutive charts
- [ ] **Legend-to-chart non-overlap**: Legend MUST NOT overlap chart data area. Use `bbox_to_anchor` or external placement
- [ ] **Value label anti-collision**: Adjacent value labels that overlap must be staggered, rotated, or selectively hidden
- [ ] **Pie charts → Donut by default**: hole_ratio 60-70%, center shows total/core metric
- [ ] **Small pie slices handled**: Slices < 5% use leader lines, < 3% merge to "Others", or strip labels to rich legend
- [ ] **Bar chart auto-rotation**: If X-axis labels avg > 5 CJK chars (or 10 Latin), auto-convert to horizontal bars
- [ ] **Line chart labeling**: Only label start, end, max, min points - NOT every data point
- [ ] **Axis cleanup**: Top/right spines deleted, grid lines dashed at 0.5pt/20% opacity (or hidden if values labeled)
- [ ] **Bar micro-rounding**: Top border-radius 2-4px, bar-to-gap ratio 1.5:1 or 2:1
- [ ] **Legend de-boxed**: No border on legend, horizontal layout, small circle markers
- [ ] **Chart title hierarchy**: Bold main title left-aligned above chart, lighter subtitle below it

### Global Layout

- [ ] **Margin symmetry**: `left_margin == right_margin` - asymmetric margins cause off-center content (ReportLab, LaTeX, HTML all checked)
- [ ] **Full-bleed enforcement (Playwright)**: HTML includes `@page { size: <w> <h>; margin: 0; }` and `html,body { margin:0; padding:0; }`. No white side margins in the output PDF
- [ ] **Background color consistency (Playwright)**: `html, body { background }` set explicitly. Single-color docs: match content canvas. Multi-page mixed docs: use the darkest page's background color. Mismatch or missing = sub-pixel white edges on dark pages
- [ ] **Content centering (Playwright)**: Content is centered in PDF, not drifting left or right. Check: symmetric inset/padding, full-width grid columns, no unbalanced max-width
- [ ] **Anti-void edges**: No large meaningless blank areas at top, bottom, or sides. Content fills ≥ 60% of page (multi-page) or ≥ 70% (single-page poster/infographic)
- [ ] **Fill Engine applied**: Pages with < 80% fill ratio trigger the fill engine (see `fill-engine.md`)
- [ ] **Table centering**: ALL tables must be horizontally centered on the page. ReportLab: use `hAlign='CENTER'` on Table flowable. LaTeX: use `\centering` inside table environment. HTML: use `margin: 0 auto` on table element. NEVER let tables float left with right-side whitespace
- [ ] **Table column width**: Table total width should be 85-100% of content area width. Avoid narrow tables (< 60% width) that look lost on the page. If table is narrow, expand column widths proportionally or use `colWidths` to fill available space

### Exam / Quiz / Test Paper Rules

- [ ] **Question numbering**: Use hierarchical numbering (一、二、三 for sections; 1. 2. 3. for questions; (1)(2)(3) or A B C D for sub-questions/options)
- [ ] **Option indentation**: Multiple-choice options MUST be indented relative to the question stem. Minimum `leftIndent = 24pt` (2em). Options must NEVER start at the same X position as the question number
- [ ] **Option layout**: ≤4 short options (≤4 chars each) → 2×2 grid or single row. >4 options or long text → vertical list, one per line. Each option on its own line gets consistent indentation
- [ ] **Answer space reservation**: MUST reserve blank space for handwritten answers. Calculation: short answer = 2-3 blank lines (40-60pt); paragraph/essay = 8-15 blank lines (160-300pt); math work = 6-10 blank lines (120-200pt); fill-in-the-blank = inline underline (min 80pt width). Use `Spacer(1, height)` in ReportLab
- [ ] **Answer line style**: Use light gray dashed or dotted horizontal lines for answer areas, NOT solid black lines. Line weight ≤ 0.5pt, color = #cccccc or lighter
- [ ] **Score marking area**: Each question should have a score indicator in the margin or after the question number, e.g., “(10分)” or “[10 pts]”
- [ ] **Page density**: Exam papers should NOT be cramped. Minimum `spaceBefore=12pt` between questions. Section headers get `spaceBefore=24pt`

### Design Restraint (Anti-Gaudy)

- [ ] **Decorative elements ≤ 3 per page**: Maximum 3 decorative/non-functional visual elements per page (lines, shapes, icons, patterns). Cover page exempt
- [ ] **No gratuitous icons/emoji in headers**: Section headers should use typography hierarchy (size, weight, color) for emphasis — NOT emoji, icons, or decorative bullets unless the user explicitly requested them
- [ ] **No rainbow/multi-color schemes**: Stick to the single-family palette system. If you find yourself using 4+ distinct hue families in one document, STOP and simplify
- [ ] **No decorative borders on body pages**: Body content pages must NOT have decorative borders, corner ornaments, or page frames. Clean margins only. (Cover template 09 border is the sole exception)
- [ ] **No texture/pattern backgrounds on body pages**: Body pages use solid white or ultra-light tinted backgrounds only. No dot grids, crosshatch, diagonal lines, or any pattern fills
- [ ] **Whitespace is design**: Empty space between elements is intentional and valuable. Do NOT fill every gap with decorative elements, horizontal rules, or filler content
- [ ] **Typography over decoration**: Create visual hierarchy through font size, weight, spacing, and color — not through adding more visual elements. If a design looks busy, REMOVE elements rather than rearranging them
- [ ] **2-typeface maximum**: Entire document uses at most 2 font families (one serif, one sans-serif). No mixing 3+ fonts for “variety”
- [ ] **🚫 NO stock images / clipart / AI-generated decorations**: NEVER embed watercolor flowers, floral borders, gold frames, stock photos, clipart illustrations, or AI-generated artwork for decoration. Use geometric shapes (CSS/SVG from geometry.md) + typography for all visual design. Only user-provided content images (photos, logos, diagrams) are allowed. See `visual_framework.md` Stock Image Ban

### Output Cleanliness (All Pipelines)

- [ ] **No process artifacts in output**: NEVER include version numbers ("V3"), iteration markers, draft labels ("DRAFT"), "CONFIDENTIAL"/"机密" stamps, "Generated by AI"/"本文档由AI生成", or internal comments in the final PDF unless the user explicitly requested them
- [ ] **No auto-generated boilerplate labels**: Do not add ANY watermarks, generation notices, version numbers, timestamps, or tool names that the user didn't ask for
- [ ] **No debug output in content**: Console logs, file paths, generation timestamps, tool names, or error messages must never appear in the PDF body
- [ ] **Clean metadata only**: PDF metadata (author, title, subject) should reflect the document content, not the generation process
- [ ] **Original input untouched**: the user's original input file is untouched at its original path (unless the user explicitly asked for in-place editing); any backup you created stays next to it — these are NOT temp/retry artifacts
- [ ] **Deliverable is a new file** (`<stem>_updated.pdf`), not the input path overwritten; intermediates from chained operations are cleaned up

## Final Delivery Checklist

- Report the final output PDF path, size, page count, and any accompanying editable source if produced.
- Confirm original user input files were left untouched.
- Summarize automated checks (`pdf_qa.py`, `font.check`, `toc.check`) and visual inspection status (`office_render` + `read`, or note clearly if vision is unavailable).
- Do not cite temporary intermediate files or scratch scripts unless the user asks.
