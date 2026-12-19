export type HeatMode = 'ageing' | 'dwell' | 'aging_hours';

export interface ViewDef {
  id: string;
  view: number;
  title: string;
  subtitle: string;
  rowFields: string[];
  colField: string;
  valueField: string;
  include: Record<string, string[]>;
  exclude: Record<string, string[]>;
  caps: Record<string, number>;
  heat?: HeatMode;
}

export interface PivotResult {
  rowFields: string[];
  colField: string;
  rows: string[][];
  cols: string[];
  data: number[][];
  rowTotals: number[];
  colTotals: number[];
  total: number;
}

/** One order line (a Net_Dump row). Field order matches payload.columns. */
export interface Row {
  fittingId: number | string | null;
  shippingPackageId: string | null;
  incrementId: number | string | null;
  currentStatus: string | null;
  lensType: string | null;
  orderAging: number | null;
  lastUpdateSince: number | null;
  createdAt: string | null;
  groupEffectiveStatus: string | null;
  jitGroupStatus: string | null;
  days: number | null;
  rxu: string | null;
  time: number | string | null;
  department: string | null;
  status: string | null;
  timeBucket: string | null;
  reassignment: string | null;
  failDays: number | string | null;
  freshDays: number | string | null;
  agingBucket: string | null;
}

export interface BucketMeta {
  id: string;
  label: string;
  status: string;
  homeCount?: number | null;
  total?: number | null;
  unique?: number;
  pages?: number;
  capped?: boolean;
  short?: boolean;
  error?: string | null;
}

export type NexsStatus = 'ok' | 'auth_expired' | 'error' | 'partial' | 'seed' | 'manual_upload' | 'unknown';

export interface Freshness {
  nexs: {
    status: NexsStatus;
    source: string | null;
    lastSuccessAt: string | null;
    lastAttemptAt: string | null;
    reportAsOn: string | null;
    facilityCode: string | null;
    rows: number | null;
    error: string | null;
    buckets: BucketMeta[];
  };
  rxu: {
    uploadedAt: string | null;
    fileName: string | null;
    rows: number;
    uniquePurchaseOrders: number;
    duplicatesIgnored: number;
  };
}

export interface Warning {
  code: string;
  level: 'error' | 'warn' | 'info';
  message: string;
}

export interface Kpis {
  totalWip: number;
  fresh: number;
  qcFailBacklog: number;
  qcFailOnly: number;
  trayMaking: number;
  productionDoneNotMarked: number;
  criticalDelays: number;
  criticalDwellOver24h: number;
  customerAgeingOver2Days: number;
  unknownStatus: number;
}

export interface Dimensions {
  days: number[];
  departments: string[];
  statuses: string[];
  jitGroupStatuses: string[];
  timeBuckets: string[];
  agingBuckets: string[];
}

export interface Payload {
  schemaVersion: number;
  meta: {
    runTimestampIst: string;
    runDate: string;
    builtAtUtc: string;
    excelCompat: boolean;
    createdAtBasis: string;
    rowCount: number;
    daysCap: number;
    thresholds: { nexsGreenHours: number; nexsAmberHours: number; rxuGreenHours: number; rxuAmberHours: number };
  };
  freshness: Freshness;
  warnings: Warning[];
  kpis: Kpis;
  dimensions: Dimensions;
  viewDefs: ViewDef[];
  pivots: Record<string, PivotResult>;
  columns: (keyof Row)[];
  rows: unknown[][];
  diagnostics: {
    rxuMatched: number;
    rxuUnmatched: number;
    unmappedStations: Record<string, number>;
  };
}

export type QuickFilter = 'fresh' | 'qcfail' | 'tray' | 'pdnm' | 'critical';

export interface GlobalFilters {
  jit: string[];
  status: string[];
  dept: string[];
  days: string[];
  quick: QuickFilter | null;
}

export const EMPTY_FILTERS: GlobalFilters = { jit: [], status: [], dept: [], days: [], quick: null };

/** A clicked pivot cell / row / column / total. `rowPath`/`col` null => whole axis. */
export interface Selection {
  defId: string;
  rowPath: string[] | null;
  col: string | null;
  title: string;
}
