# DOCX production kit

Use the bundled `lib/index.mjs` for new documents, and keep the full native `docx` API for advanced objects. Helpers derive defaults cleanly from the bundled font role manifest (`Noto Sans SC`, `Noto Serif SC`, `JetBrains Mono`), solve readable proportional `tblGrid`/`tcW` column widths automatically, right-align numeric/currency columns, enforce `ShadingType.CLEAR`, set heading `outlineLevel` + `keepNext`, and configure `PAGE` footers; final pagination is always verified through rendering.

```js
import { pathToFileURL } from 'node:url';
const { docx, DOCX_PRESETS, sectionGeometry, headerBlock, autoColumnWidths, nativeTable, callout, coverSection, tocSection, newDocument, multiSectionDocument, saveDocument } =
  await import(pathToFileURL(process.env.COGENT_SKILL_DIR + '/lib/index.mjs'));
const geometry = sectionGeometry();
const table = nativeTable([
  ['项目', '说明', '金额'],
  ['A', '可编辑正文', '¥1,200.00'],
], {
  width: geometry.contentWidth, // omits columnWidths → autoColumnWidths proportionally sizes DXA columns & aligns numeric column right
  zebra: true,
});
await saveDocument(
  newDocument([
    ...headerBlock({ title: '文档标题', subtitle: '副标题或范围说明' }),
    callout('核心摘要可直接放入单节文首，避免不必要封面造成空白页。', { title: '摘要', width: geometry.contentWidth }),
    table,
  ], { geometry, preset: 'modern' }), // presets: 'modern' | 'formal' | 'compact'
  'report.docx',
);
```

### Exported helper signatures (no need to read `lib/index.mjs` source)

- `sectionGeometry({ width = 11906, height = 16838, margin = 1440, left, right, top, bottom, gutter } = {})` → `{ contentWidth, contentHeight, page }` (A4 default `contentWidth = 9026`)
- `headerBlock({ title, subtitle, preset = 'modern', accent, font, border = true })` → `Paragraph[]` (spread `...headerBlock(...)`; sets safe bottom rule clearance so rule never overlaps subtitle across viewers)
- `callout(content, { title, width, preset = 'modern', accent, fill, font, size })` → `Table` (`content`: newline-separated `string` or `Paragraph[]`)
- `nativeTable(rows, { width, columnWidths, minColumnWidth = 720, header = true, zebra = false, rightAlignNumeric = true, alignColumns, preset = 'modern', font, headerFill, headerColor, zebraFill, borderColor, cellSize, padding, keepTogether = false, estimatedHeight, contentHeight })` → `Table` (`rows[r][c]` accepts `string | number | Paragraph | TextRun | { text, bold?, italic?, color?, font?, size?, align? }` | `{ children }`)
- `autoColumnWidths(rows, width, { minColumnWidth = 720, header = true })` → `number[]`
- `coverSection({ title, subtitle, metadata = [], geometry, preset = 'modern', font, accent })` / `tocSection({ heading = '目录', maxLevel = 3, geometry, preset = 'modern', font })` / `pageFooter({ font, prefix, suffix, color })`
- `newDocument(children, { geometry, preset = 'modern', font, size, pageNumbers = true, ...docxOpts })` / `multiSectionDocument(sections, ...)` / `saveDocument(document, destination)`

- **`coverSection` / `tocSection` / `multiSectionDocument`**: use ONLY when a cover or TOC is explicitly requested or truly appropriate for a long multi-chapter deliverable; refresh fields via **`office_update_fields`** after creation.
- **Wide tables**: if `autoColumnWidths` throws `TABLE_COLUMN_CONSTRAINT: TABLE_WIDTH_OVERFLOW`, pass landscape `sectionGeometry({ width: 16838, height: 11906 })` or reduce columns cleanly.
- **Keeping a whole table together**: default `keepTogether: false` already prevents splitting individual rows and repeats the header. Set `keepTogether: true` only for a short table, and also pass `estimatedHeight` and `contentHeight: geometry.contentHeight`, both in twips, with the estimate no larger than the page content height. If the height is unknown or the table may span pages, keep normal page flow; do not invent a height merely to bypass `TABLE_KEEP_REQUIRES_HEIGHT_BUDGET`. Verify the actual exported pages after any change.
- Native footnotes, math, bookmarks, sections and charts (`ChartRun`) remain accessible via `docx`. Render via `office_prepare` → `office_render` and inspect all pages; a helper success is not visual approval.

For a local text edit, prefer the versioned package DOM patch over reserializing the whole document:

```bash
cogent-python "${COGENT_SKILL_DIR}/lib/patch.py" original.docx updated.docx --sha256 "<actual original SHA-256>" --patches changes.json
```

`changes.json` is an array such as `[{"find":"张三","replace":"李四"}]`; optional `part` selects `word/document.xml`, numbered headers/footers or notes. The patch uses pure XML DOM mutation (safely handling self-closing `<w:t/>`, comments, and default namespaces), preserves run boundaries and leaves all non-target ZIP parts byte-for-byte intact. It rejects fields, protected nested structures, ambiguous targets, source changes and in-place outputs.

For a user-provided placeholder template:

```bash
cogent-python "${COGENT_SKILL_DIR}/lib/template.py" template.docx filled.docx context.json --sha256 "<actual template SHA-256>"
```

Template filling uses bundled docxtpl with a strict Jinja sandbox and JSON-only data, fails missing variables and preserves the source. Run it as a normal bounded external process; render and verify final output via the standard candidate chain.
