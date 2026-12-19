/** Minimal GitHub REST client used by the Shift Update Drawer (Contents + Actions APIs). */

export interface GhConfig {
  owner: string;
  repo: string;
  token: string;
}

const KEY = 'nexs-dash:gh:v1';
const API = 'https://api.github.com';
export const WORKFLOW_FILE = 'update-dashboard.yml';

export class GitHubError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

/** owner/repo inferred from https://<owner>.github.io/<repo>/ ; null elsewhere (e.g. localhost). */
export function detectRepo(loc: Pick<Location, 'hostname' | 'pathname'> = window.location): { owner: string; repo: string } | null {
  const m = /^([a-z0-9-]+)\.github\.io$/i.exec(loc.hostname);
  if (!m) return null;
  const owner = m[1];
  const first = loc.pathname.split('/').filter(Boolean)[0];
  return { owner, repo: first && !first.includes('.') ? first : `${owner}.github.io` };
}

export function loadConfig(): GhConfig {
  const guess = detectRepo() ?? { owner: '', repo: '' };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<GhConfig>;
      return { owner: p.owner || guess.owner, repo: p.repo || guess.repo, token: p.token || '' };
    }
  } catch {
    /* storage unavailable / corrupt -> fall through */
  }
  return { ...guess, token: '' };
}

export function saveConfig(c: GhConfig): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(c));
  } catch {
    /* private mode: the token simply won't persist */
  }
}

export function clearConfig(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export const isConfigured = (c: GhConfig): boolean => !!(c.owner && c.repo && c.token);

async function gh<T>(cfg: GhConfig, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${cfg.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const msg = (json as { message?: string } | null)?.message ?? res.statusText;
    const hint =
      res.status === 401
        ? ' - token invalid or expired'
        : res.status === 403
          ? ' - token lacks permission (needs Contents + Actions: Read & Write on this repo) or rate-limited'
          : res.status === 404
            ? ' - repo/file not found, or the token cannot see this repo'
            : '';
    throw new GitHubError(`${msg}${hint}`, res.status);
  }
  return json as T;
}

export interface RepoInfo {
  default_branch: string;
  full_name: string;
  private: boolean;
  permissions?: { push?: boolean; admin?: boolean };
}

export const getRepo = (cfg: GhConfig) => gh<RepoInfo>(cfg, `/repos/${cfg.owner}/${cfg.repo}`);

const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export async function getFileSha(cfg: GhConfig, path: string, branch: string): Promise<string | null> {
  try {
    const r = await gh<{ sha: string }>(cfg, `/repos/${cfg.owner}/${cfg.repo}/contents/${enc(path)}?ref=${encodeURIComponent(branch)}`);
    return r.sha;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

/** Base64 of UTF-8 text, chunked so multi-MB files don't blow the call stack. */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** PUT /contents/{path}: fetches the current sha first; retries once on a 409/422 sha race. */
export async function putFile(cfg: GhConfig, path: string, text: string, message: string, branch: string): Promise<void> {
  const attempt = async () => {
    const sha = await getFileSha(cfg, path, branch);
    await gh(cfg, `/repos/${cfg.owner}/${cfg.repo}/contents/${enc(path)}`, {
      method: 'PUT',
      body: JSON.stringify({ message, content: utf8ToBase64(text), branch, ...(sha ? { sha } : {}) }),
    });
  };
  try {
    await attempt();
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 409 || e.status === 422)) await attempt();
    else throw e;
  }
}

export const dispatchWorkflow = (cfg: GhConfig, branch: string, fetchNexs: boolean) =>
  gh<void>(cfg, `/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: branch, inputs: { fetch_nexs: String(fetchNexs) } }),
  });

export interface RunInfo {
  id: number;
  status: 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending';
  conclusion: string | null;
  created_at: string;
  html_url: string;
  event: string;
  run_number: number;
}

/** Latest run of the dashboard workflow (workflow-scoped variant of GET /actions/runs?per_page=1). */
export async function latestRun(cfg: GhConfig): Promise<RunInfo | null> {
  const r = await gh<{ workflow_runs: RunInfo[] }>(
    cfg,
    `/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`,
  );
  return r.workflow_runs[0] ?? null;
}
