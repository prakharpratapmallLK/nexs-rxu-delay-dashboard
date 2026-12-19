import type { ReactNode } from 'react';
import { useApp } from '../lib/context';
import PivotMatrixTable from './PivotMatrixTable';

export default function PivotCard({ id, children }: { id: string; children?: ReactNode }) {
  const { defs, pivots, selection, select } = useApp();
  const def = defs[id];
  const pivot = pivots[id];
  if (!def || !pivot) return null;
  return (
    <section className="card overflow-hidden" aria-label={def.title}>
      <header className="border-b border-slate-200 px-4 py-3">
        <h3 className="text-base font-bold">
          <span className="mr-2 rounded bg-slate-900 px-1.5 py-0.5 text-xs text-white">Pivot {id}</span>
          {def.title}
        </h3>
        <p className="text-xs text-slate-600">{def.subtitle} · click any cell, row or column to list the orders</p>
      </header>
      <PivotMatrixTable def={def} pivot={pivot} selection={selection} onSelect={select} />
      {children}
    </section>
  );
}
