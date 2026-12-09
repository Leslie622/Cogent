"""电子表格生产原语：不隐藏公式缓存缺口，复杂原稿先盘点，探针只修改私有副本。"""
from __future__ import annotations
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import zipfile
from lxml import etree
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from openpyxl.styles import Alignment
from openpyxl.formula.tokenizer import Tokenizer
from cogent_archive import validate_zip
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from font_roles import resolve_font_role

FUTURE = {"IFS", "TEXTJOIN", "CONCAT", "SWITCH", "MAXIFS", "MINIFS"}
DYNAMIC = {"FILTER", "UNIQUE", "SORT", "SORTBY", "SEQUENCE", "RANDARRAY", "XLOOKUP", "XMATCH", "LET", "LAMBDA", "TAKE", "DROP", "VSTACK", "HSTACK", "CHOOSECOLS", "CHOOSEROWS", "TOCOL", "TOROW"}
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}

def digest(path):
    result = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""): result.update(chunk)
    return result.hexdigest()

def formula_compatibility(formula, *, normalize=False):
    if not isinstance(formula, str) or not formula.startswith("="): raise ValueError("FORMULA_REQUIRED")
    tokens = Tokenizer(formula).items
    issues = []
    for token in tokens:
        if token.type != "FUNC" or token.subtype != "OPEN": continue
        name = token.value[:-1].upper().removeprefix("_XLFN.").removeprefix("_XLWS.")
        if name in DYNAMIC: issues.append({"code": "DYNAMIC_ARRAY_UNVERIFIED", "function": name})
        if normalize and name in FUTURE and not token.value.upper().startswith("_XLFN."): token.value = "_xlfn." + token.value
    return {"formula": "=" + "".join(token.value for token in tokens), "status": "unverified" if issues else "pass", "issues": issues}

def fit_columns(worksheet, *, minimum=8, maximum=48, cached_worksheet=None):
    if minimum <= 0 or maximum < minimum: raise ValueError("COLUMN_WIDTH_CONSTRAINT")
    def units(value):
        return max((sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in line) for line in str(value).splitlines()), default=0)
    for column in worksheet.iter_cols():
        estimate = minimum
        for cell in column:
            value = cell.value
            if cell.data_type == "f": value = cached_worksheet[cell.coordinate].value if cached_worksheet is not None else None
            if value is not None:
                if isinstance(value, (float, int)) and not isinstance(value, bool): value = format(value, ",.2f") if "0.00" in cell.number_format else str(value)
                estimate = max(estimate, units(value) + 2)
        worksheet.column_dimensions[get_column_letter(column[0].column)].width = min(maximum, estimate)
        for cell in column:
            cell.alignment = Alignment(horizontal=cell.alignment.horizontal, vertical=cell.alignment.vertical or "top", wrap_text=True)
    return {"status": "pass", "measurement": "heuristic-cjk-units", "visual": "unverified"}

def inspect_preservation(path):
    validate_zip(path)
    protected = {}
    with zipfile.ZipFile(path) as archive:
        for name in archive.namelist():
            # 所有非普通工作表/样式的高级部件均归还原稿，不能让openpyxl重保存后静默丢失。
            if re.match(r"xl/(?:vbaProject|pivotTables/|pivotCache/|externalLinks/|activeX/|ctrlProps/|slicer|queryTables/|connections|model/|embeddings/|drawings/)", name, re.I): protected[name] = hashlib.sha256(archive.read(name)).hexdigest()
        externals = []
        for name in archive.namelist():
            if name.endswith(".rels"):
                tree = etree.fromstring(archive.read(name), etree.XMLParser(resolve_entities=False, no_network=True))
                externals += [{"part": name, "target": element.get("Target")} for element in tree if element.get("TargetMode") == "External"]
    return {"sourceSha256": digest(path), "status": "unverified" if protected or externals else "pass", "protectedParts": protected, "externalRelationships": externals, "requiresPackagePatch": bool(protected or externals)}

def assert_preserved(source, candidate):
    expected = inspect_preservation(source)
    validate_zip(candidate)
    with zipfile.ZipFile(candidate) as archive:
        for name, sha256 in expected["protectedParts"].items():
            if name not in archive.namelist() or hashlib.sha256(archive.read(name)).hexdigest() != sha256: raise ValueError(f"WORKBOOK_PROTECTED_PART_CHANGED: {name}")
    actual = inspect_preservation(candidate)
    if actual["externalRelationships"] != expected["externalRelationships"]: raise ValueError("WORKBOOK_EXTERNAL_RELATIONSHIPS_CHANGED")
    return {"status": "pass", "checkedParts": list(expected["protectedParts"]), "semantic": "unverified"}

def formula_state(path):
    validate_zip(path)
    formulas, missing, errors, dynamic = [], [], [], []
    with zipfile.ZipFile(path) as archive:
        for name in archive.namelist():
            if not re.fullmatch(r"xl/worksheets/sheet\d+\.xml", name): continue
            root = etree.fromstring(archive.read(name), etree.XMLParser(resolve_entities=False, no_network=True))
            for cell in root.findall(".//s:c", NS):
                address, node, value = cell.get("r"), cell.find("s:f", NS), cell.find("s:v", NS)
                if cell.get("t") == "e": errors.append({"part": name, "cell": address, "error": value.text if value is not None else "unknown"})
                if node is None: continue
                formula = "=" + (node.text or "")
                formulas.append({"part": name, "cell": address, "formula": formula})
                if value is None or (value.text is None and cell.get("t") != "str"): missing.append({"part": name, "cell": address})
                if node.text and formula_compatibility(formula)["status"] != "pass": dynamic.append({"part": name, "cell": address, "formula": formula})
    return {"status": "fail" if errors else "unverified" if missing or dynamic else "pass", "formulaCount": len(formulas), "missingCaches": missing, "errors": errors, "unverifiedFunctions": dynamic, "formulas": formulas, "businessLogic": "unverified"}

def _office():
    candidate = os.environ.get("COGENT_OFFICE") or shutil.which("cogent-office")
    if not candidate: raise FileNotFoundError("COGENT_OFFICE_REQUIRED")
    return candidate

def recalculate_checked(source, destination, *, timeout=120, authored=False):
    source, destination = Path(source), Path(destination)
    if source.resolve() == destination.resolve(): raise ValueError("RECALCULATE_SOURCE_READONLY")
    preservation = inspect_preservation(source)
    blocking_parts = [name for name in preservation["protectedParts"] if not authored or not name.startswith("xl/drawings/")]
    if blocking_parts or preservation["externalRelationships"]: return {"status": "unverified", "code": "COMPLEX_WORKBOOK_REQUIRES_VALIDATED_BACKEND", "preservation": preservation}
    before = digest(source)
    cli = _office()
    process = subprocess.run([cli, "recalculate", str(source), "--output", str(destination), "--timeout", str(int(timeout * 1000))], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout + 15, shell=False)
    if process.returncode != 0: raise RuntimeError(f"RECALCULATE_FAILED: {(process.stderr or process.stdout)[-4000:]}")
    if not destination.is_file(): raise RuntimeError("RECALCULATE_OUTPUT_MISSING")
    if digest(source) != before: raise RuntimeError("RECALCULATE_SOURCE_CHANGED")
    result = formula_state(destination)
    original_formulas = {(item["part"], item["cell"]): item["formula"] for item in formula_state(source)["formulas"]}
    computed_formulas = {(item["part"], item["cell"]): item["formula"] for item in result["formulas"]}
    if original_formulas != computed_formulas:
        result["status"] = "fail"
        result["errors"].append({"code": "FORMULA_STRUCTURE_CHANGED", "source": len(original_formulas), "output": len(computed_formulas)})
    result.update({"sourceSha256": before, "sha256": digest(destination), "output": str(destination)})
    return result

def probe_inputs(source, changes, observations, *, timeout=120, authored=False):
    """changes=[{sheet,cell,value}], observations=[{sheet,cell,expected}]；全部在临时副本执行。"""
    if not changes or not observations or len(changes) > 1000 or len(observations) > 1000: raise ValueError("PROBE_CONTRACT_INVALID")
    source = Path(source)
    source_sha = digest(source)
    preservation = inspect_preservation(source)
    blocking_parts = [name for name in preservation["protectedParts"] if not authored or not name.startswith("xl/drawings/")]
    if blocking_parts or preservation["externalRelationships"]: return {"status": "unverified", "code": "COMPLEX_WORKBOOK_PROBE_UNSUPPORTED", "preservation": preservation}
    with tempfile.TemporaryDirectory(prefix="cogent-xlsx-probe-") as temporary:
        changed, calculated = Path(temporary) / "changed.xlsx", Path(temporary) / "calculated.xlsx"
        workbook = load_workbook(source)
        baseline = {}
        for item in observations:
            cell = workbook[item["sheet"]][item["cell"]]
            if cell.data_type != "f": raise ValueError("PROBE_OBSERVATION_REQUIRES_LIVE_FORMULA")
            baseline[item["sheet"] + "!" + item["cell"]] = cell.value
        for item in changes:
            cell = workbook[item["sheet"]][item["cell"]]
            if cell.data_type == "f" or isinstance(item["value"], str) and item["value"].startswith("="): raise ValueError("PROBE_INPUT_MUST_BE_LITERAL")
            cell.value = item["value"]
        workbook.save(changed)
        report = recalculate_checked(changed, calculated, timeout=timeout, authored=authored)
        if report["status"] != "pass": return {"status": report["status"], "calculation": report}
        result = load_workbook(calculated, data_only=True)
        assertions = []
        for item in observations:
            actual = result[item["sheet"]][item["cell"]].value
            expected = item["expected"]
            equal = math.isclose(actual, expected, rel_tol=1e-9, abs_tol=1e-9) if isinstance(actual, (int, float)) and isinstance(expected, (int, float)) else actual == expected
            assertions.append({"sheet": item["sheet"], "cell": item["cell"], "actual": actual, "expected": expected, "pass": equal, "sourceFormula": baseline[item["sheet"] + "!" + item["cell"]]})
    if digest(source) != source_sha: raise RuntimeError("PROBE_SOURCE_CHANGED")
    return {"status": "pass" if all(item["pass"] for item in assertions) else "fail", "sourceSha256": source_sha, "observations": assertions}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("inspect", "state", "recalculate", "probe", "preserved")); parser.add_argument("input"); parser.add_argument("output", nargs="?"); parser.add_argument("--contract")
    args = parser.parse_args()
    if args.operation == "inspect": result = inspect_preservation(args.input)
    elif args.operation == "state": result = formula_state(args.input)
    elif args.operation == "recalculate": result = recalculate_checked(args.input, args.output)
    elif args.operation == "preserved": result = assert_preserved(args.input, args.output)
    else:
        contract = json.loads(Path(args.contract).read_text(encoding="utf-8"))
        result = probe_inputs(args.input, contract["changes"], contract["observations"], authored=contract.get("authored", False))
    print(json.dumps(result, ensure_ascii=False))

if __name__ == "__main__": main()
