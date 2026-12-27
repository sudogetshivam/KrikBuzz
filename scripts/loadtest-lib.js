/**
 * Pure helpers for scripts/loadtest.js (kept separate so they can be unit tested).
 */

export const MIN_LOADTEST_DURATION_SEC = 180;

/**
 * Enforce the 3-minute minimum unless explicitly allowed for a quick smoke run.
 */
export function resolveLoadTestDuration(raw, { allowShort = false } = {}) {
  const requested = Number(raw);
  const valid =
    Number.isFinite(requested) && requested > 0
      ? requested
      : MIN_LOADTEST_DURATION_SEC;
  if (allowShort) {
    return { durationSec: valid, requestedSec: requested, clamped: false };
  }
  const durationSec = Math.max(MIN_LOADTEST_DURATION_SEC, valid);
  return {
    durationSec,
    requestedSec: Number.isFinite(requested) ? requested : null,
    clamped: valid < MIN_LOADTEST_DURATION_SEC,
  };
}

/**
 * Classify a WebSocket `ball` message for load-test reporting.
 *
 * - Live broadcasts come from the simulator and always include `sentAt`
 *   (server epoch ms). ONLY these produce a latency sample.
 * - Replay balls come from MongoDB via `getBallsAfter` and therefore have
 *   `createdAt` but no `sentAt`. They are reported separately (with their age
 *   from createdAt as informational catch-up data) and never enter the live
 *   latency percentiles. This prevents minutes-old replayed balls from
 *   polluting live delivery latency.
 */
export function classifyBallMessage(msg, nowMs = Date.now()) {
  if (!msg || msg.type !== 'ball' || typeof msg.seq !== 'number') {
    return { kind: 'other' };
  }

  if (typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt)) {
    const delta = nowMs - msg.sentAt;
    if (Number.isFinite(delta) && delta >= 0) {
      return { kind: 'live', latencyMs: delta };
    }
    // Future sentAt (clock skew) is still a live ball, just not a valid sample.
    return { kind: 'live', latencyMs: null };
  }

  const createdMs =
    typeof msg.createdAt === 'string'
      ? Date.parse(msg.createdAt)
      : typeof msg.createdAt === 'number'
        ? msg.createdAt
        : NaN;
  const ageMs = Number.isFinite(createdMs) && nowMs >= createdMs ? nowMs - createdMs : null;
  return { kind: 'replay', ageMs };
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}
