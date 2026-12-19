import { Fragment, type KeyboardEvent } from 'react';
import type { HeatMode, PivotResult, Selection, ViewDef } from '../types';
import { fmtInt } from '../lib/format';

interface Props {
  def: ViewDef;
  pivot: PivotResult;
  selection: Selection | null;
  onSelect: (s: Selection | null) => void;
}

/** Colour of a cell: hue by column severity (or Day>2 rule), alpha by sqrt(count / max). */
function cellColors(v: number, max: number, colIdx: number, nCols: number, col: string, heat?: HeatMode) {
  if (v === 0 || max === 0) return { bg: 'transparent', fg: '#94a3b8' };
  const a = 0.1 + 0.8 * Math.sqrt(v / max);
  let hue = 217; // blue
  let sat = 85;
  if (heat === 'ageing') {
    const d = /^(\d+)/.exec(col);
    if (d && Number(d[1]) > 2) {
      hue = Number(d[1]) > 4 ? 0 : 24; // day 3-4 orange, 5+ red
      sat = 90;
    }
  } else if (heat === 'dwell' || heat === 'aging_hours') {
    const s = nCols > 1 ? colIdx / (nCols - 1) : 0;
    hue = Math.round(150 - 150 * s); // green -> red
    sat = 80;
  }
  return { bg: `hsla(${hue}, ${sat}%, 42%, ${a.toFixed(3)})`, fg: a > 0.5 ? '#ffffff' : '#0f172a' };
}

const colHeaderTint = (col: string, heat?: HeatMode) => {
  if (heat !== 'ageing') return '';
  const d = /^(\d+)/.exec(col);
  return d && Number(d[1]) > 2 ? 'text-red-800' : '';
};

export default function PivotMatrixTable({ def, pivot, selection, onSelect }: Props) {
  const { rows, cols, data, rowTotals, colTotals, total } = pivot;
  const two = def.rowFields.length === 2;
  const max = data.reduce((m, r) => Math.max(m, ...r), 0);

  const isSel = (rp: string[] | null, col: string | null) =>
    selection?.defId === def.id &&
    JSON.stringify(selection.rowPath) === JSON.stringify(rp) &&
    selection.col === col;

  const pick = (rp: string[] | null, col: string | null) => {
    if (isSel(rp, col)) return onSelect(null);
    const rowTxt = rp ? rp.join(' › ') : 'All';
    onSelect({
      defId: def.id,
      rowPath: rp,
      col,
      title: `${def.title} — ${rowTxt}${col !== null ? ` × ${def.colField === 'Days' ? 'Day ' : ''}${col}` : ''}`,
    });
  };

  const keyAct = (fn: () => void) => (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn();
    }
  };

  if (!rows.length) {
    return <p className="px-4 py-10 text-center text-sm text-slate-500">No orders match the current filters.</p>;
  }

  // 2-level rows: parent subtotal row followed by its children
  const parents: string[] = [];
  if (two) for (const r of rows) if (!parents.includes(r[0])) parents.push(r[0]);

  const renderCells = (vals: number[], rp: string[]) =>
    vals.map((v, j) => {
      const { bg, fg } = cellColors(v, max, j, cols.length, cols[j], def.heat);
      const sel = isSel(rp, cols[j]);
      return (
        <td
          key={cols[j]}
          role="button"
          tabIndex={v ? 0 : -1}
          aria-label={`${rp.join(' ')} ${cols[j]}: ${v}`}
          onClick={() => v && pick(rp, cols[j])}
          onKeyDown={keyAct(() => v && pick(rp, cols[j]))}
          className={`tnum cursor-pointer border border-slate-200 px-2 py-1.5 text-right text-xs font-medium ${sel ? 'ring-2 ring-inset ring-blue-700' : 'hover:brightness-95'} ${v ? '' : 'cursor-default'}`}
          style={{ background: bg, color: fg }}
        >
          {v ? fmtInt(v) : '·'}
        </td>
      );
    });

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="bg-slate-50">
            <th className="sticky left-0 z-10 min-w-[11rem] border border-slate-200 bg-slate-50 px-2 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">
              {def.rowFields.join(' › ')}
            </th>
            {cols.map((c) => (
              <th
                key={c}
                role="button"
                tabIndex={0}
                onClick={() => pick(null, c)}
                onKeyDown={keyAct(() => pick(null, c))}
                className={`tnum cursor-pointer whitespace-nowrap border border-slate-200 px-2 py-2 text-right text-xs font-semibold hover:bg-slate-100 ${colHeaderTint(c, def.heat)} ${isSel(null, c) ? 'bg-blue-100' : ''}`}
                title={`Show all orders in column ${c}`}
              >
                {def.colField === 'Days' ? `Day ${c}` : c}
              </th>
            ))}
            <th className="border border-slate-200 bg-slate-100 px-2 py-2 text-right text-xs font-semibold uppercase text-slate-700">Total</th>
          </tr>
        </thead>
        <tbody>
          {(two ? parents : rows.map((r) => r[0])).map((p) => {
            const children = two ? rows.map((r, i) => ({ r, i })).filter(({ r }) => r[0] === p) : [];
            if (!two) {
              const i = rows.findIndex((r) => r[0] === p);
              return (
                <tr key={p}>
                  <th
                    role="button"
                    tabIndex={0}
                    onClick={() => pick([p], null)}
                    onKeyDown={keyAct(() => pick([p], null))}
                    className={`sticky left-0 z-10 cursor-pointer whitespace-nowrap border border-slate-200 bg-white px-2 py-1.5 text-left text-xs font-semibold hover:bg-slate-50 ${isSel([p], null) ? 'bg-blue-100' : ''}`}
                  >
                    {p || '(blank)'}
                  </th>
                  {renderCells(data[i], [p])}
                  <td
                    role="button"
                    tabIndex={0}
                    onClick={() => pick([p], null)}
                    onKeyDown={keyAct(() => pick([p], null))}
                    className="tnum cursor-pointer border border-slate-200 bg-slate-100 px-2 py-1.5 text-right text-xs font-bold"
                  >
                    {fmtInt(rowTotals[i])}
                  </td>
                </tr>
              );
            }
            const sub = cols.map((_, j) => children.reduce((a, { i }) => a + data[i][j], 0));
            const subTotal = children.reduce((a, { i }) => a + rowTotals[i], 0);
            return (
              <Fragment key={p}>
                <tr className="bg-slate-100">
                  <th
                    role="button"
                    tabIndex={0}
                    onClick={() => pick([p], null)}
                    onKeyDown={keyAct(() => pick([p], null))}
                    className={`sticky left-0 z-10 cursor-pointer whitespace-nowrap border border-slate-200 bg-slate-100 px-2 py-1.5 text-left text-xs font-bold hover:bg-slate-200 ${isSel([p], null) ? 'bg-blue-100' : ''}`}
                  >
                    {p || '(blank)'}
                  </th>
                  {sub.map((v, j) => (
                    <td key={cols[j]} className="tnum border border-slate-200 px-2 py-1.5 text-right text-xs font-bold text-slate-700">
                      {v ? fmtInt(v) : ''}
                    </td>
                  ))}
                  <td className="tnum border border-slate-200 px-2 py-1.5 text-right text-xs font-bold">{fmtInt(subTotal)}</td>
                </tr>
                {children.map(({ r, i }) => (
                  <tr key={r.join('|')}>
                    <th
                      role="button"
                      tabIndex={0}
                      onClick={() => pick(r, null)}
                      onKeyDown={keyAct(() => pick(r, null))}
                      className={`sticky left-0 z-10 cursor-pointer whitespace-nowrap border border-slate-200 bg-white py-1.5 pl-6 pr-2 text-left text-xs font-medium hover:bg-slate-50 ${isSel(r, null) ? 'bg-blue-100' : ''}`}
                    >
                      {r[1] || '(blank)'}
                    </th>
                    {renderCells(data[i], r)}
                    <td className="tnum border border-slate-200 bg-slate-50 px-2 py-1.5 text-right text-xs font-bold">{fmtInt(rowTotals[i])}</td>
                  </tr>
                ))}
              </Fragment>
            );
          })}
        </tbody>
        <tfoot>
          <tr className="bg-slate-100 font-bold">
            <th
              role="button"
              tabIndex={0}
              onClick={() => pick(null, null)}
              onKeyDown={keyAct(() => pick(null, null))}
              className="sticky left-0 z-10 cursor-pointer border border-slate-200 bg-slate-100 px-2 py-2 text-left text-xs uppercase hover:bg-slate-200"
            >
              Grand total
            </th>
            {colTotals.map((v, j) => (
              <td key={cols[j]} className="tnum border border-slate-200 px-2 py-2 text-right text-xs">
                {fmtInt(v)}
              </td>
            ))}
            <td className="tnum border border-slate-200 px-2 py-2 text-right text-xs">{fmtInt(total)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
