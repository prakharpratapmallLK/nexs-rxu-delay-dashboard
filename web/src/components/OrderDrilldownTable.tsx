import { useMemo, useState } from 'react';
import Papa from 'papaparse';
import type { Row } from '../types';
import { downloadText, fmtInt, safeCsvCell } from '../lib/format';

interface Props {
  rows: Row[];
  title: string;
  subtitle?: string;
  onClear?: () => void;
  filenameBase: string;
  pageSize?: number;
}

type SortKey = 'fittingId' | 'shippingPackageId' | 'department' | 'rxu' | 'lensType' | 'orderAging' | 'time' | 'status' | 'days';

const COLS: { key: SortKey; label: string; align?: 'right' }[] = [
  { key: 'fittingId', label: 'Fitting ID' },
  { key: 'shippingPackageId', label: 'Shipping Package ID' },
  { key: 'department', label: 'Department' },
  { key: 'rxu', label: 'RXU' },
  { key: 'lensType', label: 'Lens Type' },
  { key: 'orderAging', label: 'Order Aging (h)', align: 'right' },
  { key: 'time', label: 'Time (h)', align: 'right' },
  { key: 'status', label: 'Status' },
  { key: 'days', label: 'Days', align: 'right' },
];

const CSV_FIELDS: [keyof Row, string][] = [
  ['fittingId', 'Fitting ID'], ['shippingPackageId', 'Shipping Package ID'], ['incrementId', 'Increment ID'],
  ['department', 'Department'], ['rxu', 'RXU'], ['lensType', 'Lens Type'], ['orderAging', 'Order Aging'],
  ['lastUpdateSince', 'Last Update Since'], ['time', 'Time'], ['timeBucket', 'Time Bucket'], ['status', 'Status'],
  ['jitGroupStatus', 'Jit Group Status'], ['groupEffectiveStatus', 'Group Effective Status'], ['days', 'Days'],
  ['failDays', 'Fail Days'], ['freshDays', 'Fresh Days'], ['agingBucket', 'Order Aging Bucket'],
  ['reassignment', 'Reassignment'], ['createdAt', 'Created At'],
];

const cmp = (a: unknown, b: unknown): number => {
  const an = typeof a === 'number', bn = typeof b === 'number';
  if (an && bn) return (a as number) - (b as number);
  if (an) return -1; // numbers before text (e.g. "Production Done not Marked")
  if (bn) return 1;
  return String(a ?? '').localeCompare(String(b ?? ''));
};

export default function OrderDrilldownTable({ rows, title, subtitle, onClear, filenameBase, pageSize = 50 }: Props) {
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'orderAging', dir: -1 });
  const [page, setPage] = useState(0);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const f = needle
      ? rows.filter((r) =>
          [r.fittingId, r.shippingPackageId, r.incrementId, r.department, r.rxu, r.lensType, r.status, r.jitGroupStatus]
            .some((v) => v !== null && String(v).toLowerCase().includes(needle)),
        )
      : rows;
    return [...f].sort((a, b) => sort.dir * cmp(a[sort.key], b[sort.key]));
  }, [rows, q, sort]);

  const pages = Math.max(1, Math.ceil(shown.length / pageSize));
  const cur = Math.min(page, pages - 1);
  const slice = shown.slice(cur * pageSize, cur * pageSize + pageSize);

  const exportCsv = () => {
    const csv = Papa.unparse(
      { fields: CSV_FIELDS.map(([, h]) => h), data: shown.map((r) => CSV_FIELDS.map(([k]) => safeCsvCell(r[k]))) },
      { newline: '\r\n' },
    );
    const stamp = new Date().toISOString().slice(0, 16).replace(/\D/g, '');
    downloadText('\uFEFF' + csv, `${filenameBase}_${stamp}.csv`);
  };

  return (
    <section className="card" aria-label="Order drill-down">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
        <div className="min-w-0">
          <h3 className="truncate text-base font-bold">{title}</h3>
          <p className="text-xs text-slate-600">
            <span className="tnum font-semibold text-slate-900">{fmtInt(shown.length)}</span> order{shown.length === 1 ? '' : 's'}
            {q && ` matching “${q}” (of ${fmtInt(rows.length)})`}
            {subtitle ? ` · ${subtitle}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(0);
            }}
            placeholder="Search ID, lens, department…"
            aria-label="Search orders"
            className="w-56 rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <button className="btn-primary" onClick={exportCsv} disabled={!shown.length}>
            Export Filtered CSV
          </button>
          {onClear && (
            <button className="btn-ghost" onClick={onClear}>
              Clear selection
            </button>
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[56rem] border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50">
              {COLS.map((c) => (
                <th key={c.key} className={`border-b border-slate-200 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-600 ${c.align === 'right' ? 'text-right' : 'text-left'}`}>
                  <button
                    className="inline-flex items-center gap-1 hover:text-slate-900"
                    onClick={() => setSort((s) => ({ key: c.key, dir: s.key === c.key ? (-s.dir as 1 | -1) : -1 }))}
                    aria-label={`Sort by ${c.label}`}
                  >
                    {c.label}
                    <span aria-hidden className="text-[10px]">{sort.key === c.key ? (sort.dir === -1 ? '▼' : '▲') : ''}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {slice.map((r, i) => (
              <tr key={`${r.fittingId}-${r.shippingPackageId}-${i}`} className="border-b border-slate-100 odd:bg-white even:bg-slate-50/60">
                <td className="tnum px-3 py-1.5 font-mono text-xs">{r.fittingId}</td>
                <td className="px-3 py-1.5 font-mono text-xs">{r.shippingPackageId}</td>
                <td className="px-3 py-1.5 text-xs">{r.department}</td>
                <td className="px-3 py-1.5 font-mono text-xs">{r.rxu}</td>
                <td className="max-w-[16rem] truncate px-3 py-1.5 text-xs" title={r.lensType ?? ''}>{r.lensType}</td>
                <td className="tnum px-3 py-1.5 text-right text-xs">{r.orderAging === null ? '' : r.orderAging.toFixed(1)}</td>
                <td className="tnum px-3 py-1.5 text-right text-xs">
                  {typeof r.time === 'number' ? r.time : <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900">not marked</span>}
                </td>
                <td className="px-3 py-1.5 text-xs">
                  <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${r.status === 'Fail' || r.status === 'Tray Making fail' ? 'bg-red-100 text-red-900' : r.status === 'Fresh' ? 'bg-emerald-100 text-emerald-900' : 'bg-slate-200 text-slate-800'}`}>
                    {r.status}
                  </span>
                </td>
                <td className="tnum px-3 py-1.5 text-right text-xs">{r.days}</td>
              </tr>
            ))}
            {!slice.length && (
              <tr>
                <td colSpan={COLS.length} className="px-3 py-10 text-center text-sm text-slate-500">
                  No orders to show.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2 text-xs text-slate-600">
          <span>
            Page {cur + 1} of {pages}
          </span>
          <div className="flex gap-2">
            <button className="btn-ghost !py-1" onClick={() => setPage(Math.max(0, cur - 1))} disabled={cur === 0}>
              ‹ Prev
            </button>
            <button className="btn-ghost !py-1" onClick={() => setPage(Math.min(pages - 1, cur + 1))} disabled={cur >= pages - 1}>
              Next ›
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
