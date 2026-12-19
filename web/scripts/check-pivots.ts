/**
 * Parity test: the React app re-computes every pivot in the browser (so global filters work).
 * This asserts that the TypeScript engine (src/lib/pivot.ts) returns EXACTLY what the Python pipeline
 * wrote into dashboard_payload.json -> pivots, for every view definition, plus the headline KPIs.
 *
 *   npm test          (reads public/data/dashboard_payload.json)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { applyGlobalFilters, computePivot, hydrateRows, matchesSelection } from '../src/lib/pivot';
import { EMPTY_FILTERS, type Payload } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));
const path = process.argv[2] ?? resolve(here, '../public/data/dashboard_payload.json');
const payload = JSON.parse(readFileSync(path, 'utf8')) as Payload;
const rows = hydrateRows(payload.columns, payload.rows);

let failures = 0;
const fail = (m: string) => {
  failures++;
  console.error(`FAIL  ${m}`);
};
const ok = (m: string) => console.log(`PASS  ${m}`);

for (const def of payload.viewDefs) {
  const mine = computePivot(applyGlobalFilters(rows, EMPTY_FILTERS, payload.meta.daysCap), def, payload.dimensions);
  const py = payload.pivots[def.id];
  const same = JSON.stringify(mine) === JSON.stringify(py);
  if (same) ok(`pivot ${def.id}: ${mine.rows.length} rows x ${mine.cols.length} cols, total ${mine.total}`);
  else {
    fail(`pivot ${def.id} differs from Python`);
    console.error(' ts rows', JSON.stringify(mine.rows).slice(0, 200), 'cols', mine.cols, 'total', mine.total);
    console.error(' py rows', JSON.stringify(py.rows).slice(0, 200), 'cols', py.cols, 'total', py.total);
  }

  // every cell must drill down to exactly that many orders
  let bad = 0;
  mine.rows.forEach((rp, i) =>
    mine.cols.forEach((c, j) => {
      const n = mine.data[i][j];
      if (n === 0) return;
      const got = rows.filter((r) => matchesSelection(r, def, rp, c)).length;
      if (got !== n) bad++;
    }),
  );
  if (bad) fail(`pivot ${def.id}: ${bad} cells whose drill-down count != cell value`);
}

const k = payload.kpis;
const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length;
const checks: [string, number, number][] = [
  ['totalWip', rows.length, k.totalWip],
  ['fresh', count((r) => r.status === 'Fresh'), k.fresh],
  ['qcFailOnly', count((r) => r.status === 'Fail'), k.qcFailOnly],
  ['trayMaking', count((r) => r.status === 'Tray Making Fresh' || r.status === 'Tray Making fail'), k.trayMaking],
  ['pdnm', count((r) => r.timeBucket === 'Production Done not Marked'), k.productionDoneNotMarked],
];
for (const [n, a, b] of checks) (a === b ? ok : fail)(`kpi ${n}: ${a} vs payload ${b}`);

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nTS pivot engine == Python pipeline');
