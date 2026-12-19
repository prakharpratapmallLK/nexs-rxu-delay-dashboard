import { createContext, useContext } from 'react';
import type { Dimensions, PivotResult, Row, Selection, ViewDef } from '../types';

export interface AppCtx {
  /** Rows after global filters. */
  rows: Row[];
  dims: Dimensions;
  defs: Record<string, ViewDef>;
  pivots: Record<string, PivotResult>;
  selection: Selection | null;
  select: (s: Selection | null) => void;
  daysCap: number;
}

export const Ctx = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp outside provider');
  return v;
}
