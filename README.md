# NexS & RxU Delay Monitoring Dashboard

Static dashboard (GitHub Pages) + GitHub Actions pipeline that joins the **NexS JIT monitor dump** (API, 3×/shift)
with the **RxU dump** (operator upload, 3×/shift) and reproduces the logic of `DelayDump.xlsx`
(`Rxu_Calc`, `Net_Dump`, 8 pivots). No database, no server.

```
RxU CSV/XLSX ──(browser upload, PAT)──► data/raw/rxu_dump.csv ─┐
NexS API ─(cron / "Sync now")─► data/raw/nexs_dump.json ───────┼─► scripts/process_delays.py ─► web/public/data/dashboard_payload.json ─► React build ─► GitHub Pages
NexS manual upload (cookie expired fallback) ──────────────────┘
```

## 1. First-time setup (≈15 min)

1. **Create a PRIVATE repository** and push this folder to it (see *Privacy* below).
2. **Pages:** Settings → Pages → *Build and deployment* → Source = **GitHub Actions**.
3. **Actions permissions:** Settings → Actions → General → *Workflow permissions* = **Read and write**.
   (If `main` is branch-protected, allow `github-actions[bot]` to push, otherwise the data-commit step fails.)
4. **Secrets** (Settings → Secrets and variables → Actions → *New repository secret*):

   | Secret | Value |
   | --- | --- |
   | `NEXS_COOKIE` | the raw `Cookie` header of a logged-in `app.nexs.lenskart.com` session (see §3) |
   | `NEXS_FACILITY_CODE` | e.g. `NXS1` (quotes are stripped automatically) |
   | `NEXS_WORKSTATION_ID` | optional – leave empty; it is legitimately empty on `/monitor` |

5. **Run it once:** Actions → *Update dashboard* → *Run workflow*. When it is green, open
   `https://<owner>.github.io/<repo>/`.
6. The repo ships **seed data from `DelayDump.xlsx`** (snapshot 17‑Dec‑2026 10:26 IST) so the dashboard is populated
   before the first live sync. It shows an amber "Seed data" badge until a real NexS sync succeeds.

## 2. Operator PAT (one per person / browser)

Each operator creates a **fine-grained personal access token** at <https://github.com/settings/personal-access-tokens/new>:
*Repository access → Only select repositories → this repo*; permissions **Contents: Read and write** and
**Actions: Read and write**; short expiry (e.g. 90 days). In the dashboard click **⬆ Shift update → GitHub connection**,
enter owner/repo (auto-filled on `*.github.io`) and the token → *Save & test*. The token lives only in that browser's
`localStorage`; use *Forget token* on shared PCs. Because the account is shared, prefer one token per person so you can revoke individually.

**Every shift (3×):** export the RxU job-station dump → drag it into *Shift update → RxU dump* → check the preview →
*Commit & rebuild*. The badge shows build progress and the page reloads itself when the deploy finishes (~1–2 min).
Only 6 columns are committed (`Purchase Order#, JS, JS Date, JS Time, Date Received, Job Station Desc`); customer and
patient names are dropped in the browser.

## 3. Getting / refreshing `NEXS_COOKIE`

The cookie is a browser session cookie and **will expire** (when it does, the dashboard keeps showing the last good data with a red
banner – nothing is overwritten).

1. Log in at `https://app.nexs.lenskart.com/monitor`, select your facility.
2. DevTools (F12) → **Network** → reload → click any request to `app.nexs.lenskart.com` → *Request Headers* → copy the entire
   `cookie:` value. (Use the Network tab – `HttpOnly` cookies are not visible via `document.cookie`.)
3. Repo → Settings → Secrets → `NEXS_COOKIE` → *Update*. Then *Shift update → Sync NexS API now*.
4. `NEXS_FACILITY_CODE`: DevTools → Application → Local Storage → `facility-code`.

**Fallback while the cookie is dead:** run the `nexs-jit-dumper` extension → *Export JSON/CSV/XLSX* → *Shift update → NexS dump →
Manual upload*. (Use all 8 buckets; a partial export under-counts WIP and the drawer warns you.)

## 4. Schedule (UTC → IST)

`.github/workflows/update-dashboard.yml` runs on `cron: '0 0,3,6,8,11,14,16,19,22 * * *'` (UTC; = 05:30, 08:30, 11:30, 13:30,
16:30, 19:30, 21:30, 00:30, 03:30 IST). Edit to match your real shift boundaries. GitHub can delay scheduled runs by several minutes.
It also runs on pushes to `data/raw/rxu_dump.csv`, `data/raw/nexs_dump.json`, `config/rxu_status_map.json` and on manual dispatch.

## 5. What the dashboard shows

| Tab | Pivot(s) | Excel source |
| --- | --- | --- |
| 1 Shift summary | **1A** Status × Customer Ageing, **1B** Department × Customer Ageing (Day 3+ tinted red) | PivotTable1 / 2 |
| 2 Department bottlenecks | **2** Department × station-dwell bucket (excl. *SH done*) | PivotTable3 |
| 3 QC fail & fresh | **3** Fail: ageing × Fail Days · **4** Fresh: ageing × Fresh Days | PivotTable4 / 6 |
| 4 Fresh WIP | **5** Department × Fresh Days | PivotTable5 |
| 5 Ageing & drill-down | **6** Order-aging bucket × Fresh Days · **7** Time Bucket › Status × Days + order table | PivotTable7 / 8 |

Global filters (Jit Group Status, Status, Department, Days) and the KPI cards filter everything; click any cell, row or column header to list the
orders behind it; **Export Filtered CSV** exports the list. Pivots are re-computed in the browser from the payload rows.

### KPI definitions (choices I made – change in `kpis_from` / `src/lib/kpi.ts` together)
* **QC Fail backlog** = Status *Fail* + *Tray Making fail*. **Tray making** = *Tray Making Fresh* + *fail*.
* **Production done not marked** = orders whose Fitting ID has no RxU row (Time Bucket = *Production Done not Marked*).
* **Critical delays** = station dwell > 24 h (buckets 25‑48 / 49‑70 / >70) **or** customer ageing > 2 days.
* **Days** = run date − the *UTC* date part of `Created At` (this is what the workbook does). Set env `CREATED_AT_BASIS=ist` for IST-day ageing.

## 6. Proof that it matches Excel

```bash
pip install -r scripts/requirements.txt
python scripts/verify_against_excel.py path/to/DelayDump.xlsx     # ~40 s
python -m unittest discover -s tests -v                          # 24 offline tests
cd web && npm ci && npm test && npm run build
```
`verify_against_excel.py` pins the workbook's volatile `NOW()` (from `Rxu_Calc.Difference`), then checks **220,017 `Net_Dump` cells** and all
8 pivots. Last result (see `docs/verification_report.txt`): row-level parity exact; 4 pivots identical; pivots 2 & 7 identical at the clock
~20 min before the workbook's last recalculation (they were not refreshed afterwards); **pivot 6 is stale inside the workbook** (older, larger dump).

### Known quirks in the workbook (the pipeline fixes them; `--excel-compat` reproduces them)
1. `HLOOKUP(...)=0 → ""` turns a real **0** into text, and Excel treats text as larger than any number, so a Tray‑Making order with
   *Last Update Since = 0* is bucketed **">70 Hrs"**. (2 orders in the seed.)
2. Same mechanism for *Order Aging = 0* (never seen).
3. A blank *Group Effective Status* makes **Status = ""**, so the row vanishes from every pivot. The pipeline labels it **Unknown** and warns.
4. Pivots 3, 4 and 6 in the workbook hide specific days (e.g. **Days = 4**, 402 orders, in pivots 4/6) through leftover manual filters. The dashboard does not.
5. `Rxu_Calc` date text handling depends on the PC's regional settings (US `MM-DD-YYYY`). The pipeline parses `YYYY-MM-DD`, `DD/MM/YYYY`, `MM-DD-YYYY` (falls back to DD‑MM when day>12) and Excel serials.

## 7. Operations notes

* **Config:** add RxU stations to `config/rxu_status_map.json` (unmapped ones show as `Unmapped (XYZ)` + a warning). Optional `data/raw/reassignment_data.csv`
  (`Shipping Code`, `Approval`) feeds *Reassignment Pendancy* (currently empty in the workbook ⇒ "Not Raised").
* **Failure policy:** expired cookie, failed or capped bucket ⇒ `nexs_dump.json` is **never overwritten with partial data**; `nexs_meta.json` records why and the
  dashboard shows a banner. A pull that is only a few rows short of the server total is flagged amber but accepted (the live data drifts between pages).
* **Repository growth:** every run commits the payload (~2.6 MB) and, after a successful pull, the dump (~7–8 MB). With ~9 runs/day expect on the order of
  **100–250 MB/month** of git history. Mitigations: lengthen the cron, or occasionally squash history (`git checkout --orphan` + force-push) – not automated on purpose.
* **Build status polling** uses the workflow-scoped runs endpoint (`/actions/workflows/update-dashboard.yml/runs?per_page=1`) so unrelated workflows can't confuse it.
* **SheetJS:** the npm `xlsx` package is unmaintained and has known vulnerabilities, so `.xlsx` uploads are read with `read-excel-file` (single-thread build); CSV uses PapaParse.

## 8. Privacy – read this

GitHub Pages sites are **publicly reachable** even when the repository is private (unless you have GitHub Enterprise Cloud access control).
The published payload contains operational identifiers (Fitting ID, Shipping Package ID, Increment ID, lens type, ageing) – no customer or patient names.
`data/raw/nexs_dump.json` additionally has barcodes/AWB numbers: keep the repo private. If the identifiers must not be public, host `web/dist` behind your
own access control instead of Pages. The PAT is stored in browser `localStorage`; the page is static and loads no third-party scripts, but don't use shared PCs.

## 9. Repo layout

```
.github/workflows/update-dashboard.yml   cron + push + dispatch → fetch → process → commit → build → Pages
.github/workflows/ci.yml                 tests + build on PRs
config/rxu_status_map.json               Rxu_Status (127 stations) – from the workbook
config/pivot_definitions.json            the workbook's 8 pivots incl. hidden items (used by the verifier only)
data/raw/                                nexs_dump.json, nexs_meta.json, rxu_dump.csv, rxu_meta.json, reassignment_data.csv
scripts/                                 fetch_nexs_api.py · process_delays.py · extract_config.py · seed_from_excel.py · verify_against_excel.py
tests/                                   offline unit tests (fetcher + pipeline)
web/                                     React + Vite + Tailwind + Recharts; web/scripts = TS parity/upload tests
docs/verification_report.txt             output of verify_against_excel.py on the supplied workbook
```
