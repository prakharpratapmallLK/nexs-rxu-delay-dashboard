export type Health = 'green' | 'amber' | 'red' | 'grey';

const IST = 'Asia/Kolkata';

export const fmtInt = (n: number | null | undefined): string =>
  n === null || n === undefined ? '-' : n.toLocaleString('en-IN');

export function fmtPct(n: number, d: number): string {
  return d === 0 ? '0%' : `${((n / d) * 100).toFixed(1)}%`;
}

/** "19 Dec, 14:05 IST" */
export function fmtIst(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const s = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
  return `${s} IST`;
}

export function ageMinutes(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : Math.max(0, Math.round((nowMs - t) / 60000));
}

export function fmtAge(mins: number | null): string {
  if (mins === null) return 'never';
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `${h}h ${mins % 60}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

export function ageHealth(mins: number | null, greenHours: number, amberHours: number): Health {
  if (mins === null) return 'grey';
  if (mins <= greenHours * 60) return 'green';
  if (mins <= amberHours * 60) return 'amber';
  return 'red';
}

export const HEALTH_CLASSES: Record<Health, { dot: string; chip: string }> = {
  green: { dot: 'bg-emerald-500', chip: 'border-emerald-300 bg-emerald-50 text-emerald-900' },
  amber: { dot: 'bg-amber-500', chip: 'border-amber-300 bg-amber-50 text-amber-900' },
  red: { dot: 'bg-red-600', chip: 'border-red-300 bg-red-50 text-red-900' },
  grey: { dot: 'bg-slate-400', chip: 'border-slate-300 bg-slate-50 text-slate-700' },
};

/** CSV-injection guard: a cell starting with = + - @ would be run as a formula by Excel. */
export function safeCsvCell(v: unknown): string | number | boolean {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  const s = String(v);
  return /^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s)) ? `'${s}` : s;
}

export function downloadText(text: string, filename: string, mime = 'text/csv;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
