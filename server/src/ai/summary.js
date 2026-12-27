import { formatOvers } from '../engine/scoring.js';
import { ballsText, runsText } from './format.js';
import { hasOnlyAllowedNumbers } from './guardrails.js';

/**
 * Code computes 3 grounded highlights from authoritative innings state.
 */
export function computeInningsHighlights(inningsState) {
  if (!inningsState) return { highlights: [], allowedNumbers: new Set([0]) };

  const overs = formatOvers(inningsState.legalBalls);
  const h1 = `${inningsState.battingTeam} finished on ${inningsState.runs}/${inningsState.wickets} in ${overs} overs.`;

  const batters = Object.values(inningsState.battingStats || {});
  const topBatter = batters.sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
  const h2 =
    topBatter && topBatter.runs > 0
      ? `Top scorer: ${topBatter.name} with ${runsText(topBatter.runs)} off ${ballsText(topBatter.balls)}.`
      : `Extras contributed ${inningsState.extras?.total ?? 0} runs in the innings.`;

  const bowlers = Object.values(inningsState.bowlingStats || {});
  const bestBowler = bowlers.sort(
    (a, b) => b.wickets - a.wickets || a.runs - b.runs
  )[0];
  const h3 =
    bestBowler && (bestBowler.wickets > 0 || bestBowler.legalBalls > 0)
      ? `Best bowling: ${bestBowler.name} took ${bestBowler.wickets}/${bestBowler.runs} in ${formatOvers(bestBowler.legalBalls)} overs.`
      : `Run outs accounted for ${inningsState.runOuts ?? 0} dismissal(s).`;

  const highlights = [h1, h2, h3];
  const allowedNumbers = new Set(highlights);
  return { highlights, allowedNumbers };
}

export async function generateInningsSummary({
  matchId,
  cycle,
  innings,
  inningsState,
  adapter = null,
  timeoutMs = 3500,
}) {
  const { highlights, allowedNumbers } = computeInningsHighlights(inningsState);
  const templateText = highlights.join(' ');

  if (!adapter?.enabled) {
    return {
      matchId,
      cycle,
      innings,
      text: templateText,
      highlights,
      source: 'template',
    };
  }

  try {
    const worded = await adapter.generate({
      // Priority order: moderation > ask > summary > commentary.
      priority: 'summary',
      timeoutMs,
      temperature: 0.3,
      system:
        'Rewrite these 3 cricket innings highlights into one concise paragraph. ' +
        'Use ONLY the numbers present in the highlights. Do not add any new stats.',
      prompt: JSON.stringify({ highlights }),
    });

    if (!worded || !hasOnlyAllowedNumbers(worded, allowedNumbers)) {
      console.warn(
        `[summary] rejected LLM summary innings=${innings}: reason=${!worded ? 'empty' : 'number_guardrail'}`
      );
      return {
        matchId,
        cycle,
        innings,
        text: templateText,
        highlights,
        source: 'template',
      };
    }

    return {
      matchId,
      cycle,
      innings,
      text: worded,
      highlights,
      source: 'ai',
    };
  } catch (err) {
    const code = err?.code || 'LLM_ERROR';
    const retryable = code === 'LLM_HTTP_429' || code === 'LLM_RATE_LIMITED';
    const retryAfterMs = Number.isFinite(err?.retryAfterMs)
      ? Math.max(0, err.retryAfterMs)
      : retryable
        ? 5000
        : undefined;
    console.warn(
      `[summary] LLM failed innings=${innings}: ${err?.message || code}; using template` +
        (retryable ? ` (will retry once after ${retryAfterMs}ms)` : '')
    );
    return {
      matchId,
      cycle,
      innings,
      text: templateText,
      highlights,
      source: 'template',
      ...(retryable ? { retryable: true, retryAfterMs, errorCode: code } : { errorCode: code }),
    };
  }
}

/** Only the fields persisted/broadcast for an innings summary. */
export function toPublicSummary(summary) {
  return {
    matchId: summary.matchId,
    cycle: summary.cycle,
    innings: summary.innings,
    text: summary.text,
    highlights: summary.highlights,
    source: summary.source,
  };
}
