import { useEffect, useRef, useState } from 'react';
import type { Dimensions, GlobalFilters, QuickFilter } from '../types';
import { EMPTY_FILTERS } from '../types';

function MultiSelect({ name, options, value, onChange }: { name: string; options: string[]; value: string[]; onChange: (v: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', h);
    document.addEventListener('keydown', k);
    return () => {
      document.removeEventListener('mousedown', h);
      document.removeEventListener('keydown', k);
    };
  }, [open]);
  const toggle = (o: string) => onChange(value.includes(o) ? value.filter((x) => x !== o) : [...value, o]);
  const active = value.length > 0;
  return (
    <div className="relative" ref={ref}>
      <button
        className={`btn-ghost !py-1.5 ${active ? '!border-blue-600 !bg-blue-50 !text-blue-900' : ''}`}
        onClick={() => setOpen(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {name}: <span className="font-bold">{active ? (value.length === 1 ? value[0] : `${value.length} selected`) : 'All'}</span>
        <span aria-hidden className="text-[10px]">▾</span>
      </button>
      {open && (
        <div className="absolute left-0 z-30 mt-1 max-h-72 w-64 overflow-auto rounded-lg border border-slate-300 bg-white p-1 shadow-xl" role="listbox" aria-multiselectable>
          <div className="flex justify-between border-b border-slate-100 px-2 py-1 text-xs">
            <button className="font-semibold text-blue-700 hover:underline" onClick={() => onChange([...options])}>Select all</button>
            <button className="font-semibold text-blue-700 hover:underline" onClick={() => onChange([])}>Clear</button>
          </div>
          {options.map((o) => (
            <label key={o} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-slate-50">
              <input type="checkbox" checked={value.includes(o)} onChange={() => toggle(o)} className="h-4 w-4 accent-blue-700" />
              <span className="truncate">{o === '' ? '(blank)' : o}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

const QUICK_LABEL: Record<QuickFilter, string> = {
  fresh: 'Fresh orders',
  qcfail: 'QC Fail backlog',
  tray: 'Tray making',
  pdnm: 'Production done not marked',
  critical: 'Critical delays',
};

export default function GlobalFiltersBar({ dims, daysCap, value, onChange, shown, total }: {
  dims: Dimensions;
  daysCap: number;
  value: GlobalFilters;
  onChange: (f: GlobalFilters) => void;
  shown: number;
  total: number;
}) {
  const dayOpts = [...new Set(dims.days.map((d) => (d >= daysCap ? `${daysCap}+` : String(d))))];
  const any = value.jit.length || value.status.length || value.dept.length || value.days.length || value.quick;
  return (
    <div className="sticky top-0 z-20 -mx-4 border-b border-slate-200 bg-white/95 px-4 py-2 backdrop-blur sm:-mx-6 sm:px-6" role="region" aria-label="Global filters">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-xs font-bold uppercase tracking-wide text-slate-500">Filters</span>
        <MultiSelect name="Jit Group Status" options={dims.jitGroupStatuses} value={value.jit} onChange={(jit) => onChange({ ...value, jit })} />
        <MultiSelect name="Status" options={dims.statuses} value={value.status} onChange={(status) => onChange({ ...value, status })} />
        <MultiSelect name="Department" options={dims.departments} value={value.dept} onChange={(dept) => onChange({ ...value, dept })} />
        <MultiSelect name="Days" options={dayOpts} value={value.days} onChange={(days) => onChange({ ...value, days })} />
        {value.quick && (
          <button className="btn !py-1.5 border border-blue-600 bg-blue-700 text-white" onClick={() => onChange({ ...value, quick: null })} title="Remove KPI filter">
            {QUICK_LABEL[value.quick]} ✕
          </button>
        )}
        {any ? (
          <button className="btn-ghost !py-1.5" onClick={() => onChange(EMPTY_FILTERS)}>
            Reset
          </button>
        ) : null}
        <span className="ml-auto text-xs text-slate-600">
          Showing <span className="tnum font-bold text-slate-900">{shown.toLocaleString('en-IN')}</span> of {total.toLocaleString('en-IN')} orders
        </span>
      </div>
    </div>
  );
}
