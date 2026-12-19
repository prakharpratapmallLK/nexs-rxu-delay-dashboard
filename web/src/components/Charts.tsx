import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { PivotResult } from '../types';

const STATUS_COLORS: Record<string, string> = {
  Fresh: '#059669', Fail: '#dc2626', 'Tray Making Fresh': '#7c3aed', 'Tray Making fail': '#be185d', Unknown: '#64748b',
};

export function AgeingByStatusChart({ pivot }: { pivot: PivotResult }) {
  const data = pivot.cols.map((c, j) => {
    const o: Record<string, string | number> = { day: `Day ${c}` };
    pivot.rows.forEach((r, i) => (o[r[0]] = pivot.data[i][j]));
    return o;
  });
  return (
    <div className="card p-4" aria-label="Customer ageing by status chart">
      <h3 className="mb-2 text-sm font-bold">Customer ageing profile</h3>
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ left: -10, right: 8 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="day" tick={{ fontSize: 11 }} />
            <YAxis tick={{ fontSize: 11 }} />
            <Tooltip />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            {pivot.rows.map((r) => <Bar key={r[0]} dataKey={r[0]} stackId="a" fill={STATUS_COLORS[r[0]] ?? '#64748b'} />)}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

const DWELL_COLORS = ['#facc15', '#fb923c', '#ef4444', '#b91c1c', '#7f1d1d'];
const DWELL_COLS = ['7-12 Hrs', '13-24 Hrs', '25-48 Hrs', '49-70 Hrs', '>70 Hrs'];

export function DeptDwellChart({ pivot }: { pivot: PivotResult }) {
  const data = pivot.rows
    .map((r, i) => {
      const o: Record<string, string | number> = { dept: r[0], total: 0 };
      DWELL_COLS.forEach((c) => {
        const j = pivot.cols.indexOf(c);
        const v = j >= 0 ? pivot.data[i][j] : 0;
        o[c] = v;
        o.total = (o.total as number) + v;
      });
      return o;
    })
    .filter((o) => (o.total as number) > 0)
    .sort((a, b) => (b.total as number) - (a.total as number));
  return (
    <div className="card p-4" aria-label="Orders stuck over 6 hours by department">
      <h3 className="mb-2 text-sm font-bold">Orders stuck at a station for more than 6 hours</h3>
      <div className="h-72">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} layout="vertical" margin={{ left: 30, right: 8 }}>
            <CartesianGrid strokeDasharray="3 3" horizontal={false} />
            <XAxis type="number" tick={{ fontSize: 11 }} />
            <YAxis type="category" dataKey="dept" tick={{ fontSize: 11 }} width={120} />
            <Tooltip />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            {DWELL_COLS.map((c, k) => <Bar key={c} dataKey={c} stackId="a" fill={DWELL_COLORS[k]} />)}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
