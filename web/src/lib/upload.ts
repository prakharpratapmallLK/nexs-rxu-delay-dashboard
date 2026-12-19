import Papa from 'papaparse';
import { readSheet } from 'read-excel-file/universal-single-thread';

/* ------------------------------------------------------------------------------------------------------------
 * RxU dump (operator upload)  ->  clean UTF-8 CSV committed to data/raw/rxu_dump.csv
 * NexS dump (manual fallback) ->  JSON envelope committed to data/raw/nexs_dump.json
 * ---------------------------------------------------------------------------------------------------------- */

export const RXU_REQUIRED = ['Purchase Order#', 'JS', 'JS Date', 'JS Time', 'Date Received'] as const;
/** Written to the repo. Customer / patient columns are deliberately dropped (data minimisation). */
export const RXU_OUTPUT = [...RXU_REQUIRED, 'Job Station Desc'] as const;

export const NEXS_REQUIRED = ['Fitting ID', 'Shipping Package ID', 'Created At', 'Order Aging', 'Last Update Since', 'Group Effective Status', 'Jit Group Status'] as const;

type Cellish = string | number | boolean | Date | null | undefined;

const pad = (n: number) => String(n).padStart(2, '0');
const normHeader = (s: unknown) => String(s ?? '').replace(/^\uFEFF/, '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Excel gives Date objects in UTC: date cells -> YYYY-MM-DD, time-only cells (1899-12-31) -> HH:MM:SS. */
function cellToText(v: Cellish, kind: 'date' | 'time' | 'other'): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    const isTimeOnly = v.getUTCFullYear() < 1910;
    if (kind === 'time' || isTimeOnly) return `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`;
    return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  }
  if (typeof v === 'number') {
    if (kind === 'time' && v >= 0 && v < 1) {
      const s = Math.round(v * 86400) % 86400;
      return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
    }
    return String(v);
  }
  return String(v).trim();
}

/** Lenient date reader mirroring scripts/process_delays.parse_date (used for the preview / sanity checks only). */
export function parseDateLoose(s: string): Date | null {
  const t = s.trim().split(/[ T]/)[0];
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t);
  const mk = (y: number, mo: number, d: number): Date | null => {
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt : null;
  };
  if (m) return mk(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (m) return mk(+m[3], +m[2], +m[1]) ?? mk(+m[3], +m[1], +m[2]);
  m = /^(\d{1,2})[-.](\d{1,2})[-.](\d{4})$/.exec(t);
  if (m) return mk(+m[3], +m[1], +m[2]) ?? mk(+m[3], +m[2], +m[1]);
  return null;
}

async function readTable(file: File): Promise<{ headers: string[]; rows: Cellish[][] }> {
  const name = file.name.toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) {
    const data = (await readSheet(await file.arrayBuffer())) as Cellish[][];
    if (!data.length) return { headers: [], rows: [] };
    return { headers: data[0].map((h) => String(h ?? '').trim()), rows: data.slice(1) };
  }
  if (name.endsWith('.xls')) throw new Error('Legacy .xls is not supported - save as .xlsx or .csv first.');
  const text = (await file.text()).replace(/^\uFEFF/, '');
  const parsed = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy' });
  const data = parsed.data;
  if (!data.length) return { headers: [], rows: [] };
  return { headers: data[0].map((h) => String(h ?? '').trim()), rows: data.slice(1) };
}

/* ---------------------------------------------------------------------------------------------- RxU */
export interface RxuPreview {
  fileName: string;
  rows: number;
  uniquePOs: number;
  duplicates: number;
  badDates: number;
  minJsDate: string | null;
  maxJsDate: string | null;
  sample: Record<string, string>[];
  csv: string;
  errors: string[];
  warnings: string[];
}

export async function parseRxuFile(file: File): Promise<RxuPreview> {
  const out: RxuPreview = {
    fileName: file.name, rows: 0, uniquePOs: 0, duplicates: 0, badDates: 0,
    minJsDate: null, maxJsDate: null, sample: [], csv: '', errors: [], warnings: [],
  };
  let table;
  try {
    table = await readTable(file);
  } catch (e) {
    out.errors.push(e instanceof Error ? e.message : String(e));
    return out;
  }
  const idx = new Map<string, number>();
  table.headers.forEach((h, i) => {
    if (!idx.has(normHeader(h))) idx.set(normHeader(h), i);
  });
  const col = (name: string) => idx.get(normHeader(name)) ?? (name === 'Purchase Order#' ? idx.get('purchase order #') : undefined);

  const missing = RXU_REQUIRED.filter((c) => col(c) === undefined);
  if (missing.length) {
    out.errors.push(`Missing required column(s): ${missing.join(', ')}. Found: ${table.headers.filter(Boolean).slice(0, 14).join(', ') || '(none)'}`);
    return out;
  }
  const cols = RXU_OUTPUT.map((c) => ({ name: c, i: col(c) }));
  const kindOf = (n: string): 'date' | 'time' | 'other' => (n === 'JS Date' || n === 'Date Received' ? 'date' : n === 'JS Time' ? 'time' : 'other');

  const seen = new Set<string>();
  const clean: string[][] = [];
  let min: Date | null = null;
  let max: Date | null = null;
  for (const r of table.rows) {
    const rec = cols.map(({ name, i }) => (i === undefined ? '' : cellToText(r[i], kindOf(name))));
    const po = rec[0].replace(/\.0+$/, '');
    if (!po) continue;
    rec[0] = po;
    out.rows++;
    if (seen.has(po)) out.duplicates++;
    else seen.add(po);
    const d = parseDateLoose(rec[2]);
    const rd = parseDateLoose(rec[4]);
    if (!d || !rd) out.badDates++;
    if (d) {
      if (!min || d < min) min = d;
      if (!max || d > max) max = d;
    }
    clean.push(rec);
  }
  out.uniquePOs = seen.size;
  out.minJsDate = min ? min.toISOString().slice(0, 10) : null;
  out.maxJsDate = max ? max.toISOString().slice(0, 10) : null;
  out.sample = clean.slice(0, 5).map((rec) => Object.fromEntries(RXU_OUTPUT.map((n, k) => [n, rec[k]])));

  if (out.rows === 0) out.errors.push('No data rows found (every row has an empty Purchase Order#).');
  if (out.rows && out.badDates / out.rows > 0.05)
    out.errors.push(`${out.badDates} of ${out.rows} rows have an unreadable JS Date / Date Received - this does not look like an RxU job-station export.`);
  else if (out.badDates) out.warnings.push(`${out.badDates} row(s) have an unreadable date and will be treated as "Production Done not Marked".`);
  if (out.duplicates) out.warnings.push(`${out.duplicates} duplicate Purchase Order# row(s) - the first occurrence wins (same as the Excel VLOOKUP).`);
  if (max) {
    const ageDays = (Date.now() - max.getTime()) / 86_400_000;
    if (ageDays > 2) out.warnings.push(`Newest JS Date is ${out.maxJsDate} (${Math.floor(ageDays)} days old) - is this the latest export?`);
  }
  if (!out.errors.length) out.csv = Papa.unparse({ fields: [...RXU_OUTPUT], data: clean }, { newline: '\n' }) + '\n';
  return out;
}

/* ---------------------------------------------------------------------------------------------- NexS */
export interface NexsPreview {
  fileName: string;
  rows: number;
  sample: Record<string, unknown>[];
  json: string;
  errors: string[];
  warnings: string[];
  reportAsOn: string | null;
}

export async function parseNexsFile(file: File): Promise<NexsPreview> {
  const out: NexsPreview = { fileName: file.name, rows: 0, sample: [], json: '', errors: [], warnings: [], reportAsOn: null };
  let records: Record<string, unknown>[] = [];
  try {
    const name = file.name.toLowerCase();
    if (name.endsWith('.json')) {
      const raw = JSON.parse(await file.text()) as unknown;
      const list = Array.isArray(raw) ? raw : (raw as { records?: unknown }).records;
      if (!Array.isArray(list)) throw new Error('JSON must be an array of records (nexs-jit-dumper "Export JSON") or {"records":[...]}.');
      records = list as Record<string, unknown>[];
    } else {
      const t = await readTable(file);
      const headers = t.headers;
      records = t.rows
        .filter((r) => r.some((c) => c !== null && c !== undefined && String(c) !== ''))
        .map((r) => {
          const o: Record<string, unknown> = {};
          headers.forEach((h, i) => {
            if (!h) return;
            const v = r[i];
            o[h] = v instanceof Date ? v.toISOString() : v === undefined || v === '' ? null : v;
          });
          return o;
        });
    }
  } catch (e) {
    out.errors.push(e instanceof Error ? e.message : String(e));
    return out;
  }

  out.rows = records.length;
  if (!records.length) {
    out.errors.push('The file contains no records.');
    return out;
  }
  const keys = new Set(Object.keys(records[0]));
  const missing = NEXS_REQUIRED.filter((c) => !keys.has(c));
  if (missing.length) {
    out.errors.push(`Not a nexs-jit-dumper export - missing column(s): ${missing.join(', ')}.`);
    return out;
  }
  const noFitting = records.filter((r) => r['Fitting ID'] === null || r['Fitting ID'] === undefined || r['Fitting ID'] === '').length;
  if (noFitting) out.warnings.push(`${noFitting} record(s) have no Fitting ID and will be ignored.`);
  const buckets = new Set(records.map((r) => String(r['_bucket'] ?? '')).filter(Boolean));
  if (buckets.size && buckets.size < 8) out.warnings.push(`Only ${buckets.size} of the 8 buckets are present (${[...buckets].join(', ')}). A partial export under-counts WIP.`);
  const ras = records.map((r) => r['_reportAsOn']).find((v) => typeof v === 'string' && v) as string | undefined;
  out.reportAsOn = ras ?? null;
  out.sample = records.slice(0, 5).map((r) => Object.fromEntries(['Fitting ID', 'Shipping Package ID', 'Jit Group Status', 'Order Aging'].map((k) => [k, r[k]])));
  const envelope = {
    source: 'manual-upload',
    fileName: file.name,
    fetchedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    reportAsOn: out.reportAsOn,
    facilityCode: null,
    records,
  };
  out.json = JSON.stringify(envelope);
  return out;
}
