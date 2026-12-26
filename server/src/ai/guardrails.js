import { z } from 'zod';

const numberTokenRegex = /\d+(?:\.\d+)?/g;

/**
 * Extract numeric tokens from text (integers and decimals; splits fractions like 4/22 into 4 and 22).
 */
export function extractNumbers(text) {
  if (!text) return [];
  const matches = String(text).match(numberTokenRegex) || [];
  return matches.map((m) => Number(m)).filter((n) => Number.isFinite(n));
}

/**
 * Verify every numeric token appearing in `text` exists in `allowedValues`.
 */
export function hasOnlyAllowedNumbers(text, allowedValues) {
  const allowed = new Set(
    Array.from(allowedValues)
      .filter((v) => typeof v === 'number' && Number.isFinite(v))
      .map((v) => Number(v.toFixed(2)))
  );
  // Also allow raw integer/float forms present directly in strings
  for (const v of allowedValues) {
    if (typeof v === 'string') {
      for (const n of extractNumbers(v)) {
        allowed.add(Number(n.toFixed(2)));
      }
    }
  }

  const found = extractNumbers(text);
  for (const n of found) {
    if (!allowed.has(Number(n.toFixed(2)))) {
      return false;
    }
  }
  return true;
}

export function allowedNumbersFromBall(ball) {
  const values = new Set([0]);
  if (typeof ball.runsBat === 'number') values.add(ball.runsBat);
  if (typeof ball.extras === 'number') values.add(ball.extras);
  if (typeof ball.over === 'number') {
    values.add(ball.over);
    values.add(Math.max(0, ball.over - 1));
  }
  if (typeof ball.ball === 'number') values.add(ball.ball);
  if (typeof ball.innings === 'number') values.add(ball.innings);
  if (typeof ball.runsBat === 'number' && typeof ball.extras === 'number') {
    values.add(ball.runsBat + ball.extras);
  }
  return values;
}

export const ALLOWED_INTENTS = [
  'score',
  'top_scorer',
  'batter_runs',
  'bowler_figures',
  'run_rate',
  'wickets',
  'boundaries',
  'last_over',
  'target',
  'unsupported',
];

export const intentSchema = z.object({
  intent: z.enum(ALLOWED_INTENTS),
  player: z.string().trim().max(80).nullable().optional(),
});
