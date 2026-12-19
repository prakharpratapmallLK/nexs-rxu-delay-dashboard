#!/usr/bin/env python3
"""
One-time helper: extract static configuration out of DelayDump.xlsx.

Writes
  config/rxu_status_map.json     <- 'Rxu_Status' sheet (JS station code -> Department)
  config/pivot_definitions.json  <- the 8 pivot tables on the 'pivot' sheet
                                    (row/col/value fields + the *exact* page-filter
                                    / hidden-item state the workbook currently has)

Usage:  python scripts/extract_config.py [path/to/DelayDump.xlsx]
"""
from __future__ import annotations

import json
import re
import sys
import zipfile
import posixpath
import xml.etree.ElementTree as ET
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REL_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"

# Workbook pivot name -> dashboard view id (see README "Pivot map")
PIVOT_IDS = {
    "PivotTable1": ("1A", "Status x Customer Ageing (Days)"),
    "PivotTable2": ("1B", "Department x Customer Ageing (Days)"),
    "PivotTable3": ("2", "Department x Station Dwell Time Bucket"),
    "PivotTable4": ("3", "QC-Fail: Customer Ageing x Fail Days"),
    "PivotTable6": ("4", "Fresh: Customer Ageing x Fresh Days"),
    "PivotTable5": ("5", "Fresh WIP: Department x Fresh Days"),
    "PivotTable7": ("6", "Order Aging bucket x Fresh Days"),
    "PivotTable8": ("7", "Time Bucket / Status x Customer Ageing (Days)"),
}


def norm_label(v) -> str:
    """Canonical text form of a pivot item / cell value ('' for blank)."""
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, float) and v == int(v):
        return str(int(v))
    return str(v).strip() if isinstance(v, str) else str(v)


def extract_status_map(xlsx: Path) -> dict:
    wb = openpyxl.load_workbook(xlsx, read_only=True, data_only=True)
    ws = wb["Rxu_Status"]
    rows = list(ws.iter_rows(min_row=2, values_only=True))
    mapping: "OrderedDict[str, str]" = OrderedDict()
    conflicts = []
    n_rows = 0
    for row in rows:
        if not row or row[0] is None:
            continue
        n_rows += 1
        key = str(row[0]).strip().upper()          # Excel VLOOKUP is case-insensitive
        val = "" if row[1] is None else str(row[1]).strip()
        if key in mapping:
            if mapping[key] != val:                 # VLOOKUP keeps the FIRST match
                conflicts.append({"key": key, "kept": mapping[key], "ignored": val})
            continue
        mapping[key] = val
    wb.close()
    return {
        "source": "DelayDump.xlsx!Rxu_Status",
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "note": "Keys are upper-cased (Excel VLOOKUP is case-insensitive); first occurrence wins. "
                "Edit this file to add new stations - the pipeline re-runs on push.",
        "sourceRows": n_rows,
        "uniqueKeys": len(mapping),
        "conflicts": conflicts,
        "map": mapping,
    }


# ----------------------------------------------------------------------------- pivots
def _kids(parent, tag):
    """Children of <tag> under parent, or [] when the element is absent."""
    el = parent.find(f"m:{tag}", NS)
    return list(el) if el is not None else []


def _rels(z: zipfile.ZipFile, part: str) -> dict:
    d, f = posixpath.split(part)
    rel = f"{d}/_rels/{f}.rels"
    if rel not in z.namelist():
        return {}
    root = ET.fromstring(z.read(rel))
    return {r.get("Id"): posixpath.normpath(posixpath.join(d, r.get("Target"))) for r in root}


def _cache_fields(z: zipfile.ZipFile, part: str):
    root = ET.fromstring(z.read(part))
    fields = []
    for cf in root.find("m:cacheFields", NS):
        si = cf.find("m:sharedItems", NS)
        items = []
        if si is not None:
            for it in si:
                tag = it.tag.split("}")[1]
                items.append(norm_label(it.get("v")) if tag in ("s", "n", "d", "b") else "")
        fields.append({"name": cf.get("name"), "items": items})
    return fields


def extract_pivots(xlsx: Path) -> dict:
    out = []
    with zipfile.ZipFile(xlsx) as z:
        # which sheet holds each pivot table?  (workbook -> sheet rels -> pivotTable rels)
        wb_root = ET.fromstring(z.read("xl/workbook.xml"))
        wb_rels = _rels(z, "xl/workbook.xml")
        sheet_of_pivot = {}
        for sh in wb_root.find("m:sheets", NS):
            part = wb_rels[sh.get(REL_NS + "id")]
            for rid, target in _rels(z, part).items():
                if "pivotTables" in target:
                    sheet_of_pivot[target] = sh.get("name")

        for part in sorted(n for n in z.namelist() if re.match(r"xl/pivotTables/pivotTable\d+\.xml$", n)):
            cache_part = next(t for t in _rels(z, part).values() if "pivotCacheDefinition" in t)
            fields = _cache_fields(z, cache_part)
            root = ET.fromstring(z.read(part))
            name = root.get("name")
            pid, title = PIVOT_IDS.get(name, (name, name))
            loc = root.find("m:location", NS).attrib

            def fname(i):
                return fields[int(i)]["name"]

            row_fields = [fname(x.get("x")) for x in _kids(root, "rowFields") if x.get("x") != "-2"]
            col_fields = [fname(x.get("x")) for x in _kids(root, "colFields") if x.get("x") != "-2"]
            page_fields = [fname(x.get("fld")) for x in _kids(root, "pageFields")]
            data = [(d.get("name"), fname(d.get("fld")), d.get("subtotal") or "sum")
                    for d in _kids(root, "dataFields")]

            hidden = {}
            for idx, pf in enumerate(root.find("m:pivotFields", NS)):
                items = pf.find("m:items", NS)
                if items is None:
                    continue
                shared = fields[idx]["items"]
                hid = []
                for it in items:
                    if it.get("t") == "default":
                        continue
                    if it.get("h") == "1":
                        x = int(it.get("x"))
                        hid.append(shared[x] if x < len(shared) else "")
                if hid:
                    hidden[fields[idx]["name"]] = sorted(set(hid))

            out.append({
                "id": pid,
                "title": title,
                "excelName": name,
                "sheet": sheet_of_pivot.get(part, "pivot"),
                "ref": loc["ref"],
                "firstHeaderRow": int(loc.get("firstHeaderRow", 1)),
                "firstDataRow": int(loc.get("firstDataRow", 2)),
                "firstDataCol": int(loc.get("firstDataCol", 1)),
                "rowFields": row_fields,
                "colField": col_fields[0] if col_fields else None,
                "pageFields": page_fields,
                "valueField": data[0][1] if data else "Fitting ID",
                "aggregation": data[0][2] if data else "count",
                "excelHiddenItems": hidden,
            })
    out.sort(key=lambda p: (p["id"] if p["id"][0].isdigit() else "Z"))
    return {
        "source": "DelayDump.xlsx!pivot (xl/pivotTables/*.xml)",
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "note": "excelHiddenItems is the literal manual-filter state saved in the workbook. "
                "It is used ONLY by verify_against_excel.py to reproduce the Excel numbers; "
                "the dashboard itself does not hide those items.",
        "pivots": out,
    }


def main():
    xlsx = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "DelayDump.xlsx"
    if not xlsx.exists():
        alt = Path("/mnt/user-data/uploads/DelayDump.xlsx")
        xlsx = alt if alt.exists() else xlsx
    if not xlsx.exists():
        sys.exit(f"DelayDump.xlsx not found ({xlsx}). Pass the path as the first argument.")

    (ROOT / "config").mkdir(exist_ok=True)
    smap = extract_status_map(xlsx)
    (ROOT / "config/rxu_status_map.json").write_text(json.dumps(smap, indent=2), encoding="utf-8")
    print(f"rxu_status_map.json: {smap['sourceRows']} source rows -> {smap['uniqueKeys']} unique stations, "
          f"{len(smap['conflicts'])} conflicts")

    pv = extract_pivots(xlsx)
    (ROOT / "config/pivot_definitions.json").write_text(json.dumps(pv, indent=2), encoding="utf-8")
    for p in pv["pivots"]:
        print(f"pivot {p['id']:>2} {p['excelName']:<11} {p['ref']:<9} rows={p['rowFields']} col={p['colField']} "
              f"hidden={ {k: len(v) for k, v in p['excelHiddenItems'].items()} }")


if __name__ == "__main__":
    main()
