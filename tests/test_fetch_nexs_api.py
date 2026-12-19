"""Offline tests for scripts/fetch_nexs_api.py (no network): python -m unittest discover -s tests -v"""
import json
import re
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import fetch_nexs_api as f  # noqa: E402


class FakeResponse:
    def __init__(self, status=200, payload=None, reason="OK"):
        self.status_code, self._payload, self.reason = status, payload, reason

    def json(self):
        return self._payload


def ok(data, total):
    return FakeResponse(200, {"meta": {"code": "LK_200_OK"}, "data": {"total": total, "data": data}})


def make_rows(bucket_label, n, start=0):
    return [{"Order Item ID": 1000 + start + i, "Shipping Package ID": f"S{start + i}", "Fitting ID": 5000 + start + i,
             "Order Aging": 1.5, "Last Update Since": 0, "Jit Group Status": bucket_label} for i in range(n)]


class FakeServer:
    """Stands in for requests.Session. One shared state object, a fresh session facade per call."""

    def __init__(self, totals=None, page_size=500, auth_status=200, fail=None, drift=False, delay=0.0):
        self.totals = totals or {}
        self.auth_status = auth_status
        self.fail = fail or {}              # status -> callable(attempt)->FakeResponse | None
        self.drift = drift
        self.delay = delay
        self.lock = threading.Lock()
        self.detail_calls = []              # (status, page, headers)
        self.attempts = {}
        self.in_flight = 0
        self.max_in_flight = 0
        self.home_calls = 0

    def session(self):
        return self

    def get(self, url, headers=None, timeout=None):
        assert url == f.AUTHME_URL
        return FakeResponse(self.auth_status)

    def post(self, url, headers=None, data=None, timeout=None):
        body = json.loads(data)
        if url == f.HOME_URL:
            self.home_calls += 1
            return FakeResponse(200, {"meta": {"code": "LK_200_OK"}, "data": {
                "reportAsOn": "2026-12-19 10:00:00",
                "standard": {"JIT_ORDERS": [{"Fr Tag": "LENS LAB", **{k: v for k, v in self.totals.items()}}]}}})
        assert url == f.DETAIL_URL
        status, page, size = body["status"], body["page"], body["pageSize"]
        with self.lock:
            self.in_flight += 1
            self.max_in_flight = max(self.max_in_flight, self.in_flight)
            self.detail_calls.append((status, page, dict(headers)))
            key = (status, page)
            self.attempts[key] = self.attempts.get(key, 0) + 1
            attempt = self.attempts[key]
        try:
            time.sleep(self.delay)
            if status in self.fail:
                r = self.fail[status](attempt)
                if r is not None:
                    return r
            total = self.totals.get(status, 0)
            lo = page * size
            n = max(0, min(size, total - lo))
            start = lo - (1 if (self.drift and page > 0) else 0)       # overlap one row => must be de-duplicated
            rows = make_rows(status, n + (1 if (self.drift and page > 0 and n) else 0), start=start + hash(status) % 1000 * 10000)
            return ok(rows, total)
        finally:
            with self.lock:
                self.in_flight -= 1


class FetchTests(unittest.TestCase):
    def run_fetch(self, server, out=None, cookie="a=b", facility="NXS1", page_size=500):
        out = out or Path(tempfile.mkdtemp())
        f.run(cookie, facility, "", page_size, out, session_factory=server.session, sleep=lambda s: server.__dict__.setdefault("sleeps", []).append(s))
        return out

    # --- spec checks --------------------------------------------------------------------------------------
    def test_buckets_are_the_eight_exact_status_strings(self):
        self.assertEqual([b.status for b in f.DEFAULT_BUCKETS], [
            "BLANK PICKING", "LENS LAB", "TRAY MAKING", "Un Classified", "QC_FAIL",
            "QC_FAIL:::BLANK PICKING", "QC_FAIL:::LENS LAB", "QC_FAIL:::TRAY MAKING"])
        self.assertTrue(all(b.frTag == "LENS LAB" for b in f.DEFAULT_BUCKETS))

    def test_success_meta_regex(self):
        for code, expected in [("LK_200", True), ("LK_200_OK", True), ("LK_4200_X", False), ("XLK_200", False), ("LK_2000", False), (None, False)]:
            self.assertEqual(f.is_success_meta({"code": code}), expected, code)

    def test_date_time_is_utc_format(self):
        self.assertRegex(f.format_date_time(), r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$")
        from datetime import datetime, timezone, timedelta
        ist = timezone(timedelta(hours=5, minutes=30))
        self.assertEqual(f.format_date_time(datetime(2026, 12, 19, 15, 30, 0, tzinfo=ist)), "2026-12-19 10:00:00")

    def test_parse_stored_value_strips_json_quotes(self):
        self.assertEqual(f.parse_stored_value('"NXS1"'), "NXS1")
        self.assertEqual(f.parse_stored_value("NXS1"), "NXS1")
        self.assertEqual(f.parse_stored_value(None), "")

    def test_request_bodies(self):
        b = f.build_detail_body(3, 500, f.DEFAULT_BUCKETS[4])
        self.assertEqual((b["page"], b["pageSize"], b["status"], b["frTag"], b["version"], b["category"]),
                         (3, 500, "QC_FAIL", "LENS LAB", "v3", "JIT_ORDERS"))
        self.assertEqual(b["monitorPanelFilters"], f.DEFAULT_MONITOR_PANEL_FILTERS)
        self.assertIsNot(b["monitorPanelFilters"], f.DEFAULT_MONITOR_PANEL_FILTERS)

    # --- behaviour ----------------------------------------------------------------------------------------
    def test_happy_path_paginates_dedupes_and_writes(self):
        totals = {"BLANK PICKING": 1200, "LENS LAB": 700, "TRAY MAKING": 28, "Un Classified": 0, "QC_FAIL": 6,
                  "QC_FAIL:::BLANK PICKING": 11, "QC_FAIL:::LENS LAB": 501, "QC_FAIL:::TRAY MAKING": 3}
        srv = FakeServer(totals, drift=True)
        out = self.run_fetch(srv)
        meta = json.loads((out / "nexs_meta.json").read_text())
        dump = json.loads((out / "nexs_dump.json").read_text())
        self.assertEqual(meta["status"], "ok")
        self.assertEqual(meta["reportAsOn"], "2026-12-19 10:00:00")
        self.assertEqual(len(dump["records"]), sum(totals.values()))         # overlapping drift rows de-duplicated
        rec = dump["records"][0]
        self.assertEqual(list(rec)[:27], f.ROW_FIELDS)                        # canonical 27 fields first, in order
        self.assertEqual([k for k in rec if k.startswith("_")],
                         ["_bucket", "_status", "_frTag", "_qcFail", "_fetchedAt", "_reportAsOn"])
        qc = [r for r in dump["records"] if r["_status"] == "QC_FAIL:::LENS LAB"]
        self.assertTrue(all(r["_qcFail"] for r in qc))
        self.assertFalse(any(r["_qcFail"] for r in dump["records"] if r["_status"] == "LENS LAB"))
        pages = {(s, p) for s, p, _ in srv.detail_calls}
        self.assertIn(("BLANK PICKING", 2), pages)                           # 1200 rows / 500 => pages 0,1,2

    def test_detail_headers_are_complete_and_regenerated_per_request(self):
        srv = FakeServer({"BLANK PICKING": 1200})
        stamps = iter(f"2026-12-19 10:00:{i:02d}" for i in range(60))
        orig = f.format_date_time
        f.format_date_time = lambda now=None: next(stamps)
        try:
            self.run_fetch(srv, cookie="sess=abc", facility="NXS1")
        finally:
            f.format_date_time = orig
        hdrs = [h for _, _, h in srv.detail_calls]
        self.assertGreaterEqual(len(hdrs), 8)
        for h in hdrs:
            self.assertEqual(h["Cookie"], "sess=abc")
            self.assertEqual(h["facility-code"], "NXS1")
            self.assertEqual(h["source-domain"], "https://app.nexs.lenskart.com")
            self.assertEqual(h["workstation-id"], "")
        self.assertEqual(len({h["date-time"] for h in hdrs}), len(hdrs))     # a fresh stamp for every single request

    def test_retry_regenerates_headers_and_backs_off(self):
        srv = FakeServer({"LENS LAB": 5}, fail={"LENS LAB": lambda a: FakeResponse(200, {"meta": {"code": "LK_4200_BAD"}}) if a < 3 else None})
        stamps = iter(f"2026-12-19 11:00:{i:02d}" for i in range(60))
        orig = f.format_date_time
        f.format_date_time = lambda now=None: next(stamps)
        try:
            out = self.run_fetch(srv)
        finally:
            f.format_date_time = orig
        lens = [h["date-time"] for s, p, h in srv.detail_calls if s == "LENS LAB"]
        self.assertEqual(len(lens), 3)                                       # 2 failures + 1 success
        self.assertEqual(len(set(lens)), 3)                                  # header rebuilt on every retry
        self.assertEqual(srv.sleeps[:2], [0.5, 1.0])                         # 2**(attempt-1) * 0.5
        self.assertEqual(json.loads((out / "nexs_meta.json").read_text())["status"], "ok")

    def test_concurrency_is_capped_at_three(self):
        srv = FakeServer({b.status: 3 for b in f.DEFAULT_BUCKETS}, delay=0.05)
        self.run_fetch(srv)
        self.assertEqual(srv.max_in_flight, 3)

    def test_auth_expired_at_authme_keeps_cached_dump(self):
        out = Path(tempfile.mkdtemp())
        (out / "nexs_dump.json").write_text('{"records":[{"Fitting ID":1}]}')
        (out / "nexs_meta.json").write_text(json.dumps({"status": "ok", "lastSuccessAt": "2026-12-19T04:00:00Z", "rows": 1}))
        for status in (401, 403):
            srv = FakeServer({"LENS LAB": 5}, auth_status=status)
            self.run_fetch(srv, out=out)
            self.assertEqual(json.loads((out / "nexs_dump.json").read_text()), {"records": [{"Fitting ID": 1}]})
            meta = json.loads((out / "nexs_meta.json").read_text())
            self.assertEqual(meta["status"], "auth_expired")
            self.assertIn("expired", meta["error"])
            self.assertEqual(meta["lastSuccessAt"], "2026-12-19T04:00:00Z")   # last good sync time is preserved
            self.assertEqual(srv.detail_calls, [])                            # we did not even try /detail

    def test_auth_expired_mid_run_keeps_cached_dump(self):
        out = Path(tempfile.mkdtemp())
        (out / "nexs_dump.json").write_text('{"records":[]}')
        srv = FakeServer({"LENS LAB": 5, "TRAY MAKING": 2}, fail={"TRAY MAKING": lambda a: FakeResponse(403, None, "Forbidden")})
        self.run_fetch(srv, out=out)
        self.assertEqual((out / "nexs_dump.json").read_text(), '{"records":[]}')
        self.assertEqual(json.loads((out / "nexs_meta.json").read_text())["status"], "auth_expired")

    def test_failed_bucket_never_replaces_dump_with_partial_data(self):
        out = Path(tempfile.mkdtemp())
        (out / "nexs_dump.json").write_text('{"records":[{"Fitting ID":7}]}')
        srv = FakeServer({"LENS LAB": 5, "QC_FAIL": 2}, fail={"QC_FAIL": lambda a: FakeResponse(500, None, "Server Error")})
        self.run_fetch(srv, out=out)
        self.assertEqual(json.loads((out / "nexs_dump.json").read_text()), {"records": [{"Fitting ID": 7}]})
        meta = json.loads((out / "nexs_meta.json").read_text())
        self.assertEqual(meta["status"], "partial")
        bad = [b for b in meta["buckets"] if b["error"]]
        self.assertEqual([b["id"] for b in bad], ["qc-fail"])

    def test_missing_secrets_is_a_clean_noop(self):
        out = Path(tempfile.mkdtemp())
        f.run("", "", "", 500, out, session_factory=FakeServer().session)
        self.assertEqual(json.loads((out / "nexs_meta.json").read_text())["status"], "error")
        self.assertFalse((out / "nexs_dump.json").exists())


if __name__ == "__main__":
    unittest.main()
