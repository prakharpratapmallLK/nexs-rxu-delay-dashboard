import { useCallback, useEffect, useRef, useState } from 'react';
import { isConfigured, latestRun, type GhConfig, type RunInfo } from './github';

export interface BuildState {
  run: RunInfo | null;
  /** epoch ms of the upload/dispatch we are waiting on (null = idle) */
  tracking: number | null;
  error: string | null;
  track: (since?: number) => void;
}

const POLL_MS = 5000;
const GIVE_UP_MS = 15 * 60_000;

/**
 * Polls the latest workflow run. Idle: one look on mount. After an upload / dispatch (`track()`): every 5 s until
 * a run that started after that moment completes (or 15 min), then calls onFinished(run).
 */
export function useBuildStatus(cfg: GhConfig, onFinished: (run: RunInfo) => void): BuildState {
  const [run, setRun] = useState<RunInfo | null>(null);
  const [tracking, setTracking] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;
  const configured = isConfigured(cfg);

  const poll = useCallback(async () => {
    try {
      const r = await latestRun(cfg);
      setRun(r);
      setError(null);
      return r;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, [cfg]);

  // one look at start-up so the header shows the last build
  useEffect(() => {
    if (configured) void poll();
  }, [configured, poll]);

  useEffect(() => {
    if (tracking === null || !configured) return;
    let stop = false;
    const tick = async () => {
      const r = await poll();
      if (stop) return;
      const started = r ? new Date(r.created_at).getTime() >= tracking - 20_000 : false;
      if (r && started && r.status === 'completed') {
        setTracking(null);
        finishedRef.current(r);
        return;
      }
      if (Date.now() - tracking > GIVE_UP_MS) {
        setTracking(null);
        return;
      }
      timer = setTimeout(tick, POLL_MS);
    };
    let timer = setTimeout(tick, 1500);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [tracking, configured, poll]);

  const track = useCallback((since?: number) => setTracking(since ?? Date.now()), []);
  return { run, tracking, error, track };
}
