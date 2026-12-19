/** Tests for src/lib/upload.ts (RxU + NexS file parsing) using fixtures in scripts/fixtures. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseNexsFile, parseRxuFile } from '../src/lib/upload';
import { detectRepo, utf8ToBase64 } from '../src/lib/github';
import { ageHealth, safeCsvCell } from '../src/lib/format';

const here = dirname(fileURLToPath(import.meta.url));
const file = (name: string, type = '') => new File([readFileSync(resolve(here, 'fixtures', name))], name, { type });

let failures = 0;
function eq(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(want)}`}`);
}

// ---- RxU xlsx: Date / time cells, text dates, duplicate PO, PII dropped
const x = await parseRxuFile(file('rxu_sample.xlsx'));
eq('rxu.xlsx no errors', x.errors, []);
eq('rxu.xlsx rows / unique / dupes', [x.rows, x.uniquePOs, x.duplicates], [4, 3, 1]);
const lines = x.csv.trimEnd().split('\n');
eq('rxu.xlsx header drops customer/patient columns', lines[0], 'Purchase Order#,JS,JS Date,JS Time,Date Received,Job Station Desc');
eq('rxu.xlsx date+time cells -> ISO / HH:MM:SS', lines[1], '1011935328,OR,2026-12-10,00:04:00,2026-12-10,NEW REMOTE JOB');
eq('rxu.xlsx float PO "1011935454.0" -> integer text', lines[2], '1011935454,HCI,2026-12-17,13:05:09,2026-12-16,HARD COAT IN');
eq('rxu.xlsx text dates pass through for the Python parser', lines[3], '1011935999,ARO,17/12/2026,09:30,16/12/2026,AR OUT');
eq('rxu.xlsx date range', [x.minJsDate, x.maxJsDate], ['2026-12-10', '2026-12-17']);
eq('rxu.xlsx does not leak patient names', /p_1|Lenskart/.test(x.csv), false);

const c = await parseRxuFile(file('rxu_sample_ddmmyyyy.csv'));
eq('rxu.csv (BOM, dd/mm/yyyy, mm-dd-yyyy, blank time)', [c.errors, c.rows, c.badDates, c.minJsDate, c.maxJsDate], [[], 2, 0, '2026-12-17', '2026-12-17']);

const bad = await parseRxuFile(file('not_rxu.csv'));
eq('rxu wrong file -> clear error, no csv', [bad.errors.length, bad.csv], [1, '']);
eq('rxu error names the missing columns', bad.errors[0].startsWith('Missing required column(s): Purchase Order#, JS, JS Date, JS Time, Date Received'), true);

// ---- NexS: the three extension export formats
for (const f of ['nexs_export.json', 'nexs_export.csv', 'nexs_export.xlsx']) {
  const n = await parseNexsFile(file(f));
  eq(`${f}: parsed`, [n.errors, n.rows, n.reportAsOn], [[], 30, '2026-12-19 09:30:00']);
  const env = n.json ? (JSON.parse(n.json) as { source: string; records: Record<string, unknown>[] }) : null;
  eq(`${f}: envelope`, [env?.source, env?.records.length, String(env?.records[0]['Fitting ID'])], ['manual-upload', 30, '1070190040']);
}
const nn = await parseNexsFile(file('not_nexs.json'));
eq('nexs wrong file -> error', [nn.errors.length, nn.json], [1, '']);
eq('nexs partial export warns (only 2 of 8 buckets)', (await parseNexsFile(file('nexs_export.json'))).warnings.some((w) => w.includes('2 of the 8 buckets')), true);

// ---- github / format helpers
eq('detectRepo project page', detectRepo({ hostname: 'acme.github.io', pathname: '/delay-dash/index.html' }), { owner: 'acme', repo: 'delay-dash' });
eq('detectRepo user page', detectRepo({ hostname: 'acme.github.io', pathname: '/' }), { owner: 'acme', repo: 'acme.github.io' });
eq('detectRepo localhost', detectRepo({ hostname: 'localhost', pathname: '/' }), null);
eq('base64 utf8', utf8ToBase64('Purchase Order#,é'), Buffer.from('Purchase Order#,é').toString('base64'));
const big = 'x'.repeat(5_000_000);
eq('base64 5 MB does not overflow the stack', utf8ToBase64(big).length, Math.ceil(5_000_000 / 3) * 4);
eq('health green/amber/red/grey', [ageHealth(60, 4, 8), ageHealth(300, 4, 8), ageHealth(600, 4, 8), ageHealth(null, 4, 8)], ['green', 'amber', 'red', 'grey']);
eq('csv injection guard', [safeCsvCell('=cmd|x'), safeCsvCell('-5'), safeCsvCell('+SUM(A1)'), safeCsvCell('1.56_wide')], ["'=cmd|x", '-5', "'+SUM(A1)", '1.56_wide']);

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nupload helpers OK');
