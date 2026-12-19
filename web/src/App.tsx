import { useCallback, useEffect, useMemo, useState } from 'react';
import { EMPTY_FILTERS, type GlobalFilters, type Payload, type Selection } from './types';
import { Ctx } from './lib/context';
import { applyGlobalFilters, computePivot, hydrateRows } from './lib/pivot';
import { kpisFromRows } from './lib/kpi';
import { isConfigured, loadConfig, type GhConfig } from './lib/github';
import { useBuildStatus } from './lib/useBuildStatus';
import KpiStrip from './components/KpiStrip';
import FreshnessBar from './components/FreshnessBar';
import WarningsBanner from './components/WarningsBanner';
import GlobalFiltersBar from './components/GlobalFilters';
import ShiftUpdateDrawer from './components/ShiftUpdateDrawer';
import BuildStatusBadge from './components/BuildStatusBadge';
import { AgeingAndDrilldown, DepartmentBottleneck, ExecutiveSummary, FreshWip, QcFailAndFresh } from './views/Views';

const TABS = [
  { id: 'view-1', label: '1 · Shift summary', C: ExecutiveSummary },
  { id: 'view-2', label: '2 · Department bottlenecks', C: DepartmentBottleneck },
  { id: 'view-3', label: '3 · QC fail & fresh', C: QcFailAndFresh },
  { id: 'view-4', label: '4 · Fresh WIP', C: FreshWip },
  { id: 'view-5', label: '5 · Ageing & drill-down', C: AgeingAndDrilldown },
];

async function fetchPayload(): Promise<Payload> {
  const res = await fetch(`./data/dashboard_payload.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Could not load dashboard_payload.json (HTTP ${res.status})`);
  return (await res.json()) as Payload;
}

export default function App() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filters, setFilters] = useState<GlobalFilters>(EMPTY_FILTERS);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [tab, setTab] = useState(() => (TABS.some((t) => `#${t.id}` === location.hash) ? location.hash.slice(1) : 'view-1'));
  const [drawer, setDrawer] = useState(false);
  const [cfg, setCfg] = useState<GhConfig>(() => loadConfig());

  const load = useCallback(async () => {
    try {
      setPayload(await fetchPayload());
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => void load(), [load]);

  // after a rebuild: reload until the new payload has actually been deployed (Pages/CDN lag)
  const builtAt = payload?.meta.builtAtUtc;
  const build = useBuildStatus(cfg, () => {
    let tries = 0;
    const attempt = async () => {
      try {
        const p = await fetchPayload();
        if (p.meta.builtAtUtc !== builtAt || tries >= 6) return setPayload(p);
      } catch { /* retry */ }
      tries++;
      setTimeout(attempt, 5000);
    };
    void attempt();
  });

  useEffect(() => {
    const h = () => TABS.some((t) => `#${t.id}` === location.hash) && setTab(location.hash.slice(1));
    window.addEventListener('hashchange', h);
    return () => window.removeEventListener('hashchange', h);
  }, []);

  const allRows = useMemo(() => (payload ? hydrateRows(payload.columns, payload.rows) : []), [payload]);
  const cap = payload?.meta.daysCap ?? 13;
  const baseRows = useMemo(() => applyGlobalFilters(allRows, { ...filters, quick: null }, cap), [allRows, filters, cap]);
  const rows = useMemo(() => applyGlobalFilters(baseRows, { ...EMPTY_FILTERS, quick: filters.quick }, cap), [baseRows, filters.quick, cap]);
  const defs = useMemo(() => Object.fromEntries((payload?.viewDefs ?? []).map((d) => [d.id, d])), [payload]);
  const pivots = useMemo(
    () => (payload ? Object.fromEntries(payload.viewDefs.map((d) => [d.id, computePivot(rows, d, payload.dimensions)])) : {}),
    [payload, rows],
  );
  const kpis = useMemo(() => kpisFromRows(baseRows), [baseRows]);
  const filtered = filters.jit.length + filters.status.length + filters.dept.length + filters.days.length > 0;

  if (!payload) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        {loadError ? (
          <div className="card max-w-md p-6 text-center" role="alert">
            <p className="font-bold text-red-800">{loadError}</p>
            <p className="mt-2 text-sm text-slate-600">Run the “Update dashboard” workflow once so the payload exists.</p>
            <button className="btn-primary mt-4" onClick={() => void load()}>Retry</button>
          </div>
        ) : (
          <p className="animate-pulse text-slate-600">Loading dashboard…</p>
        )}
      </div>
    );
  }

  const Active = (TABS.find((t) => t.id === tab) ?? TABS[0]).C;
  const setFiltersClear = (f: GlobalFilters) => {
    setFilters(f);
    setSelection(null);
  };

  return (
    <Ctx.Provider value={{ rows, dims: payload.dimensions, defs, pivots, selection, select: setSelection, daysCap: cap }}>
      <header className="border-b border-slate-200 bg-slate-900 text-white">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div>
            <h1 className="text-lg font-extrabold tracking-tight">NexS &amp; RxU Delay Monitor</h1>
            <p className="text-xs text-slate-300">Lens lab WIP · {payload.freshness.nexs.facilityCode ?? 'facility n/a'} · {payload.meta.rowCount.toLocaleString('en-IN')} order lines</p>
          </div>
          <div className="flex items-center gap-3">
            <BuildStatusBadge build={build} configured={isConfigured(cfg)} />
            <button className="btn bg-white text-slate-900 hover:bg-slate-100" onClick={() => setDrawer(true)}>⬆ Shift update</button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1600px] space-y-4 px-4 pb-16 pt-4 sm:px-6">
        <WarningsBanner payload={payload} onOpenUpdate={() => setDrawer(true)} />
        <FreshnessBar payload={payload} />
        <KpiStrip kpis={kpis} filtered={filtered} quick={filters.quick} onQuick={(quick) => setFiltersClear({ ...filters, quick })} />
        <GlobalFiltersBar dims={payload.dimensions} daysCap={cap} value={filters} onChange={setFiltersClear} shown={rows.length} total={allRows.length} />

        <nav className="flex flex-wrap gap-1 border-b border-slate-300" role="tablist" aria-label="Views">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => {
                location.hash = t.id;
                setTab(t.id);
                setSelection(null);
              }}
              className={`-mb-px rounded-t-lg border border-b-0 px-4 py-2 text-sm font-semibold ${tab === t.id ? 'border-slate-300 bg-white text-blue-800' : 'border-transparent text-slate-600 hover:text-slate-900'}`}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <Active />

        <footer className="pt-4 text-center text-xs text-slate-500">
          Calculated {payload.meta.runTimestampIst.replace('T', ' ').slice(0, 16)} IST · Days = run date − UTC date of Created At ({payload.meta.createdAtBasis}) · pivots re-computed in your browser
        </footer>
      </main>

      <ShiftUpdateDrawer open={drawer} onClose={() => setDrawer(false)} cfg={cfg} setCfg={setCfg} build={build} nexsStatus={payload.freshness.nexs.status} />
    </Ctx.Provider>
  );
}
