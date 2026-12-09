---
name: docx
description: "创建、编辑、排版、审阅 Word 文档（.docx / .doc）：从零生成报告/合同/简历/公文/论文，修订批注、格式重排、深度读取与表格提取、转 PDF 与逐页视觉检查。触发词：.docx、.doc、Word、文档、合同、报告、简历、公文、Word转PDF。聊天附件常规文本提取用 read_attachment；已在协同面板打开的选区用 docx-viewer。"
license: Apache-2.0
metadata:
  author: Z.AI (adapted for Cogent)
  version: "1.1-cogent"
---

# DOCX Creation, Editing, and Analysis

For reports based on source documents, keep extracted facts, calculations and recommendations distinct. Mark missing fields as not provided rather than filling them by inference. Organization names and policy requirements need source evidence; a calculated amount does not establish eligibility or approval. State calculation assumptions and check that summary labels, sorting claims and totals match the actual rows before final review.

## Cogent Bundled Runtime & Tools

**Production helpers:** for new documents and versioned narrow edits, read `references/production-kit.md` and actually import `lib/index.mjs` or call `lib/patch.py`; user placeholder templates use `lib/template.py`. The native API remains available. Helpers do not replace final rendering, TOC verification or original-document preservation checks.

Start office work with the bundled `office-routing` intent rules; keep ordinary document creation in the current session.

Cogent ships all Word authoring, OOXML editing, conversion, and rendering dependencies offline in the bundled toolchain — **do not run `npm install`, `bun add`, `pip install`, `brew`, `apt`, or download external binaries/fonts**:

- **Node scripts (`docx`)**: run with `cogent-node <script.mjs|script.cjs>` (`docx` is preinstalled in Cogent's bundled Node toolbox).
- **Python scripts (`python-docx`, `lxml`, `defusedxml`, `Pillow`, `matplotlib`, `numpy`)**: run with `cogent-python <script.py>`.
- **Convert / Render / Candidate Chain**: prepare deliverables with **`office_prepare`**, refresh TOC/cross-references via **`office_update_fields`** only when fields/TOC exist, render all pages visually via **`office_render`**, record final pass via **`office_review`**, then deliver via **`report_outputs`**. Use **`office_convert`** for direct format conversion (`.doc` → `.docx`, `.docx` → `.pdf`).
- **CLI conversion inside scripts**: if a script needs non-interactive conversion, call `cogent-office convert <input.docx> --to pdf --output <output.pdf>` (always writes a new file; refuses in-place overwrite).
- **Bundled fonts**: Cogent bundles TrueType fonts (`Noto Sans SC`, `Noto Serif SC`, `Carlito`, `Caladea`, `LXGW WenKai`, `JetBrains Mono`, `STIX Two Math`, `Noto Sans Symbols 2`) mapped to LibreOffice roles (`COGENT_OFFICE_FONTS_DIR`), so Chinese and Latin layouts render cleanly offline on Windows and Linux without relying on proprietary OS fonts.
- **Cross-platform commands**: The default execution tool is `bash` on Windows and Linux; Bash quoting, `&&`, variables, and heredocs are supported. Use `cogent-node` / `cogent-python` for this skill's bundled libraries, quote paths, and put complex logic in script files. **Never truncate script output with unguarded `| head` or `| tail` without `set -o pipefail`** (piped truncation hides real failures and wastes extra shell turns). Never name Python scripts `inspect.py`, `json.py`, `typing.py`, `pathlib.py`, or other standard-library module names: they shadow Python's own imports.
- **TOC page numbers**: `add_toc_placeholders.py --auto` creates real TOC/PAGEREF fields with pending page numbers. After `office_convert`, run `add_toc_placeholders.py output.docx --from-pdf exported.pdf` to resolve actual PDF navigation destinations and page labels, then re-export and run `--verify-pdf final.pdf` to detect pagination changes. Missing/ambiguous headings or section numbering absent from PDF labels fail explicitly. For restarted / roman section numbering (cover + roman TOC + body restarting at 1), read the printed footer numbers with `scripts/page_map.py exported.pdf --docx output.docx --entries` and pass the result to `--entries`; use `--entries` only for page numbers verified against the final layout; do not deliver a TOC showing `待更新`. Never hand-write pdfplumber snippets for this — `page_map.py` is the one observation step.

> Attribution: Adapted from ZCode `docx` skill (`a4b444514`, Apache-2.0, Copyright (c) 2026 Z.ai) for Cogent offline runtime and `office_*` tools.

## Overview

A .docx file is a ZIP archive containing XML files. This skill provides tools for creating, editing, reading, and reviewing Word documents.

### Original File Preserved

User-provided input files are read-only by default. Deliverables go to new files
(`<stem>_updated.docx` next to the input); edit an original in place only when the user explicitly
asks — and then copy it to `<stem>_backup.docx` next to it (never `/tmp`) first. See
`routes/edit.md` for the full workflow.

## Quick Route — Progressive Disclosure (Read Only What You Need)

- **Default New Document (fastest, cleanest path)**: read **only `references/production-kit.md`**, write ONE self-contained Node script importing `${COGENT_SKILL_DIR}/lib/index.mjs` (`DOCX_PRESETS`, `sectionGeometry`, `autoColumnWidths`, `nativeTable`, `callout`, `newDocument`, `saveDocument`), and run a single concise QA chain (`postcheck.py` → fix any errors → `office_prepare` → `office_render` → `office_review` → `report_outputs`).
- **Default Structure**: build a **clean single-section document** unless the user asks for a formal cover/TOC or writes a long multi-chapter deliverable (4+ chapters spanning >= 4 pages). Simple memos, summaries, extraction reports, invoices, and concise tables look sharper without forced covers or blank TOC pages.
- **Specialized Routes / Scenes (load on demand ONLY when needed)**:
  - Complex visual cover (R1–R7), Roman+Arabic 3-section TOC, or domain templates → `routes/create.md` + `references/design-system.md` (selected recipe only) + matching `scenes/*.md`
  - Existing document narrow patch → `lib/patch.py` (prefer over full reserialization) or `routes/edit.md` + `references/ooxml.md`
  - Template placeholder filling → `lib/template.py`
  - Layout/style reformatting, comments, deep reads → `routes/format.md` / `routes/comment.md` / `routes/read.md`

### Script Path Setup (MANDATORY before any script call)

All CLI tools live under `scripts/` inside this skill's base directory (`${COGENT_SKILL_DIR}`, also shown at the end of this skill as `Base directory for this skill:`). Auxiliary markdown files loaded via `read` (`routes/*.md`, `references/*.md`, `scenes/*.md`) are NOT template-expanded — resolve their relative `scripts/...` paths against that `Base directory`.

```text
cogent-python "${COGENT_SKILL_DIR}/scripts/postcheck.py" output.docx
cogent-python "${COGENT_SKILL_DIR}/scripts/add_toc_placeholders.py" output.docx --auto
# once layout is stable: office_convert → PDF → --from-pdf exported.pdf (continuous or restarted numbering)
# re-export → --verify-pdf final.pdf; page_map.py --json is optional for layout diagnosis
cogent-python "${COGENT_SKILL_DIR}/scripts/fix_footer_fields.py" output.docx
```

**For Python imports** (when generation or editing code imports `scripts.document`):

```python
import sys
SKILL_BASE_DIR = r"${COGENT_SKILL_DIR}"
if SKILL_BASE_DIR not in sys.path:
    sys.path.insert(0, SKILL_BASE_DIR)
from scripts.document import Document
```

### Task Router

| User Intent | Route | Files to Load |
|-------------|-------|---------------|
| Create/write/generate (simple / structured report, summary, memo) | **Default Kit** | `references/production-kit.md` (`lib/index.mjs`) |
| Create complex multi-section / recipe cover / template replica | **Create** | `routes/create.md` + selected `scenes/*.md` or `references/design-system.md` |
| Edit/modify/revise (has attachment) | **Edit** | `routes/edit.md` + `references/ooxml.md` |
| Format/layout/font/margin | **Format** | `routes/format.md` |
| Comment/annotate/review | **Comment** | `routes/comment.md` |
| Read/analyze/extract | **Read** | `routes/read.md` |

### Scene Router (Optional — load after route)

| User Keywords | Scene | File |
|---------------|-------|------|
| thesis, academic, research, paper, dissertation, abstract, journal | Academic | `scenes/academic.md` |
| report, analysis, experiment, testing, survey, review, summary, proposal, feasibility, competitor, industry, operations | Report | `scenes/report.md` |
| contract, agreement, terms, transfer, NDA, confidential, framework, cooperation, service terms, user agreement, procurement | Contract | `scenes/contract.md` |
| resume, CV, job application | Resume | `scenes/resume.md` |
| exam, test, quiz, paper (exam context), lesson plan | Exam | `scenes/exam.md` |
| official document, notice, letter, reply, minutes, red header, government, issuance | Official | `scenes/official-doc.md` |
| broadcast script, product copy, livestream, speech, presentation script, video script | Copywriting | `scenes/copywriting.md` |
| plan, proposal (if not report context) | Report | `scenes/report.md` |
| policy, regulation, standard, management rules | Official | `scenes/official-doc.md` |

**If no scene matches**, use default design rules from `references/design-system.md` and `references/common-rules.md`.

## Formatting Standards (Always Apply)

→ See `references/common-rules.md` for full font profiles, spacing, indent, and layout rules.

**Key rules (quick reference):**
- **Line spacing**: 1.3x (`line: 312`) — MANDATORY. Exceptions: resume 1.15x, official doc 28pt fixed, copywriting `400`, contract 1.5x
- **CJK body**: Justified + 2-char indent (`firstLine: 480` SimSun / `420` YaHei)
- **Tables**: `margins` set, `ShadingType.CLEAR`, `tableHeader: true`, `cantSplit: true`, title `keepNext: true`
- **Images**: `type` parameter required, preserve aspect ratio by reading real image dimensions (PNG IHDR helper in Node or `PIL.Image` in Python), PageBreak inside Paragraph
- **Full-page Table row**: `rule: "exact"` with 1200 twips safety margin

## Unit Quick Reference

| Unit | Value |
|------|-------|
| 1 cm | 567 twips |
| 1 inch | 1440 twips |
| 1 pt | 20 half-points |
| A4 | 11906 × 16838 twips |

For Chinese font size table and common margins, see `references/common-rules.md`.

## Post-Generation — Two-Layer Verification

### Layer 1: Manual Checklist (self-check during generation)

#### Basic Format
- [ ] Line spacing is 1.3x (`line: 312`) or scene-specific override
- [ ] CJK body has 2-char indent (`firstLine: 480` or `420`)
- [ ] Tables have margins set
- [ ] Images preserve aspect ratio by reading real image dimensions (PNG IHDR helper in Node or `PIL.Image` in Python) — NEVER hardcode both width and height
- [ ] PageBreak inside Paragraph
- [ ] ShadingType uses CLEAR
- [ ] Each numbered list uses unique `reference`
- [ ] **⚠️ CRITICAL — Quotation marks in JS strings properly escaped.** Chinese curly quotes (`""` `''`) MUST use Unicode escapes (`\u201c` `\u201d` `\u2018` `\u2019`); straight quotes (`"` `'`) use `\"` `\'` or alternate delimiters. **This is the #1 most common code generation bug.** Chinese text frequently contains `""` for emphasis or proper nouns (e.g., "双11", "前低后高", "618") — every occurrence MUST be escaped. Failure to escape produces JS syntax errors that silently break document generation.
- [ ] ImageRun includes `type` parameter
- [ ] Header/footer present (unless scene says otherwise)

#### Heading Styles
- [ ] All body chapter headings use `heading: HeadingLevel.HEADING_X` (never simulate with bold + large font)
- [ ] Cover title may skip Heading style (not in TOC), but body headings MUST use Heading style

#### Page Break & Blank Page Prevention
- [ ] Cover/content in separate sections
- [ ] Three rules to prevent blank pages:
  - ① When using section(NEXT_PAGE), previous section must NOT end with PageBreak (double break = blank page)
  - ② PageBreak paragraph SHOULD contain visible text — **exception**: section-ending empty para + PageBreak is allowed (normal section separator, e.g., after cover page)
  - ③ No more than 3 consecutive empty paragraphs
- [ ] Full-page Table row height uses `rule: "exact"` (never `"atLeast"` for tall tables)
- [ ] No unwanted blank pages (check each section ending)

#### TOC
→ See `references/toc.md` for the complete TOC reference and checklist.
- [ ] If TOC title exists → `TableOfContents` element must be present
- [ ] **⚠️ MANDATORY PageBreak after TableOfContents** — a Paragraph containing PageBreak MUST immediately follow the `TableOfContents` element; without it, TOC and body content will render on the same page. This is the #1 TOC formatting failure — never omit it
- [ ] `add_toc_placeholders.py --auto` runs after generation; exit code = 0; page numbers are then resolved with `--from-pdf` or `page_map.py --entries` against the exported PDF (no `待更新` at delivery)
- [ ] **TOC MUST be in its own section** — body section sets `page: { pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } }` so page numbers start from the first body page, not from the TOC pages
- [ ] **Page number API nesting** — `pageNumbers` MUST be inside `page: {}`, NOT at properties top level (see toc.md § Page Number API)
- [ ] **3-section page numbering** — Cover (no page#) → Front matter (Roman i,ii,iii, start=1) → Body (Arabic 1,2,3, start=1)
- [ ] **Post-process footers** — Roman section footer instrText must contain `PAGE \* ROMAN \* MERGEFORMAT`; Arabic section `PAGE \* arabic \* MERGEFORMAT` (WPS ignores pgNumType fmt). **⚠️ NEVER use `\* decimal` in instrText** — `decimal` is a docx-js API enum value (`NumberFormat.DECIMAL`), NOT a valid Word field format switch; using it causes page numbers to render as "1decimal", "2decimal". The correct Word field switch for Arabic numerals is `\* arabic`.
- [ ] **Remove empty pgNumType** — Post-process to strip `<w:pgNumType/>` from cover section (docx-js emits empty element that confuses WPS)
- [ ] **⚠️ TOC Refresh Hint MANDATORY** — between `TableOfContents` element and the PageBreak, MUST add an italic gray note paragraph telling users to right-click TOC → "Update Field" to refresh page numbers (see toc.md § TOC Refresh Hint)

#### Table Cross-Page
- [ ] Header rows: `tableHeader: true`
- [ ] All rows: `cantSplit: true`
- [ ] Title paragraph: `keepNext: true`

#### Cover
- [ ] **Cover MUST use a validated recipe (R1–R7)** from `design-system.md` — free-form cover code is forbidden
- [ ] Cover recipe matches document type (per `selectCoverRecipe()` in `design-system.md`)
- [ ] Cover uses the 16838 outer wrapper table with `allNoBorders` (all recipes provide this)
- [ ] Cover title uses `calcTitleLayout()` — never hardcoded font size above 40pt
- [ ] Cover spacing uses `calcCoverSpacing()` — never hardcoded large spacing values
- [ ] Cover content does not overflow (total height ≤ 15638 twips, Table uses `rule: "exact"`)
- [ ] Every TextRun on dark/colored background has explicit `color` set (Rule 9 — never rely on default black)
- [ ] Cover section has no trailing PageBreak or empty paragraphs
- [ ] Title lines split at semantic boundaries (no mid-word breaks, no single-char orphan lines)
- [ ] No text-character decorative lines (`───`, `━━━`) — use paragraph borders only

#### Output Files
- [ ] The user's original input file is untouched at its original path (unless the user explicitly asked for in-place editing); any backup you created stays next to it — these are NOT temp/retry artifacts
- [ ] Deliverable is a new file (`<stem>_updated.docx`), not the input path overwritten
- [ ] Working directories from unpack/pack are cleaned up; only expected deliverables remain

### Layer 2: Automated Post-Check Script

```text
cogent-python "${COGENT_SKILL_DIR}/scripts/postcheck.py" output.docx
```

Automatically checks 14 business rules: blank pages, **cover overflow (font size/spacing/trailing content)**, line spacing consistency, table margins, table cross-page control (cantSplit/tblHeader), image overflow, image aspect ratio distortion, font fallback, CJK indent, heading hierarchy, ShadingType misuse, TOC quality, document cleanliness (placeholder text/Markdown/HTML residuals), report content quality (abstract presence/heading specificity/vague conclusion detection).

⚠️ **After generating any document, MUST run postcheck.py and fix all ❌ errors.**

## Math Formulas

Formula input uses **LaTeX syntax**, internally converted to docx-js Math objects.

- **Basic formulas** (fractions, sub/superscript, roots, summation) → docx-js Math components
- **Complex formulas** (3+ nesting, matrices, piecewise functions) → matplotlib PNG fallback

See `references/math-formulas.md`.

## Charts

Default: **matplotlib template library** generates PNG for embedding.

6 ready-to-use templates: bar, line, pie, box, radar, heatmap.
Colors auto-derived from document palette.accent for style consistency.
Default palette: Morandi low-saturation (see design-system.md).

See `references/chart-templates.md`.

## Bundled Dependencies (Offline Ready)

All Word authoring, validation, and rendering dependencies are preinstalled in Cogent's bundled runtime:

- **Production Kit (`lib/index.mjs` via `cogent-node`)**: preferred single-import helper for clean single-section documents, presets (`Noto Sans SC` / `Noto Serif SC` / `JetBrains Mono`), `autoColumnWidths` table fitting, callouts, and optional `coverSection` / `tocSection`.
- **`docx`** (via `cogent-node`): creating custom Word documents with full OOXML styling, headers/footers, tables, and charts.
- **`python-docx`**, **`lxml`**, **`defusedxml`**, **`Pillow`**, **`matplotlib`**, **`numpy`** (via `cogent-python`): reading/extracting content, localized XML DOM patching (`lib/patch.py`), template filling (`lib/template.py`), chart generation, and `postcheck.py`.
- **`office_update_fields`** / **`office_convert`** / **`office_prepare`** / **`office_render`** / **`office_review`** (built-in Host tools) & **`cogent-office`** CLI: offline LibreOffice UNO PDF export, TOC/field refresh, and crisp page-image rendering with bundled fonts (zero external dependencies).

## Visual QA & Deliverable Reporting (Single Chain)

1. Build or edit the `.docx` cleanly; only call **`office_update_fields`** when the document contains TOC or formula fields.
2. Run **`postcheck.py output.docx`**; collect any ❌ errors and fix them in one batch before rendering.
3. Run **`office_prepare` → `office_render` (inspecting all rendered pages visually) → batch-fix ONLY real blocking layout defects** (text overlap/truncation, missing glyphs `□`, unwanted blank pages, tables cut/unreadable, TOC page# mismatch) → **`office_review` → `report_outputs`**.
4. **One QA loop & crisp stopping**: visual checks and `postcheck.py` share one convergence budget (normally 1–2 batched repair rounds). Do NOT rebuild for minor wording preferences, natural table cell wrapping across repeated headers, or normal last-page whitespace. Always report exact final path(s), verified content/layout summary, and any unverified scope honestly.
- **Q&A / Inspection**: do not modify or re-export the source file; cite exact inspected headings, table labels, and page numbers verified directly from the document.
