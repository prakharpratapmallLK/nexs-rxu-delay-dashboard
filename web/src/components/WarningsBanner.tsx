import type { Payload } from '../types';

export default function WarningsBanner({ payload, onOpenUpdate }: { payload: Payload; onOpenUpdate: () => void }) {
  const ws = payload.warnings;
  if (!ws.length) return null;
  return (
    <div className="space-y-2" role="alert">
      {ws.map((w) => {
        const err = w.level === 'error';
        const expired = w.code === 'nexs_auth_expired';
        return (
          <div
            key={w.code}
            className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${err ? 'border-red-300 bg-red-50 text-red-950' : 'border-amber-300 bg-amber-50 text-amber-950'}`}
          >
            <div>
              <span className="mr-2 font-bold">{err ? '⛔' : '⚠️'} {expired ? 'NexS session expired — showing cached data' : w.code === 'rxu_missing' ? 'RxU dump missing' : 'Data quality'}</span>
              <span>{w.message}</span>
            </div>
            {(expired || w.code === 'rxu_missing' || w.code === 'nexs_fetch_error') && (
              <button className="btn-primary !py-1.5" onClick={onOpenUpdate}>
                {expired ? 'Upload NexS dump manually' : 'Open shift update'}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
