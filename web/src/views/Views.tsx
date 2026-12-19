import PivotCard from '../components/PivotCard';
import SelectionDrilldown from '../components/SelectionDrilldown';
import { AgeingByStatusChart, DeptDwellChart } from '../components/Charts';
import { useApp } from '../lib/context';

export function ExecutiveSummary() {
  const { pivots } = useApp();
  return (
    <div className="space-y-4">
      <PivotCard id="1A" />
      {pivots['1A'] && <AgeingByStatusChart pivot={pivots['1A']} />}
      <PivotCard id="1B" />
      <SelectionDrilldown ids={['1A', '1B']} />
    </div>
  );
}

export function DepartmentBottleneck() {
  const { pivots } = useApp();
  return (
    <div className="space-y-4">
      <PivotCard id="2" />
      {pivots['2'] && <DeptDwellChart pivot={pivots['2']} />}
      <SelectionDrilldown ids={['2']} />
    </div>
  );
}

export function QcFailAndFresh() {
  return (
    <div className="space-y-4">
      <PivotCard id="3" />
      <PivotCard id="4" />
      <SelectionDrilldown ids={['3', '4']} />
    </div>
  );
}

export function FreshWip() {
  return (
    <div className="space-y-4">
      <PivotCard id="5" />
      <SelectionDrilldown ids={['5']} />
    </div>
  );
}

export function AgeingAndDrilldown() {
  return (
    <div className="space-y-4">
      <PivotCard id="6" />
      <PivotCard id="7" />
      <SelectionDrilldown ids={['6', '7']} always />
    </div>
  );
}
