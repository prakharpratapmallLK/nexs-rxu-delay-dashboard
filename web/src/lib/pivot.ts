import type { Dimensions, GlobalFilters, PivotResult, Row, ViewDef } from '../types';

/** Excel field names used in viewDefs -> Row property. */
export const FIELD_KEY: Record<string, keyof Row> = {
  'Fitting ID': 'fittingId',
  'Shipping Package ID': 'shippingPackageId',
  'Jit Group Status': 'jitGroupStatus',
  Status: 'status',
  Department: 'department',
  Days: 'days',
  'Time Bucket': 'timeBucket',
  'Fail Days': 'failDays',
  'Fresh Days': 'freshDays',
  'hourly bucket of days': 'agingBucket',
};

export const PDNM_TIME = 'Production Done not Marked';

/** Canonical text label of a value ('' for blank) - mirrors process_delays.label(). */
export function label(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return Number.isNaN(v) ? '' : String(v);
  return String(v).trim() === '' ? '' : String(v);
}

function capped(v: unknown, cap?: number): unknown {
  return cap !== undefined && typeof v === 'number' && v >= cap ? `${cap}+` : v;
}

export function fieldLabel(row: Row, field: string, caps: Record<string, number>): string {
  const key = FIELD_KEY[field];
  if (!key) throw new Error(`Unknown pivot field: ${field}`);
  return label(capped(row[key], caps[field]));
}

export function inScope(row: Row, def: Pick<ViewDef, 'include' | 'exclude'>): boolean {
  for (const [field, vals] of Object.entries(def.include)) {
    const key = FIELD_KEY[field];
    if (!key || !vals.includes(label(row[key]))) return false;
  }
  for (const [field, vals] of Object.entries(def.exclude)) {
    const key = FIELD_KEY[field];
    if (key && vals.includes(label(row[key]))) return false;
  }
  return true;
}

const TRAY = new Set(['Tray Making Fresh', 'Tray Making fail']);

export function quickMatch(row: Row, quick: GlobalFilters['quick']): boolean {
  switch (quick) {
    case 'fresh':
      return row.status === 'Fresh';
    case 'qcfail':
      return row.status === 'Fail' || row.status === 'Tray Making fail';
    case 'tray':
      return row.status !== null && TRAY.has(row.status);
    case 'pdnm':
      return row.timeBucket === PDNM_TIME;
    case 'critical':
      return (
        row.timeBucket === '25-48 Hrs' ||
        row.timeBucket === '49-70 Hrs' ||
        row.timeBucket === '>70 Hrs' ||
        (row.days !== null && row.days > 2)
      );
    default:
      return true;
  }
}

export function applyGlobalFilters(rows: Row[], f: GlobalFilters, daysCap: number): Row[] {
  const jit = new Set(f.jit);
  const status = new Set(f.status);
  const dept = new Set(f.dept);
  const days = new Set(f.days);
  const none = !jit.size && !status.size && !dept.size && !days.size && !f.quick;
  if (none) return rows;
  return rows.filter((r) => {
    if (jit.size && !jit.has(r.jitGroupStatus ?? '')) return false;
    if (status.size && !status.has(r.status ?? '')) return false;
    if (dept.size && !dept.has(r.department ?? '')) return false;
    if (days.size) {
      const d = r.days === null ? '' : r.days >= daysCap ? `${daysCap}+` : String(r.days);
      if (!days.has(d)) return false;
    }
    return f.quick ? quickMatch(r, f.quick) : true;
  });
}

function numericAxis(field: string): boolean {
  return field === 'Days' || field === 'Fail Days' || field === 'Fresh Days';
}

/** Same ordering rules as process_delays._sort_key. */
export function sortKey(field: string, lab: string, dims: Dimensions): [number, number, string] {
  if (numericAxis(field)) {
    const m = /^(\d+)\+?$/.exec(lab);
    return m ? [0, Number(m[1]), lab] : [1, 0, lab];
  }
  const order =
    field === 'Department'
      ? dims.departments
      : field === 'Status'
        ? dims.statuses
        : field === 'Time Bucket'
          ? dims.timeBuckets
          : field === 'hourly bucket of days'
            ? dims.agingBuckets
            : null;
  if (order) {
    const i = order.indexOf(lab);
    if (i >= 0) return [0, i, lab];
  }
  return [1, 0, lab];
}

function cmp(a: [number, number, string], b: [number, number, string]): number {
  return a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
}

/** Count pivot (non-blank valueField) - mirrors process_delays.compute_pivot(). */
export function computePivot(rows: Row[], def: ViewDef, dims: Dimensions): PivotResult {
  const vKey = FIELD_KEY[def.valueField];
  const cell = new Map<string, number>();
  const rowSet = new Map<string, string[]>();
  const colSet = new Set<string>();
  let total = 0;
  for (const r of rows) {
    if (!inScope(r, def)) continue;
    if (label(r[vKey]) === '') continue;
    const path = def.rowFields.map((f) => fieldLabel(r, f, def.caps));
    const col = fieldLabel(r, def.colField, def.caps);
    const rk = JSON.stringify(path);
    rowSet.set(rk, path);
    colSet.add(col);
    const k = `${rk}|${col}`;
    cell.set(k, (cell.get(k) ?? 0) + 1);
    total++;
  }
  const rowsSorted = [...rowSet.values()].sort((a, b) => {
    for (let i = 0; i < def.rowFields.length; i++) {
      const c = cmp(sortKey(def.rowFields[i], a[i], dims), sortKey(def.rowFields[i], b[i], dims));
      if (c) return c;
    }
    return 0;
  });
  const cols = [...colSet].sort((a, b) => cmp(sortKey(def.colField, a, dims), sortKey(def.colField, b, dims)));
  const data = rowsSorted.map((p) => cols.map((c) => cell.get(`${JSON.stringify(p)}|${c}`) ?? 0));
  return {
    rowFields: def.rowFields,
    colField: def.colField,
    rows: rowsSorted,
    cols,
    data,
    rowTotals: data.map((r) => r.reduce((a, b) => a + b, 0)),
    colTotals: cols.map((_, j) => data.reduce((a, r) => a + (r[j] ?? 0), 0)),
    total,
  };
}

/** Does `row` belong to the clicked cell / row / column / total of `def`'s pivot? */
export function matchesSelection(
  row: Row,
  def: ViewDef,
  rowPath: string[] | null,
  col: string | null,
): boolean {
  if (!inScope(row, def)) return false;
  if (label(row[FIELD_KEY[def.valueField]]) === '') return false;
  if (rowPath) {
    for (let i = 0; i < rowPath.length; i++) {
      if (fieldLabel(row, def.rowFields[i], def.caps) !== rowPath[i]) return false;
    }
  }
  if (col !== null && fieldLabel(row, def.colField, def.caps) !== col) return false;
  return true;
}

/** Rows -> typed objects using payload.columns. */
export function hydrateRows(columns: (keyof Row)[], raw: unknown[][]): Row[] {
  return raw.map((arr) => {
    const o: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i++) o[columns[i]] = arr[i] ?? null;
    return o as unknown as Row;
  });
}
