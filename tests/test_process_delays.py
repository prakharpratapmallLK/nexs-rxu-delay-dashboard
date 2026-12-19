"""Tests for scripts/process_delays.py:  python -m unittest discover -s tests -v"""
import json
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import process_delays as p  # noqa: E402

NOW = p.parse_now("2026-12-17T10:26:30")
SMAP = ROOT / "config/rxu_status_map.json"


def write(tmp: Path, nexs, rxu_csv: str, meta=None):
    (tmp / "n.json").write_text(json.dumps({"records": nexs}))
    (tmp / "r.csv").write_text(rxu_csv)
    if meta is not None:
        (tmp / "m.json").write_text(json.dumps(meta))
    return tmp / "n.json", tmp / "r.csv", (tmp / "m.json" if meta is not None else None)


def rec(fid, ges="Synced", jgs="LENS LAB", lus=5.0, aging=30.0, created="2026-12-16T07:00:00.000+00:00"):
    return {"Fitting ID": fid, "Shipping Package ID": f"S{fid}", "Increment ID": fid, "Group Effective Status": ges,
            "Jit Group Status": jgs, "Last Update Since": lus, "Order Aging": aging, "Created At": created, "Lens Type": "x"}


RXU = "Purchase Order#,JS,JS Date,JS Time,Date Received\n"


class ParseTests(unittest.TestCase):
    def test_dates(self):
        d = date(2026, 12, 17)
        for v in ["2026-12-17", "17/12/2026", "12-17-2026", "17-12-2026", "2026-12-17T08:00:00", "2026-12-17 08:00", 46373, "46373"]:
            self.assertEqual(p.parse_date(v), d, v)
        self.assertEqual(p.parse_date("03/04/2026"), date(2026, 4, 3))      # DD/MM/YYYY wins for '/'
        self.assertIsNone(p.parse_date("garbage"))
        self.assertIsNone(p.parse_date(""))

    def test_times(self):
        for v, s in [("13:05:09", 47109), ("09:30", 34200), ("", 0), (None, 0), (0.002777777777777778, 240), ("1:05 PM", 47100)]:
            self.assertEqual(p.parse_time_seconds(v), s, v)

    def test_keys(self):
        self.assertEqual(p.norm_key("1011935328.0"), 1011935328)
        self.assertEqual(p.norm_key(" 12 "), 12)
        self.assertEqual(p.norm_key(1.0), 1)
        self.assertIsNone(p.norm_key(""))

    def test_buckets_use_le_boundaries(self):
        self.assertEqual([p.bucket_station(x) for x in (0, 2, 2.01, 4, 6, 12, 24, 48, 70, 70.5)],
                         ["0-2Hrs", "0-2Hrs", "3-4Hrs", "3-4Hrs", "5-6Hrs", "7-12 Hrs", "13-24 Hrs", "25-48 Hrs", "49-70 Hrs", ">70 Hrs"])
        self.assertEqual([p.bucket_aging(x) for x in (12, 12.1, 24, 48, 60, 70, 71)],
                         ["0-12 Hrs", "13-24 Hrs", "13-24 Hrs", "25-48 Hrs", "49-60 Hrs", "61-70 Hrs", ">70 Hrs"])


class PipelineTests(unittest.TestCase):
    def run_p(self, nexs, rxu, meta=None, compat=False):
        tmp = Path(tempfile.mkdtemp())
        n, r, m = write(tmp, nexs, rxu, meta)
        return p.run_pipeline(n, r, SMAP, tmp / "none.csv", NOW, compat, "excel", m)

    def test_join_and_classification(self):
        rxu = RXU + "1,HCI,2026-12-17,08:26:00,2026-12-16\n1,ARO,2026-12-17,09:00:00,2026-12-16\n2,SH,2026-12-14,10:00:00,2026-12-10\n"
        net, pay = self.run_p([rec(1), rec(2, ges="QC Fail:::JIT Processing"), rec(3), rec(4, jgs="TRAY MAKING", lus=0),
                               rec(5, jgs="QC_FAIL:::TRAY MAKING", lus=30), rec(6, ges="")], rxu)
        r = net.set_index("Fitting ID")
        self.assertEqual((r.loc[1, "RXU"], r.loc[1, "Time"], r.loc[1, "Department"]), ("HCI", 2, "Coating"))   # first PO row wins
        self.assertEqual((r.loc[1, "Time Bucket"], r.loc[1, "Fresh Days"], r.loc[1, "Fail Days"]), ("0-2Hrs", 1, "Fresh Order"))
        self.assertEqual((r.loc[2, "Status"], r.loc[2, "Department"], r.loc[2, "Fail Days"], r.loc[2, "Fresh Days"]), ("Fail", "SH done", 7, "Fail Order"))
        self.assertEqual((r.loc[3, "RXU"], r.loc[3, "Time"], r.loc[3, "Time Bucket"], r.loc[3, "Fresh Days"]),
                         ("SH", p.PDNM_TIME, p.PDNM_TIME, "Production done not marked"))
        self.assertEqual((r.loc[4, "Status"], r.loc[4, "Department"], r.loc[4, "Time Bucket"]), ("Tray Making Fresh", "Tray Making", "0-2Hrs"))
        self.assertEqual((r.loc[5, "Status"], r.loc[5, "Department"], r.loc[5, "Time Bucket"]), ("Tray Making fail", "Tray Making Fail", "25-48 Hrs"))
        self.assertEqual(r.loc[6, "Status"], "Unknown")
        self.assertEqual(pay["kpis"]["unknownStatus"], 1)
        self.assertTrue(any(w["code"] == "status_unknown" for w in pay["warnings"]))

    def test_excel_compat_reproduces_zero_quirk(self):
        rows = [rec(4, jgs="TRAY MAKING", lus=0), rec(6, ges="")]
        d, _ = self.run_p(rows, RXU)
        c, _ = self.run_p(rows, RXU, compat=True)
        self.assertEqual(d.set_index("Fitting ID").loc[4, "Time Bucket"], "0-2Hrs")
        self.assertEqual(c.set_index("Fitting ID").loc[4, "Time Bucket"], ">70 Hrs")      # Q1
        self.assertEqual(c.set_index("Fitting ID").loc[6, "Status"], "")                   # Q3

    def test_manual_upload_strings_equal_typed_values(self):
        seed = json.loads((ROOT / "data/raw/nexs_dump.json").read_text())["records"][:400]
        as_text = [{k: (None if v is None else str(v)) for k, v in r.items()} for r in seed]       # CSV/XLSX-style
        rxu = (ROOT / "data/raw/rxu_dump.csv").read_text()
        a, _ = self.run_p(seed, rxu)
        b, _ = self.run_p(as_text, rxu)
        for col in ["Department", "Status", "Time Bucket", "Days", "RXU", "Time", "Fresh Days", "Fail Days", "hourly bucket of days"]:
            self.assertEqual([str(x) for x in a[col]], [str(x) for x in b[col]], col)

    def test_warnings(self):
        _, pay = self.run_p([rec(1)], "", {"status": "auth_expired", "error": "cookie expired", "lastSuccessAt": "2026-12-17T01:00:00Z"})
        codes = {w["code"]: w["level"] for w in pay["warnings"]}
        self.assertEqual(codes.get("nexs_auth_expired"), "error")
        self.assertEqual(codes.get("rxu_missing"), "error")
        self.assertEqual(pay["freshness"]["nexs"]["lastSuccessAt"], "2026-12-17T01:00:00Z")

    def test_unmapped_station_is_reported_not_crashed(self):
        net, pay = self.run_p([rec(1)], RXU + "1,ZZZ9,2026-12-17,08:00:00,2026-12-16\n")
        self.assertEqual(net.iloc[0]["Department"], "Unmapped (ZZZ9)")
        self.assertIn("ZZZ9", pay["diagnostics"]["unmappedStations"])

    def test_empty_nexs_dump_does_not_crash(self):
        net, pay = self.run_p([], RXU)
        self.assertEqual((len(net), pay["kpis"]["totalWip"], pay["kpis"]["criticalDelays"]), (0, 0, 0))

    def test_missing_required_rxu_column_is_a_clear_error(self):
        with self.assertRaises(SystemExit):
            self.run_p([rec(1)], "Purchase Order#,JS\n1,HCI\n")


if __name__ == "__main__":
    unittest.main()
