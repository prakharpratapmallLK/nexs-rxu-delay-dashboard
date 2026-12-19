#!/usr/bin/env python3
"""
process_delays.py - NexS + RxU delay analytics pipeline.

Pandas port of the DelayDump.xlsx logic:

    Rxu dump  --(Rxu_Calc)-->  per-PO station / dwell hours / received-date ageing
    Nexs_Dump --(Net_Dump)-->  Department, Status, Time Bucket, Fresh/Fail Days, ...
    Net_Dump  --(8 pivots)-->  dashboard matrices

Output: web/public/data/dashboard_payload.json  (consumed by the static React app)

Reference clock
---------------
Excel's NOW()/TODAY() are replaced by `run_timestamp` in IST (Asia/Kolkata). Override with
--now for reproducible runs (the seed payload and verify_against_excel.py do this).

Excel quirks (see README "Known quirks in the workbook")
--------------------------------------------------------
Default behaviour is the *correct* behaviour. `--excel-compat` reproduces the workbook
bit-for-bit, including the places where it is wrong:

  Q1  Net_Dump pulls fields with  IF(HLOOKUP(..)=0,"",HLOOKUP(..)).  A genuine value of 0
      becomes "" (text). In Excel text > any number, so `"" <= 2` is FALSE and the bucket
      formulas fall through to ">70 Hrs". Net effect: a Tray-Making order with
      "Last Update Since" = 0 (touched in the last few minutes) is shown as ">70 Hrs".
  Q2  Same mechanism for "Order Aging" = 0 -> ">70 Hrs" (never occurs in practice).
  Q3  Status is "" when Group Effective Status is blank, so the row silently vanishes from
      every pivot. Default mode labels it "Unknown" and raises a data-quality warning.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from collections import Counter, OrderedDict
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable, Optional
from zoneinfo import ZoneInfo

import pandas as pd

IST = ZoneInfo("Asia/Kolkata")
ROOT = Path(__file__).resolve().parents[1]
SCHEMA_VERSION = 1

PDNM_TIME = "Production Done not Marked"          # Net_Dump!M / P value for RxU-unmatched rows
PDNM_FRESH = "Production done not marked"         # Net_Dump!S value (note the lower-case 'd','n','m')
NOT_SYNCED_FAIL = "Not Synced To Rxu"             # Net_Dump!R value
FRESH_ORDER = "Fresh Order"                       # Net_Dump!R for non-Fail rows
FAIL_ORDER = "Fail Order"                         # Net_Dump!S for non-Fresh rows

TIME_BUCKETS = ["0-2Hrs", "3-4Hrs", "5-6Hrs", "7-12 Hrs", "13-24 Hrs", "25-48 Hrs", "49-70 Hrs", ">70 Hrs"]
AGING_BUCKETS = ["0-12 Hrs", "13-24 Hrs", "25-48 Hrs", "49-60 Hrs", "61-70 Hrs", ">70 Hrs"]
STATUS_ORDER = ["Fresh", "Fail", "Tray Making Fresh", "Tray Making fail", "Unknown"]
DEPT_ORDER = [
    "Pending Picking", "Calculation", "Surfacing", "Surfacing Conveyor", "Surfacing Rework",
    "Coating", "Hardcoat Rework", "Fqc Rework", "ARC Coating", "FQC", "Mixing",
    "Tray Making", "Tray Making Fail", "SH done",
]
DAYS_CAP = 13  # dashboard shows 0..12 and "13+"

NEXS_COLUMNS = [
    "Increment ID", "Shipping Package ID", "Current Status", "FR Tag", "Fitting ID", "Order Item ID",
    "Product ID", "Unicom Order Code", "Order Aging", "Last Update Since", "Channel", "Power Type",
    "Lens Type", "Country", "Last Updated At", "Created At", "Item Type", "Barcode", "Tray No",
    "Manifest No", "Blank Pid", "AWB No", "Courier Code", "Group Effective Status", "Invoice Number",
    "Jit Group Status", "Rxu Job Id",
]
RXU_REQUIRED = ["Purchase Order#", "JS", "JS Date", "JS Time", "Date Received"]

# Net_Dump column order (A..U) in the workbook
NET_DUMP_COLUMNS = [
    "Increment ID", "Shipping Package ID", "Current Status", "Lens Type", "Fitting ID", "Order Aging",
    "Last Update Since", "Created At", "Group Effective Status", "Jit Group Status", "Days", "RXU",
    "Time", "Department", "Status", "Time Bucket", "Reassignment Pendancy", "Fail Days", "Fresh Days",
    "hourly bucket of days", "data",
]


# --------------------------------------------------------------------------- helpers: parsing
def is_blank(v: Any) -> bool:
    if v is None:
        return True
    if isinstance(v, float) and math.isnan(v):
        return True
    try:
        if v is pd.NaT or (not isinstance(v, (str, bytes)) and pd.isna(v)):
            return True
    except (TypeError, ValueError):
        pass
    return isinstance(v, str) and v.strip() == ""


def to_float(v: Any) -> Optional[float]:
    if is_blank(v):
        return None
    try:
        return float(str(v).strip().replace(",", "")) if isinstance(v, str) else float(v)
    except (TypeError, ValueError):
        return None


def norm_key(v: Any) -> Optional[Any]:
    """Join key for Fitting ID / Purchase Order#: int when numeric (strips '.0', spaces), else str."""
    if is_blank(v):
        return None
    if isinstance(v, bool):
        return None
    if isinstance(v, (int,)):
        return int(v)
    if isinstance(v, float):
        return int(v) if v == int(v) else v
    s = str(v).strip()
    if re.fullmatch(r"-?\d+(\.0+)?", s):
        return int(float(s)) if "." in s else int(s)
    return s.upper()


_EXCEL_EPOCH = date(1899, 12, 30)


def parse_date(v: Any) -> Optional[date]:
    """
    Robust date parser for the mixed formats seen in RxU exports:
      datetime/Timestamp/date, Excel serial numbers, 'YYYY-MM-DD[ T]hh:mm', 'DD/MM/YYYY',
      'MM-DD-YYYY' (the workbook's TEXT(x,"MM-DD-YYYY")) with a DD-MM-YYYY fallback when day>12.
    """
    if is_blank(v):
        return None
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return _EXCEL_EPOCH + timedelta(days=int(v)) if 20000 < v < 80000 else None
    s = str(v).strip()
    if re.fullmatch(r"\d{5}(\.\d+)?", s):
        return _EXCEL_EPOCH + timedelta(days=int(float(s)))
    s = re.split(r"[ T]", s, maxsplit=1)[0]
    m = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", s)
    if m:
        return _safe_date(int(m[1]), int(m[2]), int(m[3]))
    m = re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{4})", s)          # DD/MM/YYYY (Indian export style)
    if m:
        return _safe_date(int(m[3]), int(m[2]), int(m[1])) or _safe_date(int(m[3]), int(m[1]), int(m[2]))
    m = re.fullmatch(r"(\d{1,2})[-.](\d{1,2})[-.](\d{4})", s)    # MM-DD-YYYY, fallback DD-MM-YYYY
    if m:
        return _safe_date(int(m[3]), int(m[1]), int(m[2])) or _safe_date(int(m[3]), int(m[2]), int(m[1]))
    return None


def _safe_date(y: int, m: int, d: int) -> Optional[date]:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def parse_time_seconds(v: Any) -> int:
    """JS Time -> seconds since midnight. Blank => 0 (workbook: IF(D2="","00:00:00",...))."""
    if is_blank(v):
        return 0
    if isinstance(v, datetime):
        return v.hour * 3600 + v.minute * 60 + v.second
    if isinstance(v, time):
        return v.hour * 3600 + v.minute * 60 + v.second
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        frac = float(v) % 1.0
        return int(round(frac * 86400)) % 86400
    s = str(v).strip()
    m = re.fullmatch(r"(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*([AaPp][Mm])?", s)
    if m:
        h, mi, sec = int(m[1]), int(m[2]), int(m[3] or 0)
        if m[4]:
            h = h % 12 + (12 if m[4].lower() == "pm" else 0)
        return (h * 3600 + mi * 60 + sec) % 86400
    f = to_float(s)
    return parse_time_seconds(f) if f is not None else 0


def label(v: Any) -> str:
    """Canonical text label for pivot axes ('' for blank, ints without '.0')."""
    if is_blank(v):
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, float) and v == int(v):
        return str(int(v))
    return str(v)


def upper_eq(a: Any, b: str) -> bool:
    """Excel '=' on text is case-insensitive."""
    return isinstance(a, str) and a.strip().upper() == b.upper()


# --------------------------------------------------------------------------- loaders
def load_nexs(path: Path) -> tuple[list[dict], dict]:
    """Returns (records, envelope-meta). Accepts {"records":[...]} or a bare list (extension JSON export)."""
    if not path.exists():
        return [], {}
    raw = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        return raw, {}
    meta = {k: v for k, v in raw.items() if k != "records"}
    return list(raw.get("records", [])), meta


def load_rxu(path: Path) -> pd.DataFrame:
    """RxU dump from CSV (preferred) or XLSX. Everything is read as text; parsing happens later."""
    if not path.exists() or path.stat().st_size == 0:
        return pd.DataFrame(columns=RXU_REQUIRED)
    if path.suffix.lower() in (".xlsx", ".xlsm"):
        df = pd.read_excel(path, dtype=object)
    else:
        df = pd.read_csv(path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    df.columns = [str(c).strip() for c in df.columns]
    return df


def load_status_map(path: Path) -> dict[str, str]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    m = raw.get("map", raw)
    return {str(k).strip().upper(): str(v) for k, v in m.items()}


def load_reassignment(path: Path) -> dict[Any, str]:
    """Shipping Code -> Approval. First occurrence wins (VLOOKUP). Missing file => empty."""
    if not path.exists() or path.stat().st_size == 0:
        return {}
    df = pd.read_csv(path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    df.columns = [str(c).strip() for c in df.columns]
    if "Shipping Code" not in df.columns or "Approval" not in df.columns:
        return {}
    out: dict[Any, str] = {}
    for code, appr in zip(df["Shipping Code"], df["Approval"]):
        k = norm_key(code)
        if k is not None and k not in out:
            out[k] = appr.strip() or "Not Raised"
    return out


# --------------------------------------------------------------------------- Rxu_Calc
def build_rxu_calc(rxu: pd.DataFrame, now: datetime) -> tuple[dict[Any, dict], dict]:
    """
    Port of the 'Rxu_Calc' sheet. One entry per Purchase Order# (first row wins, like VLOOKUP).
      js          station code (column B)
      time_hours  INT((NOW - (JS Date + JS Time)) * 24)            (column G 'Difference')
      days        TODAY() - Date Received                          (column J 'fail days')
    """
    stats = Counter()
    calc: dict[Any, dict] = {}
    now_naive = now.replace(tzinfo=None)
    run_date = now_naive.date()
    for po, js, jsd, jst, rec in zip(
        rxu.get("Purchase Order#", []), rxu.get("JS", []), rxu.get("JS Date", []),
        rxu.get("JS Time", []), rxu.get("Date Received", []),
    ):
        key = norm_key(po)
        if key is None:
            stats["rows_without_po"] += 1
            continue
        if key in calc:
            stats["duplicate_po_ignored"] += 1
            continue
        js_str = "" if is_blank(js) else str(js).strip()
        d = parse_date(jsd)
        if d is None:
            stats["unparseable_js_date"] += 1
            hours = None
        else:
            js_dt = datetime.combine(d, time()) + timedelta(seconds=parse_time_seconds(jst))
            hours = math.floor((now_naive - js_dt).total_seconds() / 3600)
        rd = parse_date(rec)
        if rd is None:
            stats["unparseable_date_received"] += 1
        calc[key] = {
            "js": js_str,
            "time_hours": hours,
            "days": None if rd is None else (run_date - rd).days,
        }
        stats["rxu_rows_used"] += 1
    return calc, dict(stats)


# --------------------------------------------------------------------------- Net_Dump
def bucket_station(h: Optional[float]) -> str:
    """<= boundaries exactly as in the workbook: 2,4,6,12,24,48,70."""
    for limit, name in zip((2, 4, 6, 12, 24, 48, 70), TIME_BUCKETS):
        if h <= limit:
            return name
    return TIME_BUCKETS[-1]


def bucket_aging(h: float) -> str:
    for limit, name in zip((12, 24, 48, 60, 70), AGING_BUCKETS):
        if h <= limit:
            return name
    return AGING_BUCKETS[-1]


def created_date(created_at: Any, basis: str) -> Optional[date]:
    if is_blank(created_at):
        return None
    s = str(created_at).strip()
    if basis == "ist":
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(IST).date()
        except ValueError:
            pass
    # 'excel' basis: the workbook takes the literal date part before the 'T' (i.e. the UTC date)
    return parse_date(s.split("T", 1)[0])


def build_net_dump(
    nexs: list[dict],
    calc: dict[Any, dict],
    status_map: dict[str, str],
    reassign: dict[Any, str],
    now: datetime,
    excel_compat: bool = False,
    created_at_basis: str = "excel",
) -> tuple[pd.DataFrame, dict]:
    """Port of the 'Net_Dump' sheet - one output row per Nexs_Dump row that has a Fitting ID."""
    run_date = now.date()
    stats = Counter()
    unmapped: Counter = Counter()
    out: list[list] = []

    for rec in nexs:
        fid = norm_key(rec.get("Fitting ID"))
        if fid is None:
            stats["rows_without_fitting_id"] += 1
            continue

        order_aging = to_float(rec.get("Order Aging"))
        lus = to_float(rec.get("Last Update Since"))
        ges = rec.get("Group Effective Status")
        jgs = rec.get("Jit Group Status")
        jgs_s = "" if is_blank(jgs) else str(jgs).strip()
        ges_s = "" if is_blank(ges) else str(ges).strip()
        created = rec.get("Created At")

        # Q1/Q2: IF(HLOOKUP(..)=0,"",..) turns a numeric 0 into "" (text)
        lus_cell = "" if (excel_compat and lus == 0) else lus
        aging_cell = "" if (excel_compat and order_aging == 0) else order_aging

        cd = created_date(created, created_at_basis)
        days = None if cd is None else (run_date - cd).days

        # RXU station (K) and its Rxu_Calc row
        c = calc.get(fid)
        rxu = c["js"] if c and c["js"] else "SH"                       # IFNA(VLOOKUP(..),"SH")
        time_val: Any = PDNM_TIME if c is None or c["time_hours"] is None else c["time_hours"]
        rxu_days = None if c is None else c["days"]

        is_tray = upper_eq(jgs_s, "TRAY MAKING")
        is_tray_fail = upper_eq(jgs_s, "QC_FAIL:::TRAY MAKING")

        # Department
        if is_tray:
            dept = "Tray Making"
        elif is_tray_fail:
            dept = "Tray Making Fail"
        else:
            dept = status_map.get(rxu.strip().upper())
            if dept is None:
                dept = f"Unmapped ({rxu})"
                unmapped[rxu] += 1

        # Status
        if ges_s == "" and excel_compat:
            status = ""                                                 # Q3
        elif is_tray:
            status = "Tray Making Fresh"
        elif is_tray_fail:
            status = "Tray Making fail"
        elif ges_s == "":
            status = "Unknown"
            stats["status_unknown"] += 1
        elif ges_s.upper().startswith("QC FAIL"):
            status = "Fail"
        else:
            status = "Fresh"

        # Time Bucket
        if status == "" and excel_compat:
            tb = ""
        elif is_tray or is_tray_fail:
            if lus_cell is None or lus_cell == "":                      # Q1 (or field missing)
                tb = TIME_BUCKETS[-1]
                stats["tray_without_last_update"] += 1
            else:
                tb = bucket_station(lus_cell)
        elif time_val == PDNM_TIME:
            tb = PDNM_TIME
        else:
            tb = bucket_station(time_val)

        # Reassignment / Fail Days / Fresh Days / aging bucket
        ship = norm_key(rec.get("Shipping Package ID"))
        reassignment = reassign.get(ship, "Not Raised") if ship is not None else ""
        if status == "Fail":
            fail_days: Any = NOT_SYNCED_FAIL if rxu_days is None else rxu_days
        else:
            fail_days = FRESH_ORDER
        if status == "Fresh":
            fresh_days: Any = PDNM_FRESH if rxu_days is None else rxu_days
        else:
            fresh_days = FAIL_ORDER
        if order_aging is None:
            agb = ""
        elif aging_cell == "":                                          # Q2
            agb = AGING_BUCKETS[-1]
        else:
            agb = bucket_aging(aging_cell)

        out.append([
            norm_key(rec.get("Increment ID")), rec.get("Shipping Package ID"), rec.get("Current Status"),
            rec.get("Lens Type"), fid, aging_cell if aging_cell != "" else None,
            lus_cell if lus_cell != "" else None, created, ges_s, jgs_s, days, rxu, time_val, dept, status, tb,
            reassignment, fail_days, fresh_days, agb, fresh_days == days if days is not None else None,
        ])
        stats["rows"] += 1
        stats["rxu_matched" if c else "rxu_unmatched"] += 1

    df = pd.DataFrame(out, columns=NET_DUMP_COLUMNS)
    return df, {**dict(stats), "unmapped_stations": dict(unmapped)}


# --------------------------------------------------------------------------- pivots
def _cap(v: Any, cap: Optional[int]) -> Any:
    if cap is not None and isinstance(v, (int, float)) and not isinstance(v, bool) and v >= cap:
        return f"{cap}+"
    return v


def apply_scope(df: pd.DataFrame, include: Optional[dict] = None, exclude: Optional[dict] = None) -> pd.DataFrame:
    """Filter by label membership. `exclude` mirrors an Excel pivot's hidden items / page filters."""
    mask = pd.Series(True, index=df.index, dtype=bool)
    for fld, vals in (include or {}).items():
        allowed = {str(x) for x in vals}
        mask &= df[fld].map(label).isin(allowed).astype(bool)
    for fld, vals in (exclude or {}).items():
        banned = {str(x) for x in vals}
        mask &= ~df[fld].map(label).isin(banned).astype(bool)
    return df[mask]


def _sort_key(field: str, lab: str):
    if field in ("Days", "Fail Days", "Fresh Days"):
        m = re.fullmatch(r"(\d+)\+?", lab)
        return (0, int(m[1]), lab) if m else (1, 0, lab)
    order = {
        "Department": DEPT_ORDER, "Status": STATUS_ORDER, "Time Bucket": TIME_BUCKETS + [PDNM_TIME],
        "hourly bucket of days": AGING_BUCKETS,
    }.get(field)
    if order and lab in order:
        return (0, order.index(lab), lab)
    return (1, 0, lab)


def compute_pivot(
    df: pd.DataFrame,
    row_fields: list[str],
    col_field: str,
    value_field: str = "Fitting ID",
    include: Optional[dict] = None,
    exclude: Optional[dict] = None,
    caps: Optional[dict] = None,
) -> dict:
    """
    Count pivot (Excel 'Count of <value_field>'): non-blank value_field per (row path, col label).
    Returns {"rowFields","colField","rows":[[...]],"cols":[...],"data":[[...]],"rowTotals","colTotals","total"}.
    """
    caps = caps or {}
    d = apply_scope(df, include, exclude)
    d = d[~d[value_field].map(is_blank).astype(bool)]
    cell: Counter = Counter()
    for rvals, cval in zip(zip(*[d[f].map(lambda v, f=f: label(_cap(v, caps.get(f)))) for f in row_fields]),
                           d[col_field].map(lambda v: label(_cap(v, caps.get(col_field))))):
        cell[(rvals, cval)] += 1
    rows = sorted({r for r, _ in cell}, key=lambda r: tuple(_sort_key(f, x) for f, x in zip(row_fields, r)))
    cols = sorted({c for _, c in cell}, key=lambda c: _sort_key(col_field, c))
    data = [[cell.get((r, c), 0) for c in cols] for r in rows]
    return {
        "rowFields": row_fields, "colField": col_field,
        "rows": [list(r) for r in rows], "cols": cols, "data": data,
        "rowTotals": [sum(r) for r in data],
        "colTotals": [sum(data[i][j] for i in range(len(rows))) for j in range(len(cols))],
        "total": sum(cell.values()),
    }


# Dashboard views. These definitions are shipped inside the payload and are the single source of truth
# for the React app (web/src/lib/pivot.ts re-computes them with the global filters applied).
VIEW_DEFS = [
    {"id": "1A", "view": 1, "title": "Order health x Customer Ageing",
     "subtitle": "Status by days since the order was created", "rowFields": ["Status"], "colField": "Days",
     "valueField": "Fitting ID", "include": {}, "exclude": {}, "caps": {"Days": DAYS_CAP}},
    {"id": "1B", "view": 1, "title": "Department x Customer Ageing",
     "subtitle": "Where the WIP sits and how old it is (bottlenecks past Day 2 are highlighted)",
     "rowFields": ["Department"], "colField": "Days", "valueField": "Fitting ID",
     "include": {}, "exclude": {}, "caps": {"Days": DAYS_CAP}, "heat": "ageing"},
    {"id": "2", "view": 2, "title": "Department x Station dwell time",
     "subtitle": "Hours since the last RxU station scan - active lab departments only",
     "rowFields": ["Department"], "colField": "Time Bucket", "valueField": "Fitting ID",
     "include": {}, "exclude": {"Department": ["SH done"], "Time Bucket": [PDNM_TIME]}, "caps": {},
     "heat": "dwell"},
    {"id": "3", "view": 3, "title": "QC-Fail: Customer Ageing x Fail Days",
     "subtitle": "Fail orders - days since the job was received in RxU", "rowFields": ["Days"],
     "colField": "Fail Days", "valueField": "Fitting ID", "include": {"Status": ["Fail"]}, "exclude": {},
     "caps": {"Days": DAYS_CAP, "Fail Days": DAYS_CAP}},
    {"id": "4", "view": 3, "title": "Fresh synced to lab: Customer Ageing x Fresh Days",
     "subtitle": "Fresh orders - days since the job was received in RxU", "rowFields": ["Days"],
     "colField": "Fresh Days", "valueField": "Fitting ID", "include": {"Status": ["Fresh"]}, "exclude": {},
     "caps": {"Days": DAYS_CAP, "Fresh Days": DAYS_CAP}},
    {"id": "5", "view": 4, "title": "Fresh WIP: Department x Fresh Days",
     "subtitle": "Fresh orders by department and days since RxU receipt",
     "rowFields": ["Department"], "colField": "Fresh Days", "valueField": "Fitting ID",
     "include": {"Status": ["Fresh"]}, "exclude": {}, "caps": {"Fresh Days": DAYS_CAP}},
    {"id": "6", "view": 5, "title": "Total order ageing x Fresh Days",
     "subtitle": "Order Aging bucket (hours since order creation) by days since RxU receipt",
     "rowFields": ["Fresh Days"], "colField": "hourly bucket of days", "valueField": "Fitting ID",
     "include": {"Status": ["Fresh"]}, "exclude": {}, "caps": {"Fresh Days": DAYS_CAP}, "heat": "aging_hours"},
    {"id": "7", "view": 5, "title": "Time Bucket / Status x Customer Ageing",
     "subtitle": "Shipping packages by stage delay, order health and days since creation",
     "rowFields": ["Time Bucket", "Status"], "colField": "Days", "valueField": "Shipping Package ID",
     "include": {}, "exclude": {}, "caps": {"Days": DAYS_CAP}},
]


# --------------------------------------------------------------------------- payload
def kpis_from(df: pd.DataFrame) -> dict:
    n = len(df)
    st = df["Status"]
    tray = st.isin(["Tray Making Fresh", "Tray Making fail"])
    pdnm = (df["Time Bucket"] == PDNM_TIME).astype(bool)
    dwell24 = df["Time Bucket"].isin(["25-48 Hrs", "49-70 Hrs", ">70 Hrs"])
    age2 = df["Days"].map(lambda d: d is not None and not pd.isna(d) and d > 2).astype(bool)
    return {
        "totalWip": int(n),
        "fresh": int((st == "Fresh").sum()),
        "qcFailBacklog": int(st.isin(["Fail", "Tray Making fail"]).sum()),
        "qcFailOnly": int((st == "Fail").sum()),
        "trayMaking": int(tray.sum()),
        "productionDoneNotMarked": int(pdnm.sum()),
        "criticalDelays": int((dwell24 | age2).sum()),
        "criticalDwellOver24h": int(dwell24.sum()),
        "customerAgeingOver2Days": int(age2.sum()),
        "unknownStatus": int((st == "Unknown").sum()),
    }


def row_payload(df: pd.DataFrame) -> tuple[list[str], list[list]]:
    cols = [
        ("fittingId", "Fitting ID"), ("shippingPackageId", "Shipping Package ID"),
        ("incrementId", "Increment ID"), ("currentStatus", "Current Status"), ("lensType", "Lens Type"),
        ("orderAging", "Order Aging"), ("lastUpdateSince", "Last Update Since"), ("createdAt", "Created At"),
        ("groupEffectiveStatus", "Group Effective Status"), ("jitGroupStatus", "Jit Group Status"),
        ("days", "Days"), ("rxu", "RXU"), ("time", "Time"), ("department", "Department"), ("status", "Status"),
        ("timeBucket", "Time Bucket"), ("reassignment", "Reassignment Pendancy"), ("failDays", "Fail Days"),
        ("freshDays", "Fresh Days"), ("agingBucket", "hourly bucket of days"),
    ]

    def clean(v):
        if v is None or (isinstance(v, float) and math.isnan(v)):
            return None
        if hasattr(v, "item"):                      # numpy scalar -> python scalar
            v = v.item()
        if isinstance(v, float) and v.is_integer():
            return int(v)
        return v

    rows = []
    for rec in df[[c for _, c in cols]].itertuples(index=False, name=None):
        rows.append([clean(v) for v in rec])
    return [k for k, _ in cols], rows


def _iso(dt: Optional[datetime]) -> Optional[str]:
    return None if dt is None else dt.isoformat(timespec="seconds")


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    except json.JSONDecodeError:
        return {}


def build_payload(
    net: pd.DataFrame, now: datetime, nexs_meta: dict, nexs_env: dict, rxu_meta: dict,
    stats: dict, rxu_stats: dict, args_info: dict,
) -> dict:
    warnings: list[dict] = []

    def warn(code: str, level: str, msg: str):
        warnings.append({"code": code, "level": level, "message": msg})

    ns = nexs_meta.get("status", "unknown")
    if ns == "auth_expired":
        warn("nexs_auth_expired", "error",
             nexs_meta.get("error") or "NexS session cookie expired. Update NEXS_COOKIE or upload a NexS dump manually.")
    elif ns == "error":
        warn("nexs_fetch_error", "error", nexs_meta.get("error") or "Last NexS API fetch failed.")
    bad = [b for b in nexs_meta.get("buckets", []) if b.get("error") or b.get("capped") or b.get("short")]
    if bad:
        why = lambda b: "capped" if b.get("capped") else (b.get("error") or "fewer rows than the server total")
        warn("nexs_bucket_incomplete", "warn",
             "Incomplete NexS buckets: " + ", ".join(f"{b['label']} ({why(b)})" for b in bad))
    if args_info["rxuRows"] == 0:
        warn("rxu_missing", "error", "No RxU dump loaded - every order shows as 'SH done / Production Done not Marked'. Upload an RxU dump.")
    elif stats.get("rows", 0):
        unmatched = stats.get("rxu_unmatched", 0) / stats["rows"]
        if unmatched > 0.35:
            warn("rxu_low_match", "warn", f"{unmatched:.0%} of NexS rows have no RxU match - is the RxU dump stale or from the wrong plant?")
    if stats.get("unmapped_stations"):
        warn("unmapped_stations", "warn",
             "RxU stations missing from config/rxu_status_map.json: " + ", ".join(sorted(stats["unmapped_stations"])))
    if stats.get("status_unknown"):
        warn("status_unknown", "warn", f"{stats['status_unknown']} orders have no Group Effective Status (shown as Status = Unknown).")
    if rxu_stats.get("unparseable_js_date"):
        warn("rxu_bad_dates", "warn", f"{rxu_stats['unparseable_js_date']} RxU rows have an unreadable JS Date.")

    columns, rows = row_payload(net)
    dims = {
        "days": sorted({int(d) for d in net["Days"].dropna()}),
        "departments": [d for d in DEPT_ORDER if d in set(net["Department"])] +
                       sorted(set(net["Department"]) - set(DEPT_ORDER)),
        "statuses": [s for s in STATUS_ORDER if s in set(net["Status"])],
        "jitGroupStatuses": sorted(set(net["Jit Group Status"])),
        "timeBuckets": TIME_BUCKETS + [PDNM_TIME],
        "agingBuckets": AGING_BUCKETS,
    }
    pivots = {}
    for v in VIEW_DEFS:
        pivots[v["id"]] = compute_pivot(net, v["rowFields"], v["colField"], v["valueField"],
                                        v["include"], v["exclude"], v["caps"])

    nexs_fetched = nexs_env.get("fetchedAt")
    return {
        "schemaVersion": SCHEMA_VERSION,
        "meta": {
            "runTimestampIst": _iso(now),
            "runDate": now.date().isoformat(),
            "builtAtUtc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "excelCompat": args_info["excelCompat"],
            "createdAtBasis": args_info["createdAtBasis"],
            "rowCount": int(len(net)),
            "daysCap": DAYS_CAP,
            "thresholds": {"nexsGreenHours": args_info["greenHours"], "nexsAmberHours": args_info["amberHours"],
                           "rxuGreenHours": args_info["rxuGreenHours"], "rxuAmberHours": args_info["rxuAmberHours"]},
        },
        "freshness": {
            "nexs": {
                "status": ns,
                "source": nexs_meta.get("source") or nexs_env.get("source"),
                "lastSuccessAt": nexs_meta.get("lastSuccessAt") or nexs_fetched,
                "lastAttemptAt": nexs_meta.get("lastAttemptAt"),
                "reportAsOn": nexs_meta.get("reportAsOn") or nexs_env.get("reportAsOn"),
                "facilityCode": nexs_meta.get("facilityCode") or nexs_env.get("facilityCode"),
                "rows": nexs_meta.get("rows", int(len(net))),
                "error": nexs_meta.get("error"),
                "buckets": nexs_meta.get("buckets", []),
            },
            "rxu": {
                "uploadedAt": rxu_meta.get("uploadedAt"),
                "fileName": rxu_meta.get("fileName"),
                "rows": args_info["rxuRows"],
                "uniquePurchaseOrders": rxu_stats.get("rxu_rows_used", 0),
                "duplicatesIgnored": rxu_stats.get("duplicate_po_ignored", 0),
            },
        },
        "warnings": warnings,
        "kpis": kpis_from(net),
        "dimensions": dims,
        "viewDefs": VIEW_DEFS,
        "pivots": pivots,
        "columns": columns,
        "rows": rows,
        "diagnostics": {
            "rxuMatched": stats.get("rxu_matched", 0), "rxuUnmatched": stats.get("rxu_unmatched", 0),
            "unmappedStations": stats.get("unmapped_stations", {}),
            "rxu": rxu_stats,
        },
    }


# --------------------------------------------------------------------------- orchestration
def run_pipeline(
    nexs_path: Path, rxu_path: Path, status_map_path: Path, reassignment_path: Path,
    now: datetime, excel_compat: bool = False, created_at_basis: str = "excel",
    nexs_meta_path: Optional[Path] = None, rxu_meta_path: Optional[Path] = None,
) -> tuple[pd.DataFrame, dict]:
    nexs, nexs_env = load_nexs(nexs_path)
    rxu = load_rxu(rxu_path)
    missing = [c for c in RXU_REQUIRED if len(rxu) and c not in rxu.columns]
    if missing:
        raise SystemExit(f"RxU dump is missing required column(s): {missing}")
    calc, rxu_stats = build_rxu_calc(rxu, now)
    net, stats = build_net_dump(nexs, calc, load_status_map(status_map_path), load_reassignment(reassignment_path),
                                now, excel_compat, created_at_basis)
    nexs_meta = read_json(nexs_meta_path) if nexs_meta_path else {}
    rxu_meta = read_json(rxu_meta_path) if rxu_meta_path else {}
    args_info = {
        "excelCompat": excel_compat, "createdAtBasis": created_at_basis, "rxuRows": int(len(rxu)),
        "greenHours": float(os.environ.get("NEXS_GREEN_HOURS", 4)), "amberHours": float(os.environ.get("NEXS_AMBER_HOURS", 8)),
        "rxuGreenHours": float(os.environ.get("RXU_GREEN_HOURS", 4)), "rxuAmberHours": float(os.environ.get("RXU_AMBER_HOURS", 8)),
    }
    payload = build_payload(net, now, nexs_meta, nexs_env, rxu_meta, stats, rxu_stats, args_info)
    return net, payload


def parse_now(s: Optional[str]) -> datetime:
    if not s:
        return datetime.now(IST)
    dt = datetime.fromisoformat(s)
    return dt.replace(tzinfo=IST) if dt.tzinfo is None else dt.astimezone(IST)


def main(argv: Optional[Iterable[str]] = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--nexs", type=Path, default=ROOT / "data/raw/nexs_dump.json")
    p.add_argument("--rxu", type=Path, default=ROOT / "data/raw/rxu_dump.csv")
    p.add_argument("--status-map", type=Path, default=ROOT / "config/rxu_status_map.json")
    p.add_argument("--reassignment", type=Path, default=ROOT / "data/raw/reassignment_data.csv")
    p.add_argument("--nexs-meta", type=Path, default=ROOT / "data/raw/nexs_meta.json")
    p.add_argument("--rxu-meta", type=Path, default=ROOT / "data/raw/rxu_meta.json")
    p.add_argument("--out", type=Path, default=ROOT / "web/public/data/dashboard_payload.json")
    p.add_argument("--now", help="ISO timestamp for the reference clock (IST assumed if naive). Default: now.")
    p.add_argument("--excel-compat", action="store_true", help="Reproduce workbook quirks Q1-Q3 exactly.")
    p.add_argument("--created-at-basis", choices=["excel", "ist"], default=os.environ.get("CREATED_AT_BASIS", "excel"),
                   help="'excel' = UTC date part of Created At (workbook behaviour); 'ist' = convert to IST first.")
    a = p.parse_args(list(argv) if argv is not None else None)

    now = parse_now(a.now)
    net, payload = run_pipeline(a.nexs, a.rxu, a.status_map, a.reassignment, now, a.excel_compat,
                                a.created_at_basis, a.nexs_meta, a.rxu_meta)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")

    k = payload["kpis"]
    print(f"[process_delays] now(IST)={now:%Y-%m-%d %H:%M:%S}  rows={payload['meta']['rowCount']}  "
          f"WIP={k['totalWip']} fresh={k['fresh']} fail={k['qcFailOnly']} tray={k['trayMaking']} "
          f"pdnm={k['productionDoneNotMarked']}  warnings={len(payload['warnings'])}  "
          f"-> {a.out} ({a.out.stat().st_size / 1e6:.2f} MB)")
    for w in payload["warnings"]:
        print(f"  [{w['level']}] {w['code']}: {w['message']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
