import type { Kpis, Row } from '../types';
import { PDNM_TIME } from './pivot';

/** Same definitions as scripts/process_delays.kpis_from(). */
export function kpisFromRows(rows: Row[]): Kpis {
  let fresh = 0, fail = 0, trayFail = 0, tray = 0, pdnm = 0, dwell24 = 0, age2 = 0, critical = 0, unknown = 0;
  for (const r of rows) {
    if (r.status === 'Fresh') fresh++;
    else if (r.status === 'Fail') fail++;
    else if (r.status === 'Unknown') unknown++;
    if (r.status === 'Tray Making fail') trayFail++;
    if (r.status === 'Tray Making Fresh' || r.status === 'Tray Making fail') tray++;
    if (r.timeBucket === PDNM_TIME) pdnm++;
    const d = r.timeBucket === '25-48 Hrs' || r.timeBucket === '49-70 Hrs' || r.timeBucket === '>70 Hrs';
    const a = r.days !== null && r.days > 2;
    if (d) dwell24++;
    if (a) age2++;
    if (d || a) critical++;
  }
  return {
    totalWip: rows.length,
    fresh,
    qcFailBacklog: fail + trayFail,
    qcFailOnly: fail,
    trayMaking: tray,
    productionDoneNotMarked: pdnm,
    criticalDelays: critical,
    criticalDwellOver24h: dwell24,
    customerAgeingOver2Days: age2,
    unknownStatus: unknown,
  };
}
