#!/usr/bin/env python3
"""
verify_against_excel.py - prove that scripts/process_delays.py reproduces DelayDump.xlsx.

    python scripts/verify_against_excel.py [path/to/DelayDump.xlsx] [--keep]

What it does
  0. Extracts Nexs_Dump -> nexs_dump.json and 'Rxu dump' -> rxu_dump.csv from the workbook (temp dir)
     and runs the real pipeline (`process_delays.run_pipeline`) on them.
  1. Pins the reference clock.  The workbook stores no calc timestamp, but every Rxu_Calc row has
        Difference = INT((NOW() - JS_datetime) * 24)
     so each row bounds NOW() to a 1-hour window; intersecting 10k windows pins NOW() to ~1 minute.
  2. LAYER A - row level:  all 21 Net_Dump columns x every row, pipeline (excel-compat mode) vs the
     workbook's cached Net_Dump values.  Must be exactly 0 differences.
  3. LAYER B/C - pivot level: for each of the 8 pivots on the 'pivot' sheet, rebuild the matrix from the
     pipeline output with the workbook's literal hidden-item filters and compare it to the cached cells.
        PASS            identical at the pinned NOW().
        PASS @ earlier  NOW() is volatile and Excel pivots only change on "Refresh", so a pivot can legitimately
                        show an earlier recalculation than Net_Dump.  The verifier scans earlier clocks and, if the
                        pipeline reproduces the pivot EXACTLY at one, reports when the pivot was last refreshed.
        STALE           not reproducible from this dump at any clock (the pivot cache holds an older NexS dump).
                        Accepted only if the pipeline still equals Excel's own cached Net_Dump for that pivot.
        FAIL            pipeline != Excel's Net_Dump  -> pipeline bug.
     Pivot captions typed over by users (e.g. 'CALCULATION', or '0-2Hrs' shown as 'count') are matched
     case-insensitively; a single unknown<->missing caption is treated as a rename ONLY if that makes every
     cell identical.
  4. Headline assertions: Total WIP, Fresh, Fail, Tray Making and every Department count.
  5. Reports how default (non-compat) mode differs from Excel (should be exactly the documented quirk).

Exit code 0 = parity achieved, 1 = failure.
"""
from __future__ import annotations

import json
import sys
import tempfile
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import openpyxl
import pandas as pd
from openpyxl.utils import range_boundaries

sys.path.insert(0, str(Path(__file__).parent))
import extract_config as xc                      # noqa: E402
import process_delays as pdz                     # noqa: E402
from seed_from_excel import export_raw           # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
RED, GREEN, AMBER, RESET = "\033[31m", "\033[32m", "\033[33m", "\033[0m"


def ok(msg):  print(f"{GREEN}PASS{RESET}  {msg}")
def bad(msg): print(f"{RED}FAIL{RESET}  {msg}")
def note(msg): print(f"{AMBER}NOTE{RESET}  {msg}")


# ----------------------------------------------------------------------------- workbook readers
def sheet_df(wb, name: str) -> pd.DataFrame:
    ws = wb[name]
    it = ws.iter_rows(values_only=True)
    hdr = list(next(it))
    while hdr and hdr[-1] is None:
        hdr.pop()
    n = len(hdr)
    return pd.DataFrame([list(r[:n]) for r in it], columns=hdr)


def infer_now(rxu: pd.DataFrame, calc: pd.DataFrame) -> tuple[datetime, datetime]:
    """Intersect the per-row windows  [js + D h, js + (D+1) h)  to pin the workbook's NOW()."""
    rxu = rxu.dropna(subset=["Purchase Order#"]).reset_index(drop=True)
    calc = calc.dropna(subset=["Purchase Order#"]).reset_index(drop=True)
    assert len(rxu) == len(calc) and (rxu["Purchase Order#"].values == calc["Purchase Order#"].values).all(), \
        "Rxu_Calc is no longer row-aligned with 'Rxu dump'"
    secs = rxu["JS Time"].map(lambda t: pdz.parse_time_seconds(t))
    js = pd.to_datetime(rxu["JS Date"]) + pd.to_timedelta(secs, unit="s")
    diff = calc["Difference"].astype(float)
    lo = (js + pd.to_timedelta(diff, unit="h")).max()
    hi = (js + pd.to_timedelta(diff + 1, unit="h")).min()
    if not lo < hi:
        raise SystemExit("Could not pin NOW(): Rxu_Calc.Difference values are not from a single recalculation.")
    return lo.to_pydatetime(), hi.to_pydatetime()


def read_grid(wb, sheet: str, ref: str):
    c0, r0, c1, r1 = range_boundaries(ref)
    ws = wb[sheet]
    return [list(r) for r in ws.iter_rows(min_row=r0, max_row=r1, min_col=c0, max_col=c1, values_only=True)]


def parse_pivot_grid(grid, pdef, parent_labels: set[str]) -> tuple[dict, dict]:
    """
    Compact-layout pivot -> ({(row path tuple, col label): count}, {"grand": n, "cols": {col: n}}).
    Only LEAF rows are returned (parent rows of a 2-level pivot are subtotals).
    """
    hdr = grid[pdef["firstHeaderRow"]]
    first_col = pdef["firstDataCol"]
    col_labels = [pdz.label(h) for h in hdr[first_col:-1]]
    body = grid[pdef["firstDataRow"]:-1]
    total_row = grid[-1]
    two_level = len(pdef["rowFields"]) == 2

    cells: dict = {}
    parent = None
    for r in body:
        lab = pdz.label(r[0]).strip()
        if two_level and lab in parent_labels:
            parent = lab
            continue
        path = (parent, lab) if two_level else (lab,)
        for c, v in zip(col_labels, r[first_col:-1]):
            if isinstance(v, (int, float)) and v:
                cells[(path, c)] = int(v)
    grand = total_row[-1]
    tot = {"grand": int(grand) if isinstance(grand, (int, float)) else 0,
           "cols": {c: int(v) for c, v in zip(col_labels, total_row[first_col:-1]) if isinstance(v, (int, float)) and v}}
    return cells, tot


def pivot_cells(df: pd.DataFrame, pdef: dict) -> tuple[dict, int]:
    pv = pdz.compute_pivot(df, pdef["rowFields"], pdef["colField"], pdef["valueField"],
                           exclude=pdef["excelHiddenItems"])
    cells = {}
    for r, row in zip(pv["rows"], pv["data"]):
        for c, v in zip(pv["cols"], row):
            if v:
                cells[(tuple(r), c)] = v
    return cells, pv["total"]


def cell_diff(a: dict, b: dict, limit=6) -> list:
    keys = sorted(set(a) | set(b), key=str)
    out = [(k, a.get(k, 0), b.get(k, 0)) for k in keys if a.get(k, 0) != b.get(k, 0)]
    return out if limit is None else out[:limit]


def norm(v):
    if v is None or (isinstance(v, float) and np.isnan(v)):
        return None
    if isinstance(v, np.bool_):
        return bool(v)
    if isinstance(v, np.integer):
        return int(v)
    if isinstance(v, (float, np.floating)) and float(v).is_integer():
        return int(v)
    return v


def _upper_cells(cells: dict) -> dict:
    return {(tuple(p.upper() for p in path), c.upper()): n for (path, c), n in cells.items()}


def compare(sheet_cells: dict, calc_cells: dict):
    """
    Case-insensitive compare. One unknown<->missing caption per axis is treated as a manual rename of a pivot
    item. Returns (ALL differing cells, renames).  `renames` is only meaningful when the diff list is empty:
    a rename is accepted as evidence only if it makes every cell identical.
    """
    s, c = _upper_cells(sheet_cells), _upper_cells(calc_cells)
    renames = []
    for axis in ("col", "row"):
        pick = (lambda k: k[1]) if axis == "col" else (lambda k: k[0][-1])
        s_lab, c_lab = {pick(k) for k in s}, {pick(k) for k in c}
        unknown, missing = s_lab - c_lab, c_lab - s_lab
        if len(unknown) == 1 and len(missing) == 1:
            u, m = next(iter(unknown)), next(iter(missing))
            if axis == "col":
                s = {(k[0], m if k[1] == u else k[1]): v for k, v in s.items()}
            else:
                s = {((*k[0][:-1], m if k[0][-1] == u else k[0][-1]), k[1]): v for k, v in s.items()}
            renames.append(f"{axis} caption {u!r} shown for {m!r}")
    return cell_diff(c, s, limit=None), renames


def scan_earlier_clocks(unresolved, sheet_info, now_ist, nexs_path, rxu_path, status_map_path,
                        hours_back=14, coarse_min=10):
    """Find a clock at which the pipeline reproduces an (un-refreshed) pivot exactly. Evidence-based."""
    nexs, _ = pdz.load_nexs(nexs_path)
    rxu = pdz.load_rxu(rxu_path)
    smap = pdz.load_status_map(status_map_path)
    cache = {}

    def at(clock):
        if clock not in cache:
            calc, _ = pdz.build_rxu_calc(rxu, clock)
            cache[clock], _ = pdz.build_net_dump(nexs, calc, smap, {}, clock, excel_compat=True)
        return cache[clock]

    def dist(pdef, clock):
        sc, st = sheet_info[pdef["id"]]
        cc, tc = pivot_cells(at(clock), pdef)
        d, _ = compare(sc, cc)
        return sum(abs(a - b) for _, a, b in d) + abs(tc - st)

    found = {}
    clocks = [now_ist - timedelta(minutes=m) for m in range(coarse_min, hours_back * 60, coarse_min)]
    for pdef in unresolved:
        if sheet_info[pdef["id"]][1] > len(nexs):          # more rows than the current dump has -> older dump
            continue
        scored = sorted((dist(pdef, c), c) for c in clocks)
        for score, centre in scored[:3]:
            if score > 400:                                # nowhere near: not a clock-drift problem
                break
            exact = [c for c in (centre + timedelta(minutes=m) for m in range(-coarse_min, coarse_min + 1))
                     if dist(pdef, c) == 0]
            if exact:
                sc, _ = sheet_info[pdef["id"]]
                cc, _ = pivot_cells(at(exact[0]), pdef)
                _, ren = compare(sc, cc)
                found[pdef["id"]] = {"from": min(exact), "to": max(exact), "renames": ren}
                break
    return found


# ----------------------------------------------------------------------------- main
def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    xlsx = Path(args[0]) if args else (ROOT / "DelayDump.xlsx")
    if not xlsx.exists() and Path("/mnt/user-data/uploads/DelayDump.xlsx").exists():
        xlsx = Path("/mnt/user-data/uploads/DelayDump.xlsx")
    if not xlsx.exists():
        sys.exit(f"DelayDump.xlsx not found: {xlsx}")
    failures = 0

    print(f"Workbook: {xlsx}")
    wb = openpyxl.load_workbook(xlsx, read_only=True, data_only=True)
    cached_net = sheet_df(wb, "Net_Dump")
    cached_net = cached_net[cached_net["Fitting ID"].map(lambda v: not pdz.is_blank(v))].reset_index(drop=True)
    rxu_sheet, calc_sheet = sheet_df(wb, "Rxu dump"), sheet_df(wb, "Rxu_Calc")

    # ---- 1. pin the clock -------------------------------------------------------------------------
    lo, hi = infer_now(rxu_sheet, calc_sheet)
    now = (lo + timedelta(seconds=30)).replace(microsecond=0)
    print(f"Workbook NOW() is pinned to [{lo:%Y-%m-%d %H:%M:%S}, {hi:%Y-%m-%d %H:%M:%S}) IST -> using {now:%Y-%m-%d %H:%M:%S}\n")
    now_ist = pdz.parse_now(now.isoformat())

    # ---- 0. run the real pipeline on data extracted from the workbook ----------------------------
    tmp_ctx = tempfile.TemporaryDirectory()
    raw = Path(tmp_ctx.name)
    counts = export_raw(xlsx, raw, write_meta=False)
    print(f"Extracted {counts['nexs_rows']} Nexs rows, {counts['rxu_rows']} RxU rows from the workbook")
    status_map = ROOT / "config/rxu_status_map.json"
    raw_nexs, raw_rxu = raw / "nexs_dump.json", raw / "rxu_dump.csv"
    net, payload = pdz.run_pipeline(raw_nexs, raw_rxu, status_map, raw / "none.csv", now_ist, excel_compat=True)
    net_default, payload_default = pdz.run_pipeline(raw_nexs, raw_rxu, status_map, raw / "none.csv", now_ist,
                                                    excel_compat=False)

    # ---- 2. LAYER A: row level ---------------------------------------------------------------------
    print("\n== Layer A: Net_Dump row-level parity (21 columns) ==")
    if len(net) != len(cached_net):
        bad(f"row count {len(net)} != workbook {len(cached_net)}")
        failures += 1
    total_cells, total_bad = 0, 0
    for col in pdz.NET_DUMP_COLUMNS:
        a, b = [norm(x) for x in net[col]], [norm(x) for x in cached_net[col]]
        diffs = [(i, x, y) for i, (x, y) in enumerate(zip(a, b))
                 if not (x == y or (x in (None, "") and y in (None, "")))]
        total_cells += len(a)
        total_bad += len(diffs)
        if diffs:
            bad(f"{col}: {len(diffs)} differing cells, e.g. row {diffs[0][0]}: pipeline={diffs[0][1]!r} excel={diffs[0][2]!r}")
    if total_bad == 0:
        ok(f"{total_cells:,} cells identical to the workbook's Net_Dump")
    else:
        failures += 1

    # default-mode delta (informational)
    dd = Counter()
    for col in pdz.NET_DUMP_COLUMNS:
        a, b = [norm(x) for x in net_default[col]], [norm(x) for x in cached_net[col]]
        n = sum(1 for x, y in zip(a, b) if not (x == y or (x in (None, "") and y in (None, ""))))
        if n:
            dd[col] = n
    note(f"default (non-compat) mode differs from Excel only in: {dict(dd) or 'nothing'}  "
         f"[expected: Time Bucket = tray-making rows with Last Update Since = 0 shown as '>70 Hrs' by Excel (quirk Q1)]")
    expected_q1 = {"Last Update Since", "Time Bucket"}
    if not set(dd) <= expected_q1:
        bad(f"default mode deviates in unexpected columns: {sorted(set(dd) - expected_q1)}")
        failures += 1

    # ---- 3. LAYER B/C: pivots ----------------------------------------------------------------------
    print("\n== Layer B/C: the 8 pivot tables on the 'pivot' sheet ==")
    pdefs = xc.extract_pivots(xlsx)["pivots"]
    sheet_info = {}
    for pdef in pdefs:
        grid = read_grid(wb, pdef["sheet"], pdef["ref"])
        parents = set(cached_net[pdef["rowFields"][0]].map(pdz.label)) if len(pdef["rowFields"]) == 2 else set()
        cells, tot = parse_pivot_grid(grid, pdef, parents)
        sheet_info[pdef["id"]] = ({((k[0][-1],) if len(pdef["rowFields"]) == 1 else k[0], k[1]): v
                                   for k, v in cells.items()}, tot["grand"])

    results = {}                                   # id -> ("pass"|"earlier"|"stale", detail)
    unresolved = []
    for pdef in pdefs:
        sc, st = sheet_info[pdef["id"]]
        cc, tc = pivot_cells(net, pdef)
        d, renames = compare(sc, cc)
        if not d and tc == st:
            results[pdef["id"]] = ("pass", renames)
        else:
            unresolved.append(pdef)

    if unresolved and "--no-scan" not in sys.argv:
        print(f"  {len(unresolved)} pivot(s) differ at the pinned clock; scanning earlier clocks "
              f"(volatile NOW() / un-refreshed pivots) ...")
        found = scan_earlier_clocks(unresolved, sheet_info, now_ist, raw_nexs, raw_rxu, status_map)
        for pid, hit in found.items():
            results[pid] = ("earlier", hit)
        unresolved = [p for p in unresolved if p["id"] not in found]

    for pdef in pdefs:
        pid = pdef["id"]
        tag = (f"pivot {pid:>2} ({pdef['excelName']} @ {pdef['ref']}: "
               f"{' > '.join(pdef['rowFields'])} x {pdef['colField']})")
        sc, st = sheet_info[pid]
        if pid in results and results[pid][0] == "pass":
            extra = f" [captions matched as renames: {results[pid][1]}]" if results[pid][1] else ""
            ok(f"{tag}: {len(sc)} cells, grand total {st:,} identical{extra}")
        elif pid in results:
            hit = results[pid][1]
            ok(f"{tag}: identical when the clock is {hit['from']:%H:%M}-{hit['to']:%H:%M} IST "
               f"({hit['renames'] or 'no renames'}). The workbook's pivot was last refreshed then; "
               f"Net_Dump was recalculated later (pinned NOW {now:%H:%M}) so the sheet is stale by "
               f"~{int((now_ist - hit['to']).total_seconds() // 60)} min.")
        else:
            cells_b, total_b = pivot_cells(cached_net, pdef)
            cc, tc = pivot_cells(net, pdef)
            if not cell_diff(cc, cells_b) and tc == total_b:
                note(f"{tag}: STALE IN WORKBOOK - sheet total {st:,} vs {tc:,} derived from the workbook's own "
                     f"Net_Dump (pipeline == Excel's Net_Dump). The pivot cache holds an older NexS dump; "
                     f"press Refresh in Excel to see current numbers.")
            else:
                bad(f"{tag}: pipeline total {tc:,} vs Excel-Net_Dump total {total_b:,}; "
                    f"e.g. {cell_diff(cc, cells_b)[:3]}")
                failures += 1

    # ---- 4. headline assertions --------------------------------------------------------------------
    print("\n== Headline numbers (pivot 1A / 1B vs pipeline KPIs) ==")
    k = payload["kpis"]
    by_status = Counter(net["Status"])
    by_dept = Counter(net["Department"])
    p1a = next(p for p in pdefs if p["id"] == "1A")
    p1b = next(p for p in pdefs if p["id"] == "1B")
    parse = lambda p: parse_pivot_grid(read_grid(wb, p["sheet"], p["ref"]), p, set())
    cells_a, tot_a = parse(p1a)
    cells_b2, tot_b = parse(p1b)
    row_tot = lambda cells: Counter(k_[0][-1] for k_, v in cells.items() for _ in range(v))

    def check(name, mine, theirs):
        nonlocal failures
        if mine == theirs:
            ok(f"{name}: {mine:,}")
        else:
            bad(f"{name}: pipeline {mine:,} != workbook {theirs:,}")
            failures += 1

    check("Total WIP", k["totalWip"], tot_a["grand"])
    rt = row_tot(cells_a)
    check("Fresh", k["fresh"], rt["Fresh"])
    check("Fail", k["qcFailOnly"], rt["Fail"])
    check("Tray Making (fresh+fail)", k["trayMaking"], rt["Tray Making Fresh"] + rt["Tray Making fail"])
    dept_tot = row_tot(cells_b2)
    for dept, n in sorted(dept_tot.items()):
        check(f"Department '{dept}'", by_dept.get(dept, 0), n)
    extra = set(by_dept) - set(dept_tot)
    if extra:
        bad(f"departments present in pipeline but not in workbook pivot 1B: {sorted(extra)}")
        failures += 1

    print()
    if failures:
        print(f"{RED}{failures} check(s) failed{RESET}")
        return 1
    print(f"{GREEN}ALL CHECKS PASSED{RESET} - process_delays.py reproduces DelayDump.xlsx exactly "
          f"(pivots flagged STALE are stale inside the workbook itself).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
