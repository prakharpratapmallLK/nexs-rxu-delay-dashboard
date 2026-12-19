#!/usr/bin/env python3
"""
One-shot helper: seed data/raw/* from the 'Nexs_Dump' and 'Rxu dump' sheets of DelayDump.xlsx so the
repository ships with a working dataset (and the dashboard renders before the first live sync).

Data minimisation: only the columns the pipeline needs are written for RxU (no customer / patient names).
Usage:  python scripts/seed_from_excel.py [path/to/DelayDump.xlsx]
"""
from __future__ import annotations

import csv
import json
import sys
from datetime import date, datetime, time, timezone
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).parent))
from process_delays import NEXS_COLUMNS, norm_key, is_blank  # noqa: E402


def export_raw(xlsx: Path, raw_dir: Path, write_meta: bool = True) -> dict:
    """Extract Nexs_Dump -> nexs_dump.json and 'Rxu dump' -> rxu_dump.csv into raw_dir."""
    wb = openpyxl.load_workbook(xlsx, read_only=True, data_only=True)
    raw_dir.mkdir(parents=True, exist_ok=True)

    # ---- Nexs_Dump -> data/raw/nexs_dump.json
    ws = wb["Nexs_Dump"]
    it = ws.iter_rows(values_only=True)
    header = [h for h in next(it)]
    idx = {h: i for i, h in enumerate(header) if h}
    records = []
    for row in it:
        if is_blank(row[idx["Fitting ID"]]):
            continue
        rec = {}
        for col in NEXS_COLUMNS:
            v = row[idx[col]] if col in idx else None
            if isinstance(v, float) and v.is_integer() and col not in ("Order Aging", "Last Update Since"):
                v = int(v)
            if isinstance(v, (datetime, date)):
                v = v.isoformat()
            rec[col] = None if v == "" else v
        records.append(rec)
    envelope = {
        "source": "seed:DelayDump.xlsx!Nexs_Dump",
        "fetchedAt": None,
        "reportAsOn": None,
        "facilityCode": None,
        "records": records,
    }
    (raw_dir / "nexs_dump.json").write_text(json.dumps(envelope, separators=(",", ":")), encoding="utf-8")
    print(f"nexs_dump.json: {len(records)} records")

    # ---- Rxu dump -> data/raw/rxu_dump.csv  (minimal columns, ISO dates)
    ws = wb["Rxu dump"]
    it = ws.iter_rows(values_only=True)
    header = [h for h in next(it)]
    idx = {h: i for i, h in enumerate(header) if h}
    out_cols = ["Purchase Order#", "JS", "JS Date", "JS Time", "Date Received", "Job Station Desc"]
    n = 0
    with open(raw_dir / "rxu_dump.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(out_cols)
        for row in it:
            po = norm_key(row[idx["Purchase Order#"]])
            if po is None:
                continue
            def fmt(v):
                if isinstance(v, datetime):
                    return v.date().isoformat()
                if isinstance(v, date):
                    return v.isoformat()
                if isinstance(v, time):
                    return v.strftime("%H:%M:%S")
                return "" if v is None else str(v)
            w.writerow([po] + [fmt(row[idx[c]]) for c in out_cols[1:]])
            n += 1
    print(f"rxu_dump.csv: {n} rows")

    if not write_meta:
        return {"nexs_rows": len(records), "rxu_rows": n}

    # ---- seed metadata
    (raw_dir / "nexs_meta.json").write_text(json.dumps({
        "status": "seed",
        "source": "seed:DelayDump.xlsx",
        "lastAttemptAt": None, "lastSuccessAt": None, "reportAsOn": None, "facilityCode": None,
        "rows": len(records), "buckets": [], "error": None,
        "note": "Seeded from DelayDump.xlsx. The first live sync (cron / 'Sync NexS API Now') replaces this.",
    }, indent=2), encoding="utf-8")
    (raw_dir / "rxu_meta.json").write_text(json.dumps({
        "uploadedAt": None, "fileName": "DelayDump.xlsx (seed)", "rows": n,
    }, indent=2), encoding="utf-8")
    (raw_dir / "reassignment_data.csv").write_text(
        "Increment ID,Shipping Code,JIT / Non-JIT,Frame PID,Left Lens PID,Right Lens PID,Ageing,Reason,"
        "Request Raised By User,Approval,Request Date & Time,JIRA NO.\n", encoding="utf-8")
    return {"nexs_rows": len(records), "rxu_rows": n}


def main():
    xlsx = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/mnt/user-data/uploads/DelayDump.xlsx")
    export_raw(xlsx, ROOT / "data/raw")


if __name__ == "__main__":
    main()
