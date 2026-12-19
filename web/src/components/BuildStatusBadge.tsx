import type { BuildState } from '../lib/useBuildStatus';
import { ageMinutes, fmtAge } from '../lib/format';

export default function BuildStatusBadge({ build, configured }: { build: BuildState; configured: boolean }) {
  if (!configured) {
    return <span className="rounded-full border border-slate-300 bg-slate-50 px-3 py-1 text-xs text-slate-600">GitHub not connected</span>;
  }
  const { run, tracking, error } = build;
  const waiting = tracking !== null && (!run || new Date(run.created_at).getTime() < tracking - 20_000);
  let dot = 'bg-slate-400';
  let text = 'No builds yet';
  let pulse = false;
  if (error && !run) {
    dot = 'bg-red-600';
    text = 'Build status unavailable';
  } else if (waiting) {
    dot = 'bg-blue-500';
    text = 'Waiting for GitHub to start the rebuild…';
    pulse = true;
  } else if (run) {
    const age = fmtAge(ageMinutes(run.created_at, Date.now()));
    if (run.status !== 'completed') {
      dot = 'bg-blue-500';
      pulse = true;
      text = `Rebuilding #${run.run_number} (${run.status === 'queued' ? 'queued' : 'running'})…`;
    } else if (run.conclusion === 'success') {
      dot = 'bg-emerald-500';
      text = `Build #${run.run_number} OK · ${age}`;
    } else {
      dot = 'bg-red-600';
      text = `Build #${run.run_number} ${run.conclusion ?? 'failed'} · ${age}`;
    }
  }
  const inner = (
    <>
      <span aria-hidden className={`h-2.5 w-2.5 rounded-full ${dot} ${pulse ? 'animate-pulse' : ''}`} />
      <span>{text}</span>
    </>
  );
  const cls = 'inline-flex items-center gap-2 rounded-full border border-slate-300 bg-white px-3 py-1 text-xs font-semibold text-slate-800';
  return run ? (
    <a className={`${cls} hover:bg-slate-50`} href={run.html_url} target="_blank" rel="noreferrer" aria-live="polite" title="Open this run on GitHub">
      {inner}
    </a>
  ) : (
    <span className={cls} aria-live="polite">{inner}</span>
  );
}
