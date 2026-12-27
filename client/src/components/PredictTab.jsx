import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/api.js';

const BUCKETS = [
  { id: '0-5', label: '0–5 runs' },
  { id: '6-10', label: '6–10 runs' },
  { id: '11+', label: '11+ runs' },
];

export default function PredictTab({
  matchId = 'demo',
  token,
  isAuthenticated,
  liveWindow,
  liveLeaderboard,
  onRequireLogin,
}) {
  const [windowInfo, setWindowInfo] = useState(liveWindow || null);
  const [leaderboard, setLeaderboard] = useState(liveLeaderboard || []);
  const [selectedBucket, setSelectedBucket] = useState(null);
  const [pendingBucket, setPendingBucket] = useState(null);
  const [myPredictions, setMyPredictions] = useState({}); // key: `${cycle}-${innings}-${over}`
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [winRes, lbRes] = await Promise.all([
        apiFetch(`/api/matches/${encodeURIComponent(matchId)}/predictions/window`),
        apiFetch(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`),
      ]);
      if (winRes?.window) setWindowInfo(winRes.window);
      if (Array.isArray(lbRes?.leaderboard)) setLeaderboard(lbRes.leaderboard);
    } catch (err) {
      setError(err.message || 'Unable to load predictions');
    } finally {
      setLoading(false);
    }
  }, [matchId]);

  const loadMyPredictions = useCallback(
    async (authToken = token) => {
      if (!authToken) return;
      try {
        const data = await apiFetch(
          `/api/matches/${encodeURIComponent(matchId)}/predictions/me`,
          { token: authToken }
        );
        const list = Array.isArray(data?.predictions) ? data.predictions : [];
        if (list.length === 0) return;
        setMyPredictions((prev) => {
          const next = { ...prev };
          for (const p of list) {
            next[`${p.cycle}-${p.innings}-${p.over}`] = p;
          }
          return next;
        });
      } catch {
        // Non-fatal: picks still live in local state for this session.
      }
    },
    [matchId, token]
  );

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    if (liveWindow) setWindowInfo(liveWindow);
  }, [liveWindow]);

  useEffect(() => {
    if (Array.isArray(liveLeaderboard)) setLeaderboard(liveLeaderboard);
  }, [liveLeaderboard]);

  const windowKey = windowInfo
    ? `${windowInfo.cycle}-${windowInfo.innings}-${windowInfo.over}`
    : null;

  // Clear user-specific state on logout; reload picks (with scored results) on
  // login, window change, or leaderboard update (scoring broadcast).
  useEffect(() => {
    if (!token) {
      setMyPredictions({});
      setPendingBucket(null);
    }
  }, [token]);

  useEffect(() => {
    if (token) loadMyPredictions(token);
  }, [token, windowKey, liveLeaderboard, loadMyPredictions]);

  const activePrediction = windowKey ? myPredictions[windowKey] : null;

  const submitWithToken = async (authToken, bucketOverride = null) => {
    const bucket = bucketOverride || selectedBucket;
    if (!windowInfo || !bucket) return;

    setSubmitting(true);
    setSubmitError('');
    try {
      const data = await apiFetch(
        `/api/matches/${encodeURIComponent(matchId)}/predictions`,
        {
          method: 'POST',
          token: authToken,
          body: {
            innings: windowInfo.innings,
            over: windowInfo.over,
            bucket,
          },
        }
      );
      if (data?.prediction) {
        const key = `${data.prediction.cycle}-${data.prediction.innings}-${data.prediction.over}`;
        setMyPredictions((prev) => ({ ...prev, [key]: data.prediction }));
        setSelectedBucket(null);
      }
    } catch (err) {
      if (err.status === 409) {
        // Window changed or already predicted: sync the authoritative state.
        await loadMyPredictions(authToken);
      }
      setSubmitError(err.message || 'Could not submit prediction');
    } finally {
      setSubmitting(false);
    }
  };

  // Resume a pick the user tried to lock before signing in.
  useEffect(() => {
    if (!isAuthenticated || !token || !pendingBucket || !windowInfo) return;
    const bucket = pendingBucket;
    setPendingBucket(null);
    submitWithToken(token, bucket);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, token, pendingBucket, windowInfo]);

  const handleSubmit = () => {
    if (!selectedBucket || !windowInfo) return;
    if (!isAuthenticated) {
      setPendingBucket(selectedBucket);
      onRequireLogin?.();
      return;
    }
    submitWithToken(token);
  };

  const recentResults = Object.values(myPredictions)
    .sort(
      (a, b) =>
        (b.cycle || 0) - (a.cycle || 0) ||
        (b.innings || 0) - (a.innings || 0) ||
        (b.over || 0) - (a.over || 0)
    )
    .slice(0, 5);

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-white">Predict Next Over</h2>
            {windowInfo ? (
              <p className="text-xs text-slate-400">
                Innings {windowInfo.innings} · Over {windowInfo.over} (Cycle{' '}
                {windowInfo.cycle})
              </p>
            ) : (
              <p className="text-xs text-slate-400">Checking open window…</p>
            )}
          </div>
          <span
            className={`rounded-full px-2.5 py-1 text-xs font-medium ${
              activePrediction
                ? 'bg-amber-500/15 text-amber-300'
                : windowInfo
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'bg-slate-800 text-slate-400'
            }`}
          >
            {activePrediction ? 'Locked' : windowInfo ? 'Open' : 'Waiting'}
          </span>
        </div>

        {activePrediction ? (
          <div className="mt-4 rounded-lg border border-slate-700 bg-slate-950/60 p-3 text-sm">
            <p className="text-slate-200">
              Your pick:{' '}
              <span className="font-semibold text-emerald-400">
                {activePrediction.bucket} runs
              </span>
            </p>
            <p className="mt-1 text-xs text-slate-400">
              {activePrediction.status === 'scored'
                ? `Result: ${activePrediction.actualRuns} ${activePrediction.actualRuns === 1 ? 'run' : 'runs'} (+${activePrediction.points} pts)`
                : activePrediction.status === 'void'
                  ? 'Over voided (0 pts)'
                  : 'Locked — waiting for over to complete.'}
            </p>
          </div>
        ) : (
          <div className="mt-4">
            <div className="grid grid-cols-3 gap-2" role="group" aria-label="Run buckets">
              {BUCKETS.map((b) => {
                const selected = selectedBucket === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    disabled={!windowInfo || submitting}
                    aria-pressed={selected}
                    onClick={() => setSelectedBucket(b.id)}
                    className={`min-h-[44px] rounded-lg border text-xs font-semibold transition-colors ${
                      selected
                        ? 'border-emerald-400 bg-emerald-500/20 text-emerald-300'
                        : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-slate-500'
                    }`}
                  >
                    {b.label}
                  </button>
                );
              })}
            </div>

            {submitError && (
              <p className="mt-2 rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-300" role="alert">
                {submitError}
              </p>
            )}

            {pendingBucket && (
              <p className="mt-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                Sign in to lock your pick ({pendingBucket} runs) — it will be submitted
                automatically.
              </p>
            )}

            <button
              type="button"
              disabled={!selectedBucket || !windowInfo || submitting}
              onClick={handleSubmit}
              className="mt-3 min-h-[44px] w-full rounded-lg bg-emerald-500 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              {submitting
                ? 'Locking in…'
                : isAuthenticated
                  ? 'Lock Prediction'
                  : 'Sign in & Lock Prediction'}
            </button>
            <p className="mt-2 text-center text-[11px] text-slate-400">
              Exact bucket: 10 pts · Adjacent: 3 pts · Miss: 0 pts
            </p>
          </div>
        )}
      </section>

      {recentResults.length > 0 && (
        <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h3 className="text-sm font-semibold text-white">Your Recent Picks</h3>
          <ul className="mt-2 divide-y divide-slate-800 text-xs">
            {recentResults.map((p) => (
              <li
                key={`${p.cycle}-${p.innings}-${p.over}`}
                className="flex items-center justify-between py-2"
              >
                <span className="text-slate-300">
                  Inn {p.innings} · Ov {p.over} — <strong className="text-white">{p.bucket}</strong>
                </span>
                <span
                  className={`font-semibold tabular-nums ${
                    p.status === 'scored' && p.points === 10
                      ? 'text-emerald-400'
                      : p.status === 'scored' && p.points === 3
                        ? 'text-amber-300'
                        : 'text-slate-400'
                  }`}
                >
                  {p.status === 'scored'
                    ? `+${p.points} pts${p.actualRuns !== null && p.actualRuns !== undefined ? ` (${p.actualRuns} ${p.actualRuns === 1 ? 'run' : 'runs'})` : ''}`
                    : p.status === 'void'
                      ? 'Void'
                      : 'Pending'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">Leaderboard</h3>
          <button
            type="button"
            onClick={fetchData}
            className="min-h-[44px] px-2 text-xs text-emerald-400 hover:underline"
          >
            Refresh
          </button>
        </div>

        {loading && leaderboard.length === 0 ? (
          <p className="mt-3 text-xs text-slate-400">Loading leaderboard…</p>
        ) : error && leaderboard.length === 0 ? (
          <div className="mt-3 rounded-lg bg-rose-500/10 p-3 text-xs text-rose-200">
            <p>{error}</p>
            <button
              type="button"
              onClick={fetchData}
              className="mt-2 min-h-[44px] rounded-lg bg-rose-500 px-3 font-semibold text-white"
            >
              Retry
            </button>
          </div>
        ) : leaderboard.length === 0 ? (
          <p className="mt-3 text-xs text-slate-400">
            No scored predictions yet. Be the first on the board!
          </p>
        ) : (
          <ol className="mt-2 divide-y divide-slate-800 text-xs">
            {leaderboard.map((row, idx) => (
              <li
                key={row.userId}
                className="flex items-center justify-between py-2.5"
              >
                <div className="flex items-center gap-2.5">
                  <span className="w-5 text-slate-400 tabular-nums">{idx + 1}.</span>
                  <span className="font-medium text-slate-100">{row.name}</span>
                </div>
                <span className="font-bold tabular-nums text-emerald-400">
                  {row.points} pts
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
