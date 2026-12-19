import { useMemo } from 'react';
import { useApp } from '../lib/context';
import { matchesSelection } from '../lib/pivot';
import OrderDrilldownTable from './OrderDrilldownTable';

/** Shows the orders behind the clicked pivot cell if it belongs to one of `ids`. */
export default function SelectionDrilldown({ ids, always }: { ids: string[]; always?: boolean }) {
  const { rows, defs, selection, select } = useApp();
  const active = selection && ids.includes(selection.defId) ? selection : null;
  const list = useMemo(() => {
    if (!active) return rows;
    const def = defs[active.defId];
    return rows.filter((r) => matchesSelection(r, def, active.rowPath, active.col));
  }, [rows, defs, active]);
  if (!active && !always) return null;
  return (
    <OrderDrilldownTable
      rows={list}
      title={active ? active.title : 'Actionable orders (all orders matching the global filters)'}
      subtitle={active ? undefined : 'click a Pivot 7 cell to narrow down'}
      onClear={active ? () => select(null) : undefined}
      filenameBase={active ? `orders_pivot${active.defId}` : 'orders_filtered'}
    />
  );
}
