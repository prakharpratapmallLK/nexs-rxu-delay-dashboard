#!/usr/bin/env python3
"""
fetch_nexs_api.py - headless Python port of the `nexs-jit-dumper` Chrome extension
(client.js, buckets.js, fetchAll.js, runner.js, schema.js).

Pulls the 8 in-scope JIT monitor buckets (frTag "LENS LAB") from the NexS Web Portal and writes

    data/raw/nexs_dump.json   {"source","fetchedAt","reportAsOn","facilityCode","records":[...]}
    data/raw/nexs_meta.json   sync status / per-bucket counts / errors  (read by the dashboard)

Environment (GitHub Actions secrets)
    NEXS_COOKIE            raw `Cookie` header from an authenticated app.nexs.lenskart.com session   (required)
    NEXS_FACILITY_CODE     e.g. NXS1  (JSON quotes such as "\"NXS1\"" are stripped)                   (required)
    NEXS_WORKSTATION_ID    optional, default ""  (legitimately empty on /monitor)
    NEXS_PAGE_SIZE         optional, default 500

Failure policy
    * /v1/user/authme -> 401/403  : session expired.  nexs_dump.json is NOT touched, nexs_meta.json gets
                                    status "auth_expired", exit code 0 so the pipeline still runs on cached data.
    * any bucket incomplete       : the dump is NOT overwritten (a partial dump would silently shrink WIP);
                                    meta.status = "partial"/"error" with per-bucket detail, exit code 0.
    * only a fully successful pull replaces nexs_dump.json.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

import requests

ROOT = Path(__file__).resolve().parents[1]

ORIGIN = "https://app.nexs.lenskart.com"
AUTHME_URL = f"{ORIGIN}/v1/user/authme"
HOME_URL = f"{ORIGIN}/nexs/analytics/monitoring/jit/home"
DETAIL_URL = f"{ORIGIN}/nexs/analytics/monitoring/jit/detail"

MAX_PAGES = 100
RETRIES = 3
CONCURRENCY = 3
REQUEST_TIMEOUT = 60

DEFAULT_MONITOR_PANEL_FILTERS = {
    "binaryFilter": {},
    "singleSelectFilters": {"errorType": ""},
    "monitorPanelRangeFilters": {
        "ageingSinceCreated": {"startValue": 0, "endValue": "-1"},
        "ageingSinceLastUpdate": {"startValue": 0, "endValue": "-1"},
        "date": {"startValue": "", "endValue": ""},
    },
    "multiSelectFilters": {"pickingPriority": [], "qcStatus": [], "itemType": [], "orderChannel": []},
}

ROW_FIELDS = [
    "Increment ID", "Shipping Package ID", "Current Status", "FR Tag", "Fitting ID", "Order Item ID",
    "Product ID", "Unicom Order Code", "Order Aging", "Last Update Since", "Channel", "Power Type",
    "Lens Type", "Country", "Last Updated At", "Created At", "Item Type", "Barcode", "Tray No",
    "Manifest No", "Blank Pid", "AWB No", "Courier Code", "Group Effective Status", "Invoice Number",
    "Jit Group Status", "Rxu Job Id",
]


@dataclass(frozen=True)
class Bucket:
    id: str
    label: str
    frTag: str
    status: str   # case- and space-sensitive - must match the server exactly


# Status strings are copied verbatim from buckets.js (note "Un Classified" with a space and the ':::' joiners).
DEFAULT_BUCKETS = [
    Bucket("blank-picking", "Blank Picking", "LENS LAB", "BLANK PICKING"),
    Bucket("lens-lab", "Lens Lab", "LENS LAB", "LENS LAB"),
    Bucket("tray-making", "Tray Making", "LENS LAB", "TRAY MAKING"),
    Bucket("unclassified", "Unclassified", "LENS LAB", "Un Classified"),
    Bucket("qc-fail", "QC Fail", "LENS LAB", "QC_FAIL"),
    Bucket("qc-fail-blank-picking", "QC Fail - Blank Picking", "LENS LAB", "QC_FAIL:::BLANK PICKING"),
    Bucket("qc-fail-lens-lab", "QC Fail - Lens Lab", "LENS LAB", "QC_FAIL:::LENS LAB"),
    Bucket("qc-fail-tray-making", "QC Fail - Tray Making", "LENS LAB", "QC_FAIL:::TRAY MAKING"),
]


class ApiError(Exception):
    def __init__(self, message: str, status: Optional[int] = None, meta: Any = None):
        super().__init__(message)
        self.status = status
        self.meta = meta


class AuthExpired(Exception):
    pass


# --------------------------------------------------------------------------- request building
def build_monitor_panel_filters() -> dict:
    return json.loads(json.dumps(DEFAULT_MONITOR_PANEL_FILTERS))       # deep copy


def build_home_body() -> dict:
    return {"category": "JIT_ORDERS", "version": "v3", "monitorPanelFilters": build_monitor_panel_filters()}


def build_detail_body(page: int, page_size: int, bucket: Bucket) -> dict:
    return {
        "page": page,
        "pageSize": page_size,
        "globalSearch": "",
        "category": "JIT_ORDERS",
        "status": bucket.status,
        "frTag": bucket.frTag,
        "version": "v3",
        "monitorPanelFilters": build_monitor_panel_filters(),
    }


def format_date_time(now: Optional[datetime] = None) -> str:
    """The server expects UTC 'YYYY-MM-DD HH:MM:SS' - never local time."""
    return (now or datetime.now(timezone.utc)).astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def parse_stored_value(raw: Optional[str]) -> str:
    """localStorage values are JSON encoded ('\"NXS1\"'); strip quotes like client.js parseStoredValue."""
    if raw is None:
        return ""
    raw = raw.strip()
    try:
        v = json.loads(raw)
        return "" if v is None else str(v)
    except json.JSONDecodeError:
        return re.sub(r'^"+|"+$', "", raw)


def home_headers(cookie: str) -> dict:
    return {"Accept": "application/json, text/plain, */*", "Content-Type": "application/json", "Cookie": cookie}


def detail_headers(cookie: str, facility: str, workstation: str) -> dict:
    """Rebuilt for EVERY page request and EVERY retry so `date-time` is the actual send time."""
    return {
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json",
        "Cookie": cookie,
        "facility-code": facility,
        "source-domain": ORIGIN,
        "date-time": format_date_time(),
        "workstation-id": workstation or "",
    }


_SUCCESS = re.compile(r"^LK_200(_|$)")


def is_success_meta(meta: Any) -> bool:
    code = meta.get("code") if isinstance(meta, dict) else None
    return isinstance(code, str) and bool(_SUCCESS.match(code))


def post_json(
    session: requests.Session, url: str, body: dict, *, headers_factory: Callable[[], dict],
    retries: int = RETRIES, sleep: Callable[[float], None] = time.sleep,
) -> dict:
    """POST with HTTP-200 + meta.code ^LK_200(_|$) validation; 3 attempts, backoff 0.5s, 1.0s."""
    last: Optional[Exception] = None
    for attempt in range(1, retries + 1):
        try:
            res = session.post(url, headers=headers_factory(), data=json.dumps(body), timeout=REQUEST_TIMEOUT)
            if res.status_code in (401, 403):
                raise AuthExpired(f"HTTP {res.status_code}")
            if res.status_code != 200:
                raise ApiError(f"HTTP {res.status_code} {res.reason}", status=res.status_code)
            js = res.json()
            if not is_success_meta(js.get("meta")):
                raise ApiError((js.get("meta") or {}).get("message") or "API returned a non-success meta.code",
                               meta=js.get("meta"))
            return js
        except AuthExpired:
            raise                                          # retrying a dead session only hammers the server
        except (requests.RequestException, ValueError, ApiError) as err:
            last = err
            if attempt >= retries:
                break
            sleep(2 ** (attempt - 1) * 0.5)
    assert last is not None
    raise last


# --------------------------------------------------------------------------- auth / home / detail
def check_auth(session: requests.Session, cookie: str) -> bool:
    """False only for 401/403. A network hiccup is not evidence of being logged out (same as isLoggedIn())."""
    try:
        res = session.get(AUTHME_URL, headers={"Cookie": cookie, "Accept": "application/json, text/plain, */*"},
                          timeout=REQUEST_TIMEOUT)
        return res.status_code not in (401, 403)
    except requests.RequestException:
        return True


def fetch_home_counts(session: requests.Session, cookie: str) -> dict:
    """Best-effort metadata: reportAsOn + per-bucket counts keyed by (frTag, status). Never raises."""
    try:
        js = post_json(session, HOME_URL, build_home_body(), headers_factory=lambda: home_headers(cookie))
    except Exception:
        return {"reportAsOn": None, "counts": {}}
    data = js.get("data") or {}
    standard = (data.get("standard") or {}).get("JIT_ORDERS") or []
    by_tag = {row.get("Fr Tag"): row for row in standard if isinstance(row, dict)}
    counts = {}
    for b in DEFAULT_BUCKETS:
        v = (by_tag.get(b.frTag) or {}).get(b.status)
        counts[b.id] = v if isinstance(v, (int, float)) else None
    return {"reportAsOn": data.get("reportAsOn"), "counts": counts}


def dedupe_key(row: dict) -> str:
    return f"{row.get('Order Item ID')}|{row.get('Shipping Package ID')}"


def fetch_bucket(session: requests.Session, bucket: Bucket, cookie: str, facility: str, workstation: str,
                 page_size: int, sleep: Callable[[float], None] = time.sleep) -> dict:
    """Paginate one bucket: page 0,1,2.. until empty page or unique rows >= max(total); dedupe on
    'Order Item ID|Shipping Package ID' because the live dataset drifts between page fetches."""
    rows_by_key: dict[str, dict] = {}
    max_total = 0
    pages = 0
    capped = False
    raw_fetched = 0
    for page in range(MAX_PAGES):
        body = build_detail_body(page, page_size, bucket)
        js = post_json(session, DETAIL_URL, body,
                       headers_factory=lambda: detail_headers(cookie, facility, workstation), sleep=sleep)
        data_obj = js.get("data") or {}
        total = data_obj.get("total", 0) or 0
        data = data_obj.get("data", []) or []
        max_total = max(max_total, total)
        raw_fetched += len(data)
        for row in data:
            rows_by_key[dedupe_key(row)] = row
        pages = page + 1
        if len(data) == 0 or len(rows_by_key) >= max_total:
            break
        if page == MAX_PAGES - 1:
            capped = True
    return {"rows": list(rows_by_key.values()), "total": max_total, "pages": pages, "capped": capped,
            "fetched": raw_fetched, "unique": len(rows_by_key)}


def to_export_records(rows: list[dict], bucket: Bucket, fetched_at: str, report_as_on: Optional[str]) -> list[dict]:
    """Canonical 27 ROW_FIELDS (in order) + the 6 derived fields appended by runner.js."""
    out = []
    for row in rows:
        rec = {f: row.get(f) for f in ROW_FIELDS}
        for k, v in row.items():                 # keep any extra server fields (e.g. 'CX DO Type') after the canon
            if k not in rec:
                rec[k] = v
        rec.update({
            "_bucket": bucket.label, "_status": bucket.status, "_frTag": bucket.frTag,
            "_qcFail": bucket.status.startswith("QC_FAIL"), "_fetchedAt": fetched_at, "_reportAsOn": report_as_on,
        })
        out.append(rec)
    return out


# --------------------------------------------------------------------------- orchestration
def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    except json.JSONDecodeError:
        return {}


def write_json(path: Path, obj: Any, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, separators=(",", ":") if compact else None, indent=None if compact else 2,
                              ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)                                                   # atomic: never leave a half-written dump


def run(cookie: str, facility: str, workstation: str, page_size: int, out_dir: Path,
        session_factory: Callable[[], requests.Session] = requests.Session,
        sleep: Callable[[float], None] = time.sleep) -> int:
    session = session_factory()
    meta_path, dump_path = out_dir / "nexs_meta.json", out_dir / "nexs_dump.json"
    prev = read_json(meta_path)
    attempt_at = iso_now()
    base = {"source": "api", "lastAttemptAt": attempt_at, "facilityCode": facility}

    def save_meta(**kw):
        meta = {
            **base,
            "lastSuccessAt": prev.get("lastSuccessAt"), "reportAsOn": prev.get("reportAsOn"),
            "rows": prev.get("rows"), "buckets": prev.get("buckets", []), "error": None, **kw,
        }
        write_json(meta_path, meta)

    if not cookie or not facility:
        save_meta(status="error", error="NEXS_COOKIE and NEXS_FACILITY_CODE secrets are required for the API fetch.")
        print("[fetch_nexs] missing NEXS_COOKIE / NEXS_FACILITY_CODE - keeping cached dump")
        return 0

    # 1) session check - never overwrite the cached dump when the cookie is dead
    if not check_auth(session, cookie):
        save_meta(status="auth_expired",
                  error="NexS session cookie expired (401/403). Update NEXS_COOKIE secret or upload NexS dump manually.")
        print("[fetch_nexs] AUTH EXPIRED - cached nexs_dump.json left untouched")
        return 0

    # 2) /home is best-effort context
    home = fetch_home_counts(session, cookie)
    report_as_on = home["reportAsOn"]
    fetched_at = iso_now()

    # 3) pull the 8 buckets, 3 at a time
    results: dict[str, dict] = {}

    def work(b: Bucket):
        try:
            r = fetch_bucket(session_factory(), b, cookie, facility, workstation, page_size, sleep)  # 1 session/worker
            return b, r, None
        except AuthExpired:
            return b, None, "auth_expired"
        except Exception as err:                                        # noqa: BLE001 - recorded per bucket
            return b, None, str(err) or err.__class__.__name__

    with ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
        for b, r, err in pool.map(work, DEFAULT_BUCKETS):
            results[b.id] = {"bucket": b, "result": r, "error": err}
            tag = f"{r['unique']}/{r['total']} rows, {r['pages']} page(s)" if r else f"ERROR {err}"
            print(f"[fetch_nexs] {b.label:<26} {tag}")

    if any(v["error"] == "auth_expired" for v in results.values()):
        save_meta(status="auth_expired",
                  error="NexS session cookie expired mid-run (401/403). Update NEXS_COOKIE secret or upload NexS dump manually.")
        print("[fetch_nexs] AUTH EXPIRED mid-run - cached nexs_dump.json left untouched")
        return 0

    bucket_meta = []
    records: list[dict] = []
    incomplete = False
    for b in DEFAULT_BUCKETS:
        v = results[b.id]
        r = v["result"]
        entry = {"id": b.id, "label": b.label, "status": b.status, "homeCount": home["counts"].get(b.id),
                 "total": r["total"] if r else None, "unique": r["unique"] if r else 0,
                 "fetched": r["fetched"] if r else 0, "pages": r["pages"] if r else 0,
                 "capped": bool(r and r["capped"]), "short": False, "error": v["error"]}
        if r:
            records.extend(to_export_records(r["rows"], b, fetched_at, report_as_on))
            # The live dataset drifts between page fetches, so a few rows fewer than `total` is normal. Flag
            # (amber on the dashboard) but do not block the update; only errors / hitting MAX_PAGES block it.
            entry["short"] = r["unique"] < r["total"] - max(2, int(0.002 * r["total"]))
        if entry["error"] or entry["capped"]:
            incomplete = True
        bucket_meta.append(entry)

    if incomplete:
        # A partial dump would silently shrink WIP on the dashboard - keep the last good one.
        save_meta(status="partial" if records else "error", buckets=bucket_meta,
                  error="One or more NexS buckets failed or were incomplete; cached nexs_dump.json kept. See bucket details.")
        print("[fetch_nexs] INCOMPLETE - cached nexs_dump.json left untouched")
        return 0

    write_json(dump_path, {"source": "api", "fetchedAt": fetched_at, "reportAsOn": report_as_on,
                           "facilityCode": facility, "records": records}, compact=True)
    write_json(meta_path, {**base, "status": "ok", "lastSuccessAt": fetched_at, "reportAsOn": report_as_on,
                           "rows": len({(r.get("Fitting ID"), r.get("Shipping Package ID"), r.get("Order Item ID")) for r in records}),
                           "recordsWritten": len(records), "buckets": bucket_meta, "error": None})
    print(f"[fetch_nexs] OK - {len(records)} records written to {dump_path}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out-dir", type=Path, default=ROOT / "data/raw")
    ap.add_argument("--page-size", type=int, default=int(os.environ.get("NEXS_PAGE_SIZE", 500)))
    a = ap.parse_args(argv)
    return run(
        cookie=os.environ.get("NEXS_COOKIE", "").strip(),
        facility=parse_stored_value(os.environ.get("NEXS_FACILITY_CODE")),
        workstation=parse_stored_value(os.environ.get("NEXS_WORKSTATION_ID")),
        page_size=a.page_size, out_dir=a.out_dir,
    )


if __name__ == "__main__":
    sys.exit(main())
