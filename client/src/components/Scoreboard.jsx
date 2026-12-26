function ConnectionBadge({ status, catchingUpCount }) {
  if (status === 'live') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-300">
        <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
        Live
      </span>
    );
  }
  if (status === 'catching_up') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-300">
        <span className="h-2 w-2 rounded-full bg-amber-400" aria-hidden="true" />
        Catching up ({catchingUpCount} {catchingUpCount === 1 ? 'ball' : 'balls'})
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/15 px-2.5 py-1 text-xs font-medium text-rose-300">
      <span className="h-2 w-2 rounded-full bg-rose-400" aria-hidden="true" />
      Reconnecting
    </span>
  );
}

export default function Scoreboard({
  snapshot,
  connectionStatus,
  catchingUpCount,
  user,
  onOpenAuth,
  onLogout,
}) {
  return (
    <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/95 backdrop-blur">
      <div className="mx-auto max-w-2xl px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="text-sm font-bold tracking-tight text-emerald-400">
              Krikbuzz Live
            </span>
            <ConnectionBadge
              status={connectionStatus}
              catchingUpCount={catchingUpCount}
            />
          </div>

          {user ? (
            <div className="flex items-center gap-2">
              <span className="max-w-[120px] truncate text-xs text-slate-300">
                {user.name}
              </span>
              <button
                type="button"
                onClick={onLogout}
                className="min-h-[44px] rounded-lg border border-slate-700 px-3 text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                Sign out
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onOpenAuth()}
              className="min-h-[44px] rounded-lg bg-emerald-500 px-3.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
            >
              Sign in
            </button>
          )}
        </div>

        {snapshot ? (
          <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <p className="text-xs font-medium text-slate-400">
                {snapshot.battingTeam} vs {snapshot.bowlingTeam} · Inn {snapshot.innings}
              </p>
              <div className="mt-0.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold tabular-nums text-white">
                  {snapshot.runs}/{snapshot.wickets}
                </span>
                <span className="text-sm tabular-nums text-slate-300">
                  ({snapshot.overs} ov)
                </span>
                <span className="text-xs tabular-nums text-slate-400">
                  CRR {snapshot.runRate}
                </span>
              </div>
              {snapshot.target !== null && snapshot.target !== undefined && (
                <p className="mt-0.5 text-xs tabular-nums text-amber-300">
                  Target {snapshot.target}
                  {snapshot.requiredRunRate !== null
                    ? ` · RRR ${snapshot.requiredRunRate}`
                    : ''}
                </p>
              )}
              {snapshot.result && (
                <p className="mt-0.5 text-xs font-medium text-emerald-300">
                  {snapshot.result}
                </p>
              )}
            </div>

            {Array.isArray(snapshot.thisOver) && snapshot.thisOver.length > 0 && (
              <div className="flex items-center gap-1" aria-label="This over">
                {snapshot.thisOver.map((chip, idx) => (
                  <span
                    key={`${idx}-${chip}`}
                    className={`inline-flex h-7 min-w-[28px] items-center justify-center rounded-md px-1.5 text-xs font-semibold tabular-nums ${
                      chip === 'W'
                        ? 'bg-rose-500/20 text-rose-300'
                        : chip === '4' || chip === '6'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-slate-800 text-slate-200'
                    }`}
                  >
                    {chip}
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : (
          <p className="mt-2 text-xs text-slate-400">
            Waiting for match snapshot…
          </p>
        )}
      </div>
    </header>
  );
}
