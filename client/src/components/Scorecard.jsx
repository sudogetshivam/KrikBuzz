import { formatOfflineSavedAt } from '../lib/offlineSnapshot.js';

function chipClass(chip) {
  const c = String(chip);
  if (c === 'W') return 'bg-rose-500/20 text-rose-300 border-rose-500/40';
  if (c === '4' || c === '6') return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
  if (/[A-Za-z]/.test(c)) return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
  return 'bg-slate-800 text-slate-200 border-slate-700';
}

function OverChips({ label, chips }) {
  if (!Array.isArray(chips) || chips.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
      <span className="mr-0.5">{label}</span>
      {chips.map((chip, idx) => (
        <span
          key={`${idx}-${chip}`}
          className={`inline-flex min-w-[22px] items-center justify-center rounded-full border px-1.5 py-0.5 font-semibold tabular-nums ${chipClass(chip)}`}
        >
          {chip}
        </span>
      ))}
    </div>
  );
}

export default function Scorecard({
  scorecard,
  loading,
  error,
  onRetry,
  stale = false,
  cachedAt = null,
}) {
  if (loading && !scorecard) {
    return (
      <div className="space-y-3" aria-busy="true">
        <div className="h-36 rounded-xl border border-slate-800 bg-slate-900/60" />
        <div className="h-36 rounded-xl border border-slate-800 bg-slate-900/60" />
      </div>
    );
  }

  if (error && !scorecard) {
    return (
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
        <p>{error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 min-h-[44px] rounded-lg bg-rose-500 px-4 text-xs font-semibold text-white hover:bg-rose-400"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!scorecard || !Array.isArray(scorecard.innings) || scorecard.innings.length === 0) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 text-center text-sm text-slate-400">
        Scorecard will appear once the match starts.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {stale && (
        <div
          role="status"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
        >
          <p className="font-semibold text-amber-100">Stale offline scorecard</p>
          <p className="mt-0.5">
            Last updated {formatOfflineSavedAt(cachedAt)}. Showing saved data
            while disconnected; live updates resume when you reconnect.
          </p>
        </div>
      )}
      {scorecard.innings.map((inn) => (
        <section
          key={inn.number}
          className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70"
        >
          <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900 px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-white">
                {inn.battingTeam} — Innings {inn.number}
              </h2>
              <p className="text-xs text-slate-400">
                Extras: {inn.extras?.total ?? 0} (Wd {inn.extras?.wides ?? 0}, Nb{' '}
                {inn.extras?.noballs ?? 0}, B {inn.extras?.byes ?? 0}, Lb{' '}
                {inn.extras?.legbyes ?? 0})
              </p>
            </div>
            <div className="text-right tabular-nums">
              <p className="text-base font-bold text-emerald-400">
                {inn.runs}/{inn.wickets}
              </p>
              <p className="text-xs text-slate-400">{inn.overs} ov</p>
            </div>
          </div>

          {(inn.target !== null && inn.target !== undefined) ||
          (Array.isArray(inn.thisOver) && inn.thisOver.length > 0) ||
          (Array.isArray(inn.lastOver) && inn.lastOver.length > 0) ? (
            <div className="space-y-1.5 border-b border-slate-800 px-4 py-2.5">
              {inn.target !== null && inn.target !== undefined && (
                <p className="text-xs text-slate-300">
                  Target <span className="font-semibold text-white">{inn.target}</span>
                  {!inn.completed && inn.requiredRunRate !== null && inn.requiredRunRate !== undefined
                    ? ` · Required RR ${inn.requiredRunRate}`
                    : ''}
                </p>
              )}
              <OverChips label="This over:" chips={inn.thisOver} />
              <OverChips label="Last over:" chips={inn.lastOver} />
            </div>
          ) : null}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="px-4 py-2 font-medium">Batter</th>
                  <th className="px-2 py-2 text-right font-medium">R</th>
                  <th className="px-2 py-2 text-right font-medium">B</th>
                  <th className="px-2 py-2 text-right font-medium">4s</th>
                  <th className="px-2 py-2 text-right font-medium">6s</th>
                  <th className="px-4 py-2 text-right font-medium">SR</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {inn.batting.map((b) => (
                  <tr key={b.name}>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-100">{b.name}</div>
                      <div className="text-[11px] text-slate-400">{b.dismissal}</div>
                    </td>
                    <td className="px-2 py-2.5 text-right font-semibold tabular-nums text-white">
                      {b.runs}
                    </td>
                    <td className="px-2 py-2.5 text-right tabular-nums text-slate-300">
                      {b.balls}
                    </td>
                    <td className="px-2 py-2.5 text-right tabular-nums text-slate-300">
                      {b.fours}
                    </td>
                    <td className="px-2 py-2.5 text-right tabular-nums text-slate-300">
                      {b.sixes}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-300">
                      {b.strikeRate}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {inn.bowling.length > 0 && (
            <div className="overflow-x-auto border-t border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="px-4 py-2 font-medium">Bowler</th>
                    <th className="px-2 py-2 text-right font-medium">O</th>
                    <th className="px-2 py-2 text-right font-medium">R</th>
                    <th className="px-2 py-2 text-right font-medium">W</th>
                    <th className="px-4 py-2 text-right font-medium">Econ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {inn.bowling.map((b) => (
                    <tr key={b.name}>
                      <td className="px-4 py-2.5 font-medium text-slate-100">{b.name}</td>
                      <td className="px-2 py-2.5 text-right tabular-nums text-slate-300">
                        {b.overs}
                      </td>
                      <td className="px-2 py-2.5 text-right tabular-nums text-slate-300">
                        {b.runs}
                      </td>
                      <td className="px-2 py-2.5 text-right font-semibold tabular-nums text-white">
                        {b.wickets}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-300">
                        {b.economy}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
