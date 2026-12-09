# SlideSpec production kit

Import `${COGENT_SKILL_DIR}/lib/index.mjs` with `pathToFileURL` and call `writeSlideSpec(spec, output)`. Node dependencies are bundled; do not install packages. The minimal version-1 spec is:

```js
const spec = {
  version: 1, width: 13.333333, height: 7.5,
  font: { path: process.env.COGENT_OFFICE_FONTS_DIR + '/NotoSansSC-Regular.ttf', family: 'Noto Sans SC' },
  theme: { accent1: '1B365D', accent2: '1D7874' },
  slides: [{ notes: '演讲者备注', padding: 0.4, gap: 0.2, elements: [
    { id: 'title', type: 'text', text: '季度回顾', fontSize: 30, layout: { w: 12.5, h: 0.8 } },
    { id: 'chart', type: 'chart', chartType: 'bar', layout: { w: 12.5, h: 4.8 },
      series: [{ name: '交付', labels: ['一月','二月','三月'], values: [32,40,48] }] },
  ] }],
};
```

Elements are `text`, `table` (`rows`, optional `columnWidths`), `chart` (`chartType`, `series`) or `shape`. `layout` supports inch `w/h`, Flexbox `grow`, or explicit absolute `x/y`; slide `direction` is `column` or `row`. Text elements support `bold`, `italic`, `fontSize`, and optional `fontRole` directly (`options.bold`/`options.italic`/`options.fontSize` also propagate cleanly to measurement); `measureText` applies CJK+Latin word-aware wrapping and bundled glyph fallback resolution before throwing `FONT_MISSING_GLYPHS`. Unmeasured layout mutators (`rotate`, `vert`, `charSpacing`, `margin`, `fontFace` in `options`) remain rejected. `options` accepts native PptxGenJS colors and chart/table properties cleanly.

Yoga checks boxes, boundaries and overlaps. Actual registered font bytes (cached per face, with multi-weight resolution and bundled fallback chain) are measured by Skia with explicit line breaks and glyph checks; text/table content exceeding a box fails before writing. The receipt records the font digest and separates geometry/text measurement from `visual: unverified`. It does not certify PowerPoint/WPS rendering. Inspect every final slide via `office_prepare` → `office_render` → `office_review` → `report_outputs`; fix clipping or missing glyphs, preserve native chart series/embedded data and notes, and never replace the whole slide with a screenshot.

`applyTheme` writes actual Office theme colors in `ppt/theme/theme*.xml`. Colors must be six hexadecimal digits without `#`; stacked-bar `outEnd` labels and negative shadow offsets are rejected. Existing templates retain their original masters/theme and use the native copy-edit/OOXML paths in SKILL.md; rebuilding them from this new-deck spec would discard source design.
