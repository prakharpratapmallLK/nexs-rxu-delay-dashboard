import { useEffect, useState } from 'react';
import type { Payload } from '../types';
import { ageHealth, ageMinutes, fmtAge, fmtIst, HEALTH_CLASSES, type Health } from '../lib/format';

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

function Badge({ health, title, line1, line2 }: { health: Health; title: string; line1: string; line2?: string }) {
  const c = HEALTH_CLASSES[health];
  return (
    <div className={`flex min-w-[15rem] flex-1 items-start gap-2.5 rounded-lg border px-3 py-2 ${c.chip}`}>
      <span aria-hidden className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${c.dot}`} />
      <div className="min-w-0">
        <div className="text-[11px] font-semibold uppercase tracking-wide opacity-80">{title}</div>
        <div className="text-sm font-bold leading-tight">{line1}</div>
        {line2 && <div className="truncate text-xs opacity-90">{line2}</div>}
      </div>
    </div>
  );
}

export default function FreshnessBar({ payload }: { payload: Payload }) {
  const now = useNow();
  const { freshness: f, meta } = payload;
  const t = meta.thresholds;

  // --- NexS
  const nexs = f.nexs;
  const nAge = ageMinutes(nexs.lastSuccessAt, now);
  let nHealth: Health = ageHealth(nAge, t.nexsGreenHours, t.nexsAmberHours);
  let nLine = nAge === null ? 'No live sync yet' : fmtAge(nAge);
  if (nexs.status === 'auth_expired') {
    nHealth = 'red';
    nLine = `Cookie expired${nAge !== null ? ` · data ${fmtAge(nAge).replace(' ago', '')} old` : ''}`;
  } else if (nexs.status === 'error' || nexs.status === 'partial') {
    nHealth = 'red';
    nLine = `Last sync failed${nAge !== null ? ` · data ${fmtAge(nAge).replace(' ago', '')} old` : ''}`;
  } else if (nexs.status === 'seed') {
    nHealth = 'amber';
    nLine = 'Seed data (no live sync yet)';
  }
  const nSub = [
    nexs.lastSuccessAt ? `${nexs.status === 'manual_upload' ? 'Manual upload' : 'API sync'} ${fmtIst(nexs.lastSuccessAt)}` : null,
    nexs.reportAsOn ? `report as on ${nexs.reportAsOn}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  // --- RxU
  const rAge = ageMinutes(f.rxu.uploadedAt, now);
  const rHealth = ageHealth(rAge, t.rxuGreenHours, t.rxuAmberHours);
  const rLine = f.rxu.uploadedAt ? fmtAge(rAge) : 'Upload time unknown';
  const rSub = `${f.rxu.uniquePurchaseOrders.toLocaleString('en-IN')} POs${f.rxu.fileName ? ` · ${f.rxu.fileName}` : ''}${f.rxu.uploadedAt ? ` · ${fmtIst(f.rxu.uploadedAt)}` : ''}`;

  // --- pipeline
  const bAge = ageMinutes(meta.builtAtUtc, now);
  const bHealth = ageHealth(bAge, t.nexsGreenHours, t.nexsAmberHours);

  return (
    <div className="flex flex-wrap gap-3" aria-label="Data freshness">
      <Badge health={nHealth} title="Last NexS API sync" line1={nLine} line2={nSub} />
      <Badge health={rHealth} title="Last RxU CSV upload" line1={rLine} line2={rSub} />
      <Badge
        health={bHealth}
        title="Last pipeline build"
        line1={fmtAge(bAge)}
        line2={`Calculated at ${meta.runTimestampIst.slice(0, 16).replace('T', ' ')} IST${meta.excelCompat ? ' · Excel-compat' : ''}`}
      />
    </div>
  );
}
