export const DEFAULT_MAX_BALLS = 300;

/**
 * Initial HTTP catch-up cursor. With a bounded client window, request only the
 * most recent `maxBalls` instead of replaying from seq 0 as history grows.
 */
export function computeInitialBallsSince(latestSeq, maxBalls = DEFAULT_MAX_BALLS) {
  const seq = Number(latestSeq);
  const cap = Number.isFinite(Number(maxBalls)) ? Math.max(0, Math.floor(Number(maxBalls))) : 0;
  if (!Number.isFinite(seq) || seq <= 0) return 0;
  return Math.max(0, Math.floor(seq) - cap);
}

export function buildBallsUrl(matchId, sinceSeq) {
  const since = Math.max(0, Math.floor(Number(sinceSeq) || 0));
  return `/api/matches/${encodeURIComponent(matchId)}/balls?since=${since}`;
}

export function computeBackoffMs(attempt, rng = Math.random) {
  const base = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt, 5)));
  const jitter = Math.floor(rng() * 500);
  return base + jitter;
}

export function buildWsUrl(matchId, sinceSeq = null, locationObj = window.location) {
  const protocol = locationObj.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL(`${protocol}//${locationObj.host}/ws`);
  url.searchParams.set('matchId', matchId);
  if (typeof sinceSeq === 'number' && sinceSeq >= 0) {
    url.searchParams.set('since', String(sinceSeq));
  }
  return url.toString();
}

/**
 * Merge incoming balls into an existing descending (newest-first) list,
 * deduplicating by `seq` and keeping strict descending order.
 */
export function mergeBallsDescending(existing, incoming, limit = Infinity) {
  const bySeq = new Map();
  for (const b of existing) {
    if (typeof b?.seq === 'number') bySeq.set(b.seq, b);
  }
  let addedCount = 0;
  for (const b of incoming) {
    if (typeof b?.seq !== 'number') continue;
    const prev = bySeq.get(b.seq);
    if (!prev) {
      addedCount += 1;
      bySeq.set(b.seq, b);
    } else if (!prev.commentary && b.commentary) {
      bySeq.set(b.seq, { ...prev, commentary: b.commentary });
    }
  }
  const merged = Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq);
  const capped = Number.isFinite(limit) && limit >= 0 ? merged.slice(0, limit) : merged;
  return { balls: capped, addedCount };
}

/**
 * Format screen-reader announcement ONLY for wickets, boundaries (4/6), and over ends.
 * Returns null for all other deliveries so screen readers stay quiet.
 */
export function formatScreenReaderAnnouncement(ball) {
  if (!ball) return null;
  if (ball.wicket) {
    const outName = ball.wicket.playerOut || ball.batter || 'Batter';
    return `Wicket! ${outName} is out (${ball.wicket.kind}).`;
  }
  if (ball.runsBat === 6) {
    return `Six runs by ${ball.batter || 'batter'}!`;
  }
  if (ball.runsBat === 4) {
    return `Four runs by ${ball.batter || 'batter'}!`;
  }
  const isLegal = ball.extraType !== 'wide' && ball.extraType !== 'noball';
  if (isLegal && ball.ball === 6) {
    return `End of over ${ball.over}.`;
  }
  return null;
}
