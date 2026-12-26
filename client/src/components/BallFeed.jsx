import { useEffect, useRef, useState } from 'react';

function ballBadge(ball) {
  if (ball.wicket) {
    return { label: 'W', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
  }
  if (ball.extraType === 'wide') {
    return {
      label: ball.extras > 1 ? `${ball.extras}Wd` : 'Wd',
      cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    };
  }
  if (ball.extraType === 'noball') {
    const total = (ball.runsBat || 0) + (ball.extras || 0);
    return {
      label: total > 1 ? `${total}Nb` : 'Nb',
      cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    };
  }
  if (ball.runsBat === 4 || ball.runsBat === 6) {
    return {
      label: String(ball.runsBat),
      cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
    };
  }
  return {
    label: String(ball.runsBat ?? 0),
    cls: 'bg-slate-800 text-slate-200 border-slate-700',
  };
}

export default function BallFeed({ balls, loading, error, onRetry }) {
  const [scrolledDown, setScrolledDown] = useState(false);
  const [pendingNewBalls, setPendingNewBalls] = useState(0);
  const topSeqRef = useRef(balls[0]?.seq ?? null);
  const listTopRef = useRef(null);

  useEffect(() => {
    const onScroll = () => {
      const isScrolled = window.scrollY > 140;
      setScrolledDown(isScrolled);
      if (!isScrolled) {
        setPendingNewBalls(0);
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const newestSeq = balls[0]?.seq ?? null;
    if (newestSeq === null) return;
    if (topSeqRef.current !== null && newestSeq > topSeqRef.current && scrolledDown) {
      const newlyAdded = balls.filter((b) => b.seq > topSeqRef.current).length;
      if (newlyAdded > 0) {
        setPendingNewBalls((prev) => prev + newlyAdded);
      }
    }
    topSeqRef.current = newestSeq;
  }, [balls, scrolledDown]);

  const jumpToLatest = () => {
    setPendingNewBalls(0);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  if (loading && balls.length === 0) {
    return (
      <div className="space-y-3" aria-busy="true">
        {[1, 2, 3].map((n) => (
          <div
            key={n}
            className="h-20 rounded-xl border border-slate-800 bg-slate-900/60 p-4"
          />
        ))}
      </div>
    );
  }

  if (error && balls.length === 0) {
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

  if (balls.length === 0) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 text-center text-sm text-slate-400">
        No balls bowled yet. Waiting for the next delivery…
      </div>
    );
  }

  return (
    <div ref={listTopRef} className="relative space-y-2.5">
      {pendingNewBalls > 0 && (
        <div className="sticky top-28 z-20 flex justify-center">
          <button
            type="button"
            onClick={jumpToLatest}
            className="min-h-[44px] rounded-full bg-emerald-500 px-4 text-xs font-semibold text-slate-950 shadow-lg hover:bg-emerald-400"
          >
            {pendingNewBalls} new {pendingNewBalls === 1 ? 'ball' : 'balls'}
          </button>
        </div>
      )}

      {balls.map((ball) => {
        const badge = ballBadge(ball);
        const overLabel = `${Math.max(0, (ball.over || 1) - 1)}.${ball.ball || 0}`;
        return (
          <article
            key={ball.seq}
            className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5"
          >
            <div className="flex items-start gap-3">
              <span
                className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border text-sm font-bold tabular-nums ${badge.cls}`}
              >
                {badge.label}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
                  <span className="font-semibold tabular-nums text-slate-200">
                    Ov {overLabel} · Inn {ball.innings}
                  </span>
                  <span className="truncate">
                    {ball.bowler} to {ball.batter}
                  </span>
                </div>
                <p className="mt-1 text-sm text-slate-100">
                  {ball.commentary?.text ||
                    (ball.wicket
                      ? `OUT! ${ball.wicket.playerOut} (${ball.wicket.kind}).`
                      : `${ball.bowler} to ${ball.batter}, ${
                          ball.extraType
                            ? `${ball.extras} ${ball.extraType}`
                            : `${ball.runsBat} run${ball.runsBat === 1 ? '' : 's'}`
                        }.`)}
                </p>
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
