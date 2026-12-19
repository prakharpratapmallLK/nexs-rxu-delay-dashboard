import type { Kpis, QuickFilter } from '../types';
import { fmtInt, fmtPct } from '../lib/format';

interface Props {
  kpis: Kpis;
  filtered: boolean;
  quick: QuickFilter | null;
  onQuick: (q: QuickFilter | null) => void;
}

interface Card {
  id: QuickFilter | 'wip';
  label: string;
  value: number;
  sub: string;
  tone: string;
  title: string;
}

export default function KpiStrip({ kpis, filtered, quick, onQuick }: Props) {
  const wip = kpis.totalWip;
  const cards: Card[] = [
    { id: 'wip', label: 'Total WIP', value: wip, sub: filtered ? 'matching current filters' : 'all orders in lens lab', tone: 'border-slate-300 text-slate-900', title: 'Every order line currently in the lens lab' },
    { id: 'fresh', label: 'Fresh orders', value: kpis.fresh, sub: `${fmtPct(kpis.fresh, wip)} of WIP`, tone: 'border-emerald-400 text-emerald-800', title: 'Status = Fresh' },
    { id: 'qcfail', label: 'QC Fail backlog', value: kpis.qcFailBacklog, sub: `${fmtInt(kpis.qcFailOnly)} fail + ${fmtInt(kpis.qcFailBacklog - kpis.qcFailOnly)} tray-making fail`, tone: 'border-red-400 text-red-800', title: 'Status = Fail or Tray Making fail' },
    { id: 'tray', label: 'Tray making', value: kpis.trayMaking, sub: 'fresh + fail', tone: 'border-violet-400 text-violet-800', title: 'Jit Group Status = TRAY MAKING / QC_FAIL:::TRAY MAKING' },
    { id: 'pdnm', label: 'Production done not marked', value: kpis.productionDoneNotMarked, sub: 'no RxU scan found', tone: 'border-amber-400 text-amber-800', title: 'Fitting ID not present in the RxU dump (station = SH)' },
    { id: 'critical', label: 'Critical delays', value: kpis.criticalDelays, sub: `${fmtInt(kpis.criticalDwellOver24h)} stuck >24 h at a station · ${fmtInt(kpis.customerAgeingOver2Days)} older than 2 days`, tone: 'border-orange-500 text-orange-800', title: 'Station dwell > 24 hrs OR customer ageing > 2 days' },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6" aria-label="Key indicators">
      {cards.map((c) => {
        const clickable = c.id !== 'wip';
        const active = quick === c.id;
        const body = (
          <>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">{c.label}</div>
            <div className={`tnum mt-1 text-3xl font-extrabold leading-none ${c.tone.split(' ').pop()}`}>{fmtInt(c.value)}</div>
            <div className="mt-1.5 text-[11px] leading-snug text-slate-600">{c.sub}</div>
          </>
        );
        const cls = `card border-l-4 px-3 py-3 text-left ${c.tone.split(' ')[0]} ${active ? 'ring-2 ring-blue-700' : ''}`;
        return clickable ? (
          <button
            key={c.id}
           
            title={`${c.title}. Click to ${active ? 'clear' : 'filter the whole dashboard to'} this.`}
            aria-pressed={active}
            onClick={() => onQuick(active ? null : (c.id as QuickFilter))}
            className={`${cls} transition hover:shadow-md`}
          >
            {body}
          </button>
        ) : (
          <div key={c.id} title={c.title} className={cls}>
            {body}
          </div>
        );
      })}
    </div>
  );
}
