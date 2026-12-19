import { useEffect, useState } from 'react';
import type { NexsStatus } from '../types';
import {
  clearConfig, detectRepo, dispatchWorkflow, getRepo, isConfigured, putFile, saveConfig,
  type GhConfig, type RepoInfo,
} from '../lib/github';
import { parseNexsFile, parseRxuFile, type NexsPreview, type RxuPreview } from '../lib/upload';
import type { BuildState } from '../lib/useBuildStatus';
import { fmtInt } from '../lib/format';
import BuildStatusBadge from './BuildStatusBadge';
import Dropzone from './Dropzone';

interface Props {
  open: boolean;
  onClose: () => void;
  cfg: GhConfig;
  setCfg: (c: GhConfig) => void;
  build: BuildState;
  nexsStatus: NexsStatus;
}

type Msg = { kind: 'ok' | 'err' | 'info'; text: string } | null;

const MsgBox = ({ m }: { m: Msg }) =>
  m ? (
    <div
      role={m.kind === 'err' ? 'alert' : 'status'}
      className={`mt-3 rounded-lg border px-3 py-2 text-sm ${m.kind === 'err' ? 'border-red-300 bg-red-50 text-red-900' : m.kind === 'ok' ? 'border-emerald-300 bg-emerald-50 text-emerald-900' : 'border-blue-200 bg-blue-50 text-blue-900'}`}
    >
      {m.text}
    </div>
  ) : null;

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="mb-3 flex items-center gap-2 text-sm font-bold">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-slate-900 text-xs text-white">{n}</span>
        {title}
      </h3>
      {children}
    </section>
  );
}

export default function ShiftUpdateDrawer({ open, onClose, cfg, setCfg, build, nexsStatus }: Props) {
  const [draft, setDraft] = useState<GhConfig>(cfg);
  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [connMsg, setConnMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [rxu, setRxu] = useState<RxuPreview | null>(null);
  const [rxuMsg, setRxuMsg] = useState<Msg>(null);
  const [nexs, setNexs] = useState<NexsPreview | null>(null);
  const [nexsMsg, setNexsMsg] = useState<Msg>(null);
  const [syncMsg, setSyncMsg] = useState<Msg>(null);

  const configured = isConfigured(cfg);
  const nexsProblem = nexsStatus === 'auth_expired' || nexsStatus === 'error' || nexsStatus === 'partial';

  useEffect(() => setDraft(cfg), [cfg]);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [open, onClose]);

  // silently verify the saved token whenever the drawer opens
  useEffect(() => {
    if (!open || !configured || repo) return;
    getRepo(cfg).then(setRepo).catch((e: Error) => setConnMsg({ kind: 'err', text: e.message }));
  }, [open, configured, cfg, repo]);

  const saveAndTest = async () => {
    const next = { owner: draft.owner.trim(), repo: draft.repo.trim(), token: draft.token.trim() };
    setBusy('conn');
    setConnMsg(null);
    try {
      const info = await getRepo(next);
      if (info.permissions && info.permissions.push === false) throw new Error('Token can read this repo but cannot write (needs Contents: Read & write).');
      saveConfig(next);
      setCfg(next);
      setRepo(info);
      setConnMsg({ kind: 'ok', text: `Connected to ${info.full_name} (branch “${info.default_branch}”).` });
    } catch (e) {
      setConnMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const forget = () => {
    clearConfig();
    const g = detectRepo() ?? { owner: '', repo: '' };
    const blank = { ...g, token: '' };
    setCfg(blank);
    setDraft(blank);
    setRepo(null);
    setConnMsg({ kind: 'info', text: 'Token removed from this browser.' });
  };

  const branchOf = async (): Promise<string> => {
    if (repo) return repo.default_branch;
    const info = await getRepo(cfg);
    setRepo(info);
    return info.default_branch;
  };

  const onRxuFile = async (f: File) => {
    setBusy('rxu-read');
    setRxuMsg(null);
    setRxu(await parseRxuFile(f));
    setBusy(null);
  };

  const commitRxu = async () => {
    if (!rxu?.csv) return;
    setBusy('rxu');
    setRxuMsg(null);
    try {
      const branch = await branchOf();
      const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
      // meta first (not a workflow trigger), then the CSV (push trigger) -> exactly one run
      await putFile(cfg, 'data/raw/rxu_meta.json', JSON.stringify({ uploadedAt: now, fileName: rxu.fileName, rows: rxu.rows }, null, 2) + '\n', 'chore: RxU upload metadata', branch);
      await putFile(cfg, 'data/raw/rxu_dump.csv', rxu.csv, `data: RxU dump (${rxu.uniquePOs} POs) via dashboard`, branch);
      build.track(Date.now());
      setRxuMsg({ kind: 'ok', text: 'Committed. GitHub Actions is recalculating - the dashboard reloads itself when the build finishes (~1-2 min).' });
      setRxu(null);
    } catch (e) {
      setRxuMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const onNexsFile = async (f: File) => {
    setBusy('nexs-read');
    setNexsMsg(null);
    setNexs(await parseNexsFile(f));
    setBusy(null);
  };

  const commitNexs = async () => {
    if (!nexs?.json) return;
    setBusy('nexs');
    setNexsMsg(null);
    try {
      const branch = await branchOf();
      const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
      await putFile(
        cfg,
        'data/raw/nexs_meta.json',
        JSON.stringify({ status: 'manual_upload', source: 'manual-upload', lastAttemptAt: now, lastSuccessAt: now, reportAsOn: nexs.reportAsOn, facilityCode: null, rows: nexs.rows, buckets: [], error: null, fileName: nexs.fileName }, null, 2) + '\n',
        'chore: NexS manual upload metadata',
        branch,
      );
      await putFile(cfg, 'data/raw/nexs_dump.json', nexs.json, `data: NexS dump (${nexs.rows} rows, manual upload) via dashboard`, branch);
      build.track(Date.now());
      setNexsMsg({ kind: 'ok', text: 'Committed. Rebuild started.' });
      setNexs(null);
    } catch (e) {
      setNexsMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const syncNow = async () => {
    setBusy('sync');
    setSyncMsg(null);
    try {
      const branch = await branchOf();
      await dispatchWorkflow(cfg, branch, true);
      build.track(Date.now());
      setSyncMsg({ kind: 'ok', text: 'Triggered. The workflow fetches NexS, recalculates and redeploys.' });
    } catch (e) {
      setSyncMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  if (!open) return null;
  const locked = !configured;

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Shift update">
      <button className="absolute inset-0 bg-slate-900/50" aria-label="Close" onClick={onClose} />
      <aside className="relative flex h-full w-full max-w-xl flex-col overflow-hidden bg-slate-50 shadow-2xl">
        <header className="flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3">
          <div>
            <h2 className="text-lg font-extrabold">Shift update</h2>
            <p className="text-xs text-slate-600">Upload the RxU dump · refresh NexS · rebuild the dashboard</p>
          </div>
          <div className="flex items-center gap-2">
            <BuildStatusBadge build={build} configured={configured} />
            <button className="btn-ghost !px-2.5" onClick={onClose} aria-label="Close drawer">✕</button>
          </div>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <Section n={1} title="GitHub connection (one-time per browser)">
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs font-semibold text-slate-700">
                Owner
                <input className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal" value={draft.owner} onChange={(e) => setDraft({ ...draft, owner: e.target.value })} autoComplete="off" />
              </label>
              <label className="text-xs font-semibold text-slate-700">
                Repository
                <input className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal" value={draft.repo} onChange={(e) => setDraft({ ...draft, repo: e.target.value })} autoComplete="off" />
              </label>
            </div>
            <label className="mt-2 block text-xs font-semibold text-slate-700">
              Fine-grained personal access token
              <input type="password" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm font-normal" value={draft.token} onChange={(e) => setDraft({ ...draft, token: e.target.value })} placeholder="github_pat_…" autoComplete="off" spellCheck={false} />
            </label>
            <p className="mt-2 text-xs text-slate-600">
              Scope it to <strong>only this repository</strong> with <strong>Contents: Read &amp; write</strong> and <strong>Actions: Read &amp; write</strong>.{' '}
              <a className="font-semibold text-blue-700 underline" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">Create one</a>. It is stored only in this browser (localStorage) - don’t use it on a shared PC.
            </p>
            <div className="mt-3 flex gap-2">
              <button className="btn-primary" onClick={saveAndTest} disabled={busy === 'conn' || !draft.owner || !draft.repo || !draft.token}>
                {busy === 'conn' ? 'Testing…' : 'Save & test'}
              </button>
              {configured && <button className="btn-danger" onClick={forget}>Forget token</button>}
            </div>
            <MsgBox m={connMsg} />
            {repo && !repo.private && (
              <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                <strong>This repository is public.</strong> The raw dumps in <code>data/raw</code> and the published dashboard are readable by anyone. Use a private repository (GitHub Pages on private repos needs a paid plan, and the published site is still public unless you use Enterprise access control).
              </div>
            )}
          </Section>

          <Section n={2} title="RxU dump (3× per shift)">
            <Dropzone accept=".csv,.xlsx,.xlsm,text/csv" title="Drop the RxU export here, or click to choose" hint=".csv or .xlsx · needs Purchase Order#, JS, JS Date, JS Time, Date Received" onFile={onRxuFile} disabled={locked} busy={busy === 'rxu-read'} />
            {locked && <p className="mt-2 text-xs text-slate-500">Connect GitHub above to enable uploads.</p>}
            {rxu && (
              <div className="mt-3 text-sm">
                <div className="font-semibold">{rxu.fileName}</div>
                {rxu.errors.map((e) => (
                  <div key={e} role="alert" className="mt-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-red-900">{e}</div>
                ))}
                {!rxu.errors.length && (
                  <>
                    <dl className="mt-2 grid grid-cols-4 gap-2 text-center">
                      {[['Rows', fmtInt(rxu.rows)], ['Unique POs', fmtInt(rxu.uniquePOs)], ['Duplicates', fmtInt(rxu.duplicates)], ['JS dates', `${rxu.minJsDate?.slice(5) ?? '?'} → ${rxu.maxJsDate?.slice(5) ?? '?'}`]].map(([k, v]) => (
                        <div key={k} className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5">
                          <dt className="text-[10px] font-semibold uppercase text-slate-500">{k}</dt>
                          <dd className="tnum text-sm font-bold">{v}</dd>
                        </div>
                      ))}
                    </dl>
                    {rxu.warnings.map((w) => (
                      <div key={w} className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-950">⚠ {w}</div>
                    ))}
                    <div className="mt-2 overflow-x-auto rounded-lg border border-slate-200">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50"><tr>{Object.keys(rxu.sample[0] ?? {}).map((h) => <th key={h} className="px-2 py-1 text-left font-semibold">{h}</th>)}</tr></thead>
                        <tbody>{rxu.sample.map((r, i) => <tr key={i} className="border-t border-slate-100">{Object.values(r).map((v, j) => <td key={j} className="px-2 py-1 font-mono">{v}</td>)}</tr>)}</tbody>
                      </table>
                    </div>
                    <p className="mt-2 text-xs text-slate-600">Only these 6 columns are committed - customer and patient names are dropped.</p>
                    <button className="btn-primary mt-3 w-full" onClick={commitRxu} disabled={busy === 'rxu'}>
                      {busy === 'rxu' ? 'Committing…' : `Commit ${fmtInt(rxu.rows)} rows & rebuild dashboard`}
                    </button>
                  </>
                )}
              </div>
            )}
            <MsgBox m={rxuMsg} />
          </Section>

          <Section n={3} title="NexS dump">
            <button className="btn-primary w-full" onClick={syncNow} disabled={locked || busy === 'sync'}>
              {busy === 'sync' ? 'Triggering…' : 'Sync NexS API now'}
            </button>
            <p className="mt-2 text-xs text-slate-600">Runs the workflow immediately (fetch NexS → recalculate → redeploy). The scheduled runs do this automatically 3× per shift.</p>
            <MsgBox m={syncMsg} />

            <details className="mt-4 rounded-lg border border-slate-200 bg-white" open={nexsProblem}>
              <summary className={`cursor-pointer px-3 py-2 text-sm font-semibold ${nexsProblem ? 'text-red-800' : ''}`}>
                {nexsProblem ? '⛔ Cookie expired — upload a NexS dump manually' : 'Manual NexS dump upload (fallback)'}
              </summary>
              <div className="border-t border-slate-200 p-3">
                <Dropzone accept=".json,.csv,.xlsx,application/json" title="Drop the nexs-jit-dumper export here" hint=".json, .csv or .xlsx from the Chrome extension (all 8 buckets)" onFile={onNexsFile} disabled={locked} busy={busy === 'nexs-read'} />
                {nexs && (
                  <div className="mt-3 text-sm">
                    <div className="font-semibold">{nexs.fileName} · <span className="tnum">{fmtInt(nexs.rows)}</span> records</div>
                    {nexs.errors.map((e) => <div key={e} role="alert" className="mt-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-red-900">{e}</div>)}
                    {nexs.warnings.map((w) => <div key={w} className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-950">⚠ {w}</div>)}
                    {!nexs.errors.length && (
                      <button className="btn-primary mt-3 w-full" onClick={commitNexs} disabled={busy === 'nexs'}>
                        {busy === 'nexs' ? 'Committing…' : `Commit ${fmtInt(nexs.rows)} NexS rows & rebuild`}
                      </button>
                    )}
                  </div>
                )}
                <MsgBox m={nexsMsg} />
              </div>
            </details>
          </Section>
        </div>
      </aside>
    </div>
  );
}
