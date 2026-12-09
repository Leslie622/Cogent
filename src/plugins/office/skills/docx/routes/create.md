# Route: Create New Document

## Workflow

```
0. Check if user provided a reference template (PDF/docx) → if yes, use Template-Following Mode below
1. Default New Document → import `${COGENT_SKILL_DIR}/lib/index.mjs` (read `references/production-kit.md`) and build a clean single-section document
2. Load `references/common-rules.md` / `scenes/*.md` / `references/design-system.md` ONLY if specialized design (formal R1–R7 cover, exam, red-header official doc, math formulas, custom theme) applies
3. Write ONE self-contained Node script (`cogent-node generate.mjs`); avoid silent `| head` / `| tail` pipes
4. Check Chinese strings/quotes cleanly (use standard JSON/template strings or escaped quotes; never break JS syntax)
5. Only if TOC fields exist → call `office_update_fields` (LibreOffice UNO refreshes TOC/page fields) or `add_toc_placeholders.py` if custom roman restart is required
6. Single QA chain: `cogent-python "${COGENT_SKILL_DIR}/scripts/postcheck.py" output.docx` → batch fix errors → `office_prepare` → `office_render` → inspect pages → fix only blocking defects → `office_review` → `report_outputs`
```

## Template-Following Mode

When the user provides a reference document (PDF/docx) as a **formatting template** (e.g., "generate following this template format", "refer to this sample"), switch to template-following mode instead of the standard recipe-based workflow:

1. **Extract the template's structure** — cover layout, section order, heading hierarchy, page breaks, special pages (e.g., advisor comments page, approval form)
2. **Replicate structure exactly** — every major structural unit becomes a **separate section** (cover, body, appendix/form pages) with appropriate margins and page breaks
3. **Fill content** from the user's content source, or generate per user instructions
4. **Preserve template-specific elements** — school-specific forms, signature areas, stamp placeholders, advisor comment blocks → reproduce as-is with placeholder text (e.g., "Advisor (signature):")
5. **Maintain formatting fidelity** — font choices, table layouts, spacing, and alignment should match the template, not the standard design-system palettes

⚠️ **Do NOT apply standard cover recipes (R1–R7) when a user-provided template defines its own cover format.** Follow the template's cover layout instead. Standard `common-rules.md` constraints (matching table/grid/cell widths, `allNoBorders` for cover wrapper, `Rule 8` line spacing) still apply for cross-engine compatibility.

⚠️ **Each distinct page type = separate section.** Cover section (margin: 0), body section (standard margins), appendix/form pages (may need different margins or orientation). Never place cover + body + appendix in a single section.

---

## Decision Tree

### Cover Page?
- **NO (Default)**: concise summaries, data tables, memos, resumes, contracts, official docs, exam papers, 1–3 page deliverables (start directly with clean title header + body content!).
- **YES (Optional)**: formal long multi-chapter reports/theses (4+ H1 chapters / >= 4 pages) or explicitly requested by the user — use concise `coverSection()` from `lib/index.mjs`, or R1–R7 recipes in `references/design-system.md` when bespoke visual cover design is required.

**Quick Reference:**

| docType | Recipe | Default Palette |
|---------|--------|-----------------|
| contract / official / exam / resume | null (no cover) | — |
| academic | R5 (Clean White) | ACADEMIC |
| proposal_report (thesis proposal) | R5 (Clean White) | ACADEMIC |
| lesson_plan (STEM) | R4 (Top Color Block) | DM-1 |
| lesson_plan (arts/general) | R6 (Editorial Warm) | ED-1 |
| creative / branding / design | R3 (Centered Card Frame) | SN-2 |
| cultural / newsletter / internal | R6 (Editorial Warm) | ED-1 |
| activity / event | R6 (Editorial Warm) | ED-1 |
| trend/research (cultural/creative/brand) | R7 (Swiss Tech) | ST-1 |
| whitepaper | R2 (Double-Rule Frame) | IG-1 / CM-2 |
| consulting | R2 (Double-Rule Frame) | MIN-1 |
| proposal / plan | R4 (Top Color Block) | GO-1 |
| report | R1 (Pure Paragraph Left) | by industry |
| default | R1 (Pure Paragraph Left) | DS-1 |

⚠️ **Long title routing:** After selecting recipe, apply `applyLongTitleOverride(result, titleLength)`. Titles >20 chars on R3/R4/R6 → fall back to R1. Titles >30 chars on R2 → fall back to R1. R5 is never overridden.

⚠️ **Academic thesis cover:** Use `buildAcademicCover()` from `scenes/academic.md`.

⚠️ **Thesis proposal report (开题报告):** Use `buildProposalCover()` from `scenes/academic.md`. Cover MUST be an independent section. Keywords: "开题报告" (Chinese), "thesis proposal", "research proposal" — NOT the same as business proposals (which use R4).

### Table of Contents?
- **YES**: 3+ major sections (H1 headings)
- **NO**: Resumes, exam papers, short docs, contracts (<20 clauses)

→ See `references/toc.md` for the complete TOC reference (3-step process, code examples, common bugs).

### Headers/Footers?
- **YES** by default (page numbers minimum)
- **NO**: cover page section, official docs (special format)

### Load Math Formulas?
When: exam papers, academic papers, physics/math/chemistry → load `references/math-formulas.md`

### Load Chart Templates?
When: data visualization, reports with charts → load `references/chart-templates.md`

## Outline Rules

**User provides outline** → Follow EXACTLY. No additions, deletions, or reordering.

**No outline** → Create from scene template:
- **Academic:** Abstract → TOC → Body → References
- **Report:** Use `selectReportType()` to determine type, then follow template A–F:
  - analysis → Template A (Executive Summary → Background → Scope & Method → Findings → Diagnosis → Conclusions)
  - experiment → Template B (Abstract → Objective & Hypothesis → Environment → Procedure → Results → Error Analysis → Conclusions)
  - testing → Template C (Overview → Scope & Environment → Test Plan → Results → Defects → Risks → Conclusions)
  - research → Template D (Summary → Background → Subjects & Method → Sample → Findings → Synthesis → Recommendations)
  - review → Template E (Overview → Goals → Review → Results → Issues → Lessons → Action Plan)
  - proposal → Template F (Summary → Status → Goals → Solution → Roadmap → Resources → Risks → Benefits)
- **Contract:** Use `selectContractType()` then follow template A–E:
  - bilateral → Template A (Header → Parties → Recitals → Definitions → Subject → Price → Rights → Delivery → Tax → IP → Breach → Force Majeure → Termination → Notices → Dispute → Miscellaneous → Signature)
  - transfer → Template B (Header → Recitals → Definitions → Subject → Consideration → Closing → Representations → Tax → Breach → Dispute → Signature)
  - nda → Template C (Header → Recitals → Definition → Obligations → Use Restrictions → Return/Destroy → Exceptions → Duration → Breach → Dispute → Signature)
  - framework → Template D (Header → Recitals → Purpose → Scope → Division → Mechanism → Commercial → Confidentiality → Term → Breach → Dispute → Signature)
  - terms → Template E (Title → Definitions → Services → Rights → Liability → Fees → IP → Termination → Notices → Dispute → Miscellaneous)
- **Official:** Use `selectOfficialType()` + `needsRedHeader()`:
  - notice → Template A ([Red header] → [Doc number] → Title → Addressee → Reason → Items → Requirements → [Attachments] → [Signature] → [Date] → [Colophon])
  - letter → Template B ([Red header] → [Doc number] → Title → Addressee → Reason → Negotiation/Reply → Closing → [Signature] → [Date])
  - reply → Template C ([Red header] → [Doc number] → Title → Addressee → Reference → Reply → "This is the reply." → Signature → Date)
  - minutes → Template D (Title → Meeting Overview → Agreed Items → Responsibilities → [Distribution]) — typically no red header
- Present outline to user before generating when possible

## Scene Completeness

Include ALL elements a scene specifies:
- **Academic thesis:** Cover (`buildAcademicCover()` in its own section), abstract, TOC, references
- **Thesis proposal report (thesis proposal / 开题报告):** Cover (`buildProposalCover()` in its own section), body sections per proposal template. Cover MUST be a separate section.
- **Report:** Cover, executive summary, conclusions
- **Contract:** Party info, recitals, complete clause closure, signature block, uniform `【】` placeholders
- **Official:** Correct document type, specific title, closing phrase matching type, proper numbering hierarchy, red header only when requested
- **Exam:** Student info area, scoring criteria

Generate complete, substantive content — not skeletons.

## Content Guidelines

- **Length**: "detailed report" = 3000+ words. "brief summary" = 500–1000.
- **Data**: Use user's data, or generate realistic placeholders
- **Charts**: Use `references/chart-templates.md` matplotlib templates → PNG → embed
- **Math**: Use `references/math-formulas.md` LaTeX → docx-js Math mapping
- **Tables**: For structured data, not layout
- **Numbering**: Figures, tables numbered sequentially with cross-references

## Code Architecture

### Heading Style Rule (Mandatory)

**All body chapter headings MUST use `heading: HeadingLevel.HEADING_X`** — never simulate with bold + large font (TOC cannot detect simulated headings).

**Exception:** Cover title and TOC title ("目录") heading MUST NOT use Heading style.

### Blank Page Prevention

→ See SKILL.md § Post-Generation checklist for the full set of rules.

Key rules:
1. No double page breaks (SectionType.NEXT_PAGE + PageBreak = blank page)
2. PageBreak paragraphs should have visible text content
3. No more than 3 consecutive empty paragraphs
4. Cover section: ≤2 trailing empty paragraphs, no trailing PageBreak

### Builder Pattern Example (Production Kit Default)

```js
import { pathToFileURL } from "node:url";

const {
  docx, DOCX_PRESETS, sectionGeometry, nativeTable, callout, newDocument, saveDocument,
} = await import(pathToFileURL(process.env.COGENT_SKILL_DIR + "/lib/index.mjs"));

const { Paragraph, TextRun, HeadingLevel } = docx;
const geometry = sectionGeometry();
const preset = DOCX_PRESETS.modern;

const doc = newDocument([
  new Paragraph({
    spacing: { before: 0, after: 160 },
    children: [new TextRun({ text: "Document Title", font: preset.headingFont, bold: true, size: 36, color: preset.accent })],
  }),
  callout("Executive takeaway summarized concisely.", { title: "Summary", width: geometry.contentWidth }),
  new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun("Section 1")] }),
  new Paragraph("Body content in bundled Noto Sans SC with unified spacing and outline semantics."),
  nativeTable([
    ["Item", "Detail", "Amount"],
    ["Alpha", "Standard service", "¥1,200.00"],
  ], { width: geometry.contentWidth, zebra: true }),
], { geometry, preset: "modern" });

await saveDocument(doc, "output.docx");
```

## Post-Generation

→ See SKILL.md § Post-Generation for the complete two-layer verification checklist.

```bash
cogent-python "scripts/postcheck.py" output.docx
```
⚠️ **Running postcheck.py is MANDATORY.** Fix all ❌ errors before delivering.
