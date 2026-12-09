---
name: xlsx
description: "创建、编辑、分析、清洗、透视与转换电子表格（.xlsx / .xlsm / .csv）：财务建模、数据分析与图表、公式重算与零错误校验、CSV/JSON/PDF 表格转换。触发词：.xlsx、.xlsm、.csv、Excel、表格、电子表格、数据分析、报表、财务模型、预算表、csv转excel。聊天附件常规文本提取用 read_attachment；已在协同面板打开的选区用 xlsx-viewer。"
license: Apache-2.0
metadata:
  author: Z.AI (adapted for Cogent)
  version: "1.1-cogent"
---

# XLSX — Scene-Driven Spreadsheet Workbench

## Cogent Bundled Runtime & Tools

Cogent ships all spreadsheet authoring, data analysis, formula recalculation, and rendering dependencies offline in the bundled toolchain — **do not run `pip install`, `npm install`, `brew`, `apt`, or install system LibreOffice**:

- **Python scripts (`openpyxl`, `pandas`, `numpy`, `scipy`-free pure Python, `matplotlib`, `Pillow`, `pdfplumber`)**: run with `cogent-python <script.py>`.
- **Node scripts (`exceljs`)**: run with `cogent-node <script.mjs|script.cjs>`.
- **Recalculate / Convert / Render (preferred for the model)**: call the built-in Host tools **`office_recalculate`** (formula recalculation to a new copy), **`office_render`** (visual inspection of the exported pages — its receipt states the document's total page count next to the pages actually rendered, so sheets that spilled across pages you have not looked at are visible as a fact), and **`office_convert`** (export to PDF). They require no shell execution approval and protect original files.
- **CLI recalculation inside `xlsx.py`**: `xlsx.py recalc`, `audit`, `pivot`, and `chart-verify` invoke bundled **`cogent-office recalculate`** directly — always writing recalculated output to a new file or temporary verification copy and never overwriting user originals.
- **Bundled fonts**: Cogent bundles TrueType fonts (`Noto Sans SC`, `Noto Serif SC`, `Liberation Sans/Serif/Mono`) into LibreOffice rendering (`COGENT_OFFICE_FONTS_DIR`), so CJK and Latin sheets render cleanly offline on Windows and Linux.
- **Cross-platform commands**: The default execution tool is `bash` on Windows and Linux; Bash quoting, `&&`, variables, and heredocs are supported. Use `cogent-node` / `cogent-python` for this skill's bundled libraries, quote paths, and put complex logic in script files. Never name Python scripts `inspect.py`, `json.py`, `typing.py`, `pathlib.py`, or other standard-library module names: they shadow Python's own imports.
- **Formula row heights**: `auto_fit_row_heights(..., cached_ws=...)` can measure a matching worksheet loaded with `data_only=True` after recalculation. Without cached values it preserves a conservative existing/minimum height for formula cells; visually verify formula results that return long text.

> Attribution: Adapted from ZCode `xlsx` skill (`a4b444514`, Apache-2.0, Copyright (c) 2026 Z.ai) for Cogent offline runtime, `office_*` tools, and `cogent-office`.

---
## Pre-Flight: Intent Gate

Before touching any code, confirm the user actually needs a spreadsheet:

- Report / analysis summary (述职, 调研报告) → **docx skill**
- Presentation (汇报, 演示, pitch deck) → **pptx skill**
- Formal print document (合同, 证书, "PDF") → **pdf skill**
- Charts only, no data table needed → **charts skill**
- User explicitly says a format → respect it

If confirmed xlsx → proceed to Scene Router below.

**Request Decomposition** (do this every time):
- **Explicit needs**: sheets, columns, formulas, metrics the user stated
- **Implicit needs**: business context, downstream use (filter? sort? input?)
- **Multi-part requests**: generate ALL parts — never silently drop a component

**Multi-Intent Detection** — some requests combine multiple scenes:

```
"Create a financial model with charts and export a PDF summary"
 → scenes/finance.md + engines/chart.md + (hand off PDF to pdf skill)

"Analyze this CSV, build a dashboard, and make it look professional"
 → scenes/analyze.md + engines/chart.md + engines/design.md

"Edit this budget file, add a new quarter column, and create a pivot"
 → scenes/edit.md + quality/pipeline.md (pivot command)

"Convert these 5 CSVs into one xlsx with a summary sheet"
 → scenes/convert.md + scenes/create.md (for summary)
```

When multiple intents detected, load all matching files and execute in logical order: data preparation → analysis → visualization → styling → QA.

---

## File Loading Rules (MANDATORY)

**Always load ALL matched files. No shortcuts, no lazy loading, no "on demand".**

```
User Request
│
├─ 1. Read SKILL.md (this file) — always
├─ 2. Route to scene file(s) via Scene Router below — read COMPLETELY
├─ 3. If scene involves charts → ALSO read engines/chart.md
├─ 4. If scene produces styled output → ALSO read engines/design.md
├─ 5. If scene is analyze → ALSO read scenes/analyze-recipes.md
├─ 6. If scene is edit → ALSO read scenes/edit-patterns.md
├─ 7. If scene is VBA → ALSO read engines/vba-templates.md
└─ 8. QA: always run full pipeline (quality/pipeline.md)
```

**Rule: when in doubt, read the file.** The cost of reading an extra file is a few hundred tokens. The cost of NOT reading it is a broken output that needs to be redone.

**Chart + Design engines are loaded by default** unless the task is purely read-only (inspect/validate with no output file). If you are creating or editing an xlsx, you MUST read `engines/design.md`.

---

## Scene Router

```
User Request
│
├─ Involves an existing file?
│  ├─ Yes → Modify content or structure?
│  │         ├─ Yes ──────────────────── → scenes/edit.md
│  │         └─ No (read/analyze only) ─ → scenes/analyze.md
│  │
│  └─ Format conversion (CSV↔XLSX, JSON, PDF tables)?
│     └─ Yes ────────────────────────── → scenes/convert.md
│
├─ Create from scratch?
│  ├─ Financial / budget / forecast / cost tracking?
│  │  ├─ Complex (DCF / LBO / three-statement linkage (三表联动) / sensitivity / IB model)?
│  │  │  └─ Yes ─────────────────────── → scenes/finance.md
│  │  └─ Simple (budget table (预算表) / expense report (费用报表) / revenue vs cost (收支对比) / project cost (项目成本) / personal finance (个人记账))?
│  │     └─ Yes ─────────────────────── → scenes/finance_lite.md
│  └─ General table / report / template
│     └─ ──────────────────────────── → scenes/create.md
│
├─ Batch processing / large files / protection / validation?
│  └─ Yes ───────────────────────────── → scenes/advanced.md
│
├─ VBA / macros / automation inside Excel?
│  └─ Yes ───────────────────────────── → scenes/vba.md + engines/vba-templates.md
│
├─ Needs charts or data visualization?
│  └─ Yes ───────────── append ────────→ engines/chart.md
│
└─ Needs styling / design system?
   └─ Yes ───────────── append ────────→ engines/design.md
```

**Mixed requests**: load all matching files. Engine files always **append** to a scene.

**Finance detection**:
- **finance.md** (complex): DCF, LBO, P&L, 利润表, 资产负债, valuation, 估值, IRR, 三表联动, sensitivity, scenario
- **finance_lite.md** (simple): 预算, budget, 费用, expense, 收支, 记账, 项目成本, cost tracking, 报销, ROI

**VBA detection**: 宏, macro, VBA, 自动化, automation, .xlsm, 按钮, button, auto-run, 批量处理脚本

---

## Design Principles

**Production helpers:** read `production-kit.md` and import `lib/sheet_kit.py` for reusable column/formula/preservation checks and real recalculation probes. Preserve `pass / fail / unverified` in the report. Complex original files are not safe merely because an openpyxl save or Calc export succeeds.

Start with `office-routing`. For data-dependent exploration of an existing complex workbook, the parent uses `subagent(agent: "sheet-agent", office_inputs: [path], fork: false, background: false)` without first reading its rows. The child reads this xlsx skill, supplies Host-derived handles to `office_*`, and returns controlled candidates to the parent; only the parent calls `report_outputs`.

### 1. Live Formula Guarantee
Every derived value SHOULD be an Excel formula so the spreadsheet stays dynamic.

**Programmatic Verification**: Keep TOTAL/SUM cells as formulas. Use the bundled calculation engine to populate cached results before reading `data_only=True`; missing caches are `unverified`, never a reason to replace live formulas with static answers.

### 2. Zero Error Tolerance
Deliverables must have zero formula errors. All divisions wrapped with `IFERROR` or `IF(denom=0,...)`. Absolute references (`$C$42`) for shared denominators.

### 3. Compatibility First
No dynamic array functions (`FILTER`, `UNIQUE`, `XLOOKUP`, `SORT`, `SORTBY`, `XMATCH`, `SEQUENCE`, `LET`, `LAMBDA`, `RANDARRAY`). No implicit array formulas — use `SUMPRODUCT` alternatives.

### 4. Preserve & Match
When editing existing files: study and exactly match format, style, conventions. Existing patterns always override defaults. Text starting with `=` must be prefixed with `'`.

### 5. Language Mirror
Output language (sheet names, headers, labels) matches user's input language.

### 6. Data Consistency Over Instructions
When user instructions conflict with the actual data patterns in the existing file:
- **First priority**: match the existing data pattern (e.g., if existing data uses `0` for empty, don't switch to `-`)
- **Second priority**: follow user instructions literally
- Always flag the conflict to the user

Example: User says "show hyphen for zero" but existing data and answer key use numeric `0` → Use `0` and notify user of the discrepancy.

### 7. Original File Preserved
User-provided input files are read-only by default. Deliverables go to new
files; edit an original in place only when the user explicitly asks.

---

## Toolchain

### Script Path Setup (MANDATORY before any script call)

All CLI tools live inside this skill's base directory (`${COGENT_SKILL_DIR}`, also shown at the end as `Base directory for this skill:`). Auxiliary markdown files loaded via `read` (`scenes/*.md`, `engines/*.md`, `quality/pipeline.md`) are NOT template-expanded — resolve their relative `xlsx.py` / `templates/` paths against that `Base directory`.

```text
cogent-python "${COGENT_SKILL_DIR}/xlsx.py" inspect data.xlsx --pretty
cogent-python "${COGENT_SKILL_DIR}/xlsx.py" recalc output.xlsx --out output_recalc.xlsx
cogent-python "${COGENT_SKILL_DIR}/xlsx.py" audit output.xlsx
cogent-python "${COGENT_SKILL_DIR}/xlsx.py" pivot data.xlsx output.xlsx --rows Region --values Revenue
cogent-python "${COGENT_SKILL_DIR}/xlsx.py" validate output.xlsx
```

**For Python imports** (when generation code imports `templates/base.py` or `templates/palettes.py`):

```python
import os, sys
XLSX_SKILL_DIR = r"${COGENT_SKILL_DIR}"
for sub in [XLSX_SKILL_DIR, os.path.join(XLSX_SKILL_DIR, "templates")]:
    if sub not in sys.path:
        sys.path.insert(0, sub)
```

**NEVER use bare `cogent-python xlsx.py ...` without the base directory path** — it only works if cwd happens to be the skill directory.

### Tool Reference

| Tool | Use |
|------|-----|
| **openpyxl** | Formulas, formatting, charts, cell-level control |
| **pandas** | Data analysis, bulk operations, CSV/TSV |
| `load_workbook(read_only=True)` | Large file reads |
| `Workbook(write_only=True)` | Large file writes |
| **templates/base.py** | Design tokens, font resolution, style factories, utilities (single source of truth) |
| **xlsx.py** | QA commands (see `quality/pipeline.md`) |

Workbook metadata: `wb.properties.creator = "Cogent"`

> **All code MUST import from `templates/base.py`** for colors, fonts, and style helpers. Never hardcode hex values or font names.

---

## Quality Gate

Every deliverable must pass the full integrity pipeline before delivery.

→ **Load `quality/pipeline.md` for the role-based integrity workflow.**

Quick reference:
```
Blueprint → Build & Self-check (per-sheet) → Inspect → Pivot (if needed) → Release
```

### Recalculation & Visual Inspection

- For model-driven recalculation or visual inspection, call built-in **`office_recalculate`** and **`office_prepare` → `office_render` → `office_review` → `report_outputs`** directly (no shell execution approval needed). Never truncate diagnostic output with unguarded `| head` / `| tail` without `set -o pipefail`.
- After formula and data checks pass, inspect newly created or heavily re-laid-out workbooks visually via the candidate chain (**`office_prepare` → `office_render` → `office_review` → `report_outputs`**). Pure content reads and small text tweaks do not need a render loop. If image input is unavailable, state that visual inspection was not performed.
- **One QA loop**: visual inspection, programmatic layout/formula checks and rebuilds share the same defect priorities and stopping conditions. Gather independent blocking issues into one edit, then recalculate and check affected output once; do not restart a separate polishing loop after script or visual checks pass. Use an available image input or visual tool; if no visual channel succeeds, report that visual inspection remains unverified.
- **Converge on blocking layout defects**: text overflow, truncation or overlap (`###`), missing glyphs (`□`), columns or charts cut by the page boundary, wrong print area, formula errors. Number formats such as thousands separators, wording preferences and other details that do not affect layout or readability do not trigger another render pass.
- **Stop when converged**: normally converge within 1–2 batched repair rounds. If only non-blocking details remain, or a residual deviation cannot be removed because of format or engine constraints, stop iterating and state the current state honestly in the final reply instead of looping. Do not mark an unresolved blocking defect as passed.
- For script-driven QA chains (`recalc`, `audit`, `pivot`, `chart-verify`), `xlsx.py` calls bundled **`cogent-office recalculate`** automatically and keeps source files untouched.

## Capability Matrix

| Capability | Supported | Scene/Engine |
|-----------|-----------|-------------|
| Create from scratch | ✅ | scenes/create |
| Edit existing file | ✅ | scenes/edit |
| Data analysis & EDA | ✅ | scenes/analyze |
| Format conversion | ✅ | scenes/convert |
| Financial models (DCF/LBO/P&L) | ✅ | scenes/finance |
| Simple budgets & expenses | ✅ | scenes/finance_lite |
| VBA macros & automation | ✅ | scenes/vba + engines/vba-templates |
| Batch processing | ✅ | scenes/advanced |
| Embedded charts | ✅ | engines/chart |
| Smart chart recommendation | ✅ | engines/chart |
| Design system & styling | ✅ | engines/design |
| Grouped summary + chart | ✅ | `xlsx.py pivot` creates static cells; interactive PivotTable creation/refresh requires a validated native backend |
| Formula validation | ✅ | quality/pipeline |
| Structural validation | ✅ | quality/pipeline |
| Data provenance tracking | ✅ | scenes/analyze |
| Large file handling | ✅ | scenes/advanced |
| Data protection & locking | ✅ | scenes/advanced |

## Deliverable Reporting & Citations

- **Create / Edit**: report the exact output file path(s) created (never overwriting user originals unless explicitly requested), summarize sheets, key formulas, recalculation/audit results, and note whether visual inspection via `office_render` was completed.
- **Q&A / Analysis**: do not modify or re-export the source file; cite exact sheet names and cell ranges (`Sheet!C27` or `'Revenue Model'!B2:D15`) verified from the workbook.
