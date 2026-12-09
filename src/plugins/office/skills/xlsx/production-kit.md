# Spreadsheet production kit

`${COGENT_SKILL_DIR}/lib/sheet_kit.py` supplies reusable Python functions and a CLI. Import it by adding the skill's `lib` directory to `sys.path`; do not copy its implementation into every generated script.

- `fit_columns(ws, cached_worksheet=...)`: CJK-aware readable width estimates, wrapping and number-format awareness. It labels the measurement as heuristic; final print/render QA remains necessary.
- `formula_compatibility(formula, normalize=True)`: tokenizes formulas and adds `_xlfn.` only to the known future-function names. Quoted string literals remain unchanged. Dynamic-array and spill functions return `unverified`; no static parser is presented as a calculation engine.
- `inspect_preservation(path)`: inventories macros, external links, pivots, drawings and other protected parts before any existing-workbook edit. `assert_preserved(source, candidate)` compares protected bytes and external relationships. Unsupported preservation stays `unverified`; it is not permission to silently rebuild the workbook.
- `recalculate_checked(source, new_output)`: invokes bundled `cogent-office`, preserves the input and reports formula errors, missing cached results and unverified functions separately as `pass / fail / unverified`. Existing complex workbooks require a validated preservation backend; a successful ordinary Calc export does not certify macro/pivot/link preservation.
- `probe_inputs(source, changes, observations, authored=False)`: changes literal inputs in private copies, recalculates and checks expected observations; never edits the source. `changes` contains `{sheet,cell,value}`, and `observations` contains `{sheet,cell,expected}`. Set `authored=True` only for a newly generated workbook whose ordinary native drawings are owned by this task; macros/pivots/external relations are still blocked.

```bash
cogent-python "${COGENT_SKILL_DIR}/lib/sheet_kit.py" inspect existing.xlsx
cogent-python "${COGENT_SKILL_DIR}/lib/sheet_kit.py" state recalculated.xlsx
cogent-python "${COGENT_SKILL_DIR}/lib/sheet_kit.py" recalculate new.xlsx checked.xlsx
cogent-python "${COGENT_SKILL_DIR}/lib/sheet_kit.py" probe new.xlsx --contract probe.json
```

Keep formulas as formulas. A missing cache is not a reason to replace a derived value with a static answer. A passing error scan only says the tested cells computed; verify required business totals and chart data with independent source-based expectations. The legacy `xlsx.py pivot` creates a static grouped summary with an optional chart, not an interactive Excel PivotTable/pivotCache. Real pivot preservation/refresh needs a separately validated native path.
