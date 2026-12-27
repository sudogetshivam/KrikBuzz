import { describe, expect, it } from 'vitest';
import {
  classifyBallMessage,
  MIN_LOADTEST_DURATION_SEC,
  percentile,
  resolveLoadTestDuration,
} from '../../scripts/loadtest-lib.js';

describe('load test latency and replay classification', () => {
  it('measures latency only for live ball broadcasts carrying sentAt', () => {
    const now = 1_000_100;
    const live = classifyBallMessage(
      { type: 'ball', seq: 42, sentAt: 1_000_000, snapshot: {}, scorecard: {} },
      now
    );
    expect(live).toEqual({ kind: 'live', latencyMs: 100 });

    // A ball with a future sentAt is still live but contributes no sample.
    expect(
      classifyBallMessage({ type: 'ball', seq: 43, sentAt: now + 500 }, now)
    ).toEqual({ kind: 'live', latencyMs: null });

    // Replay rows come from MongoDB with createdAt and no sentAt.
    const createdAt = new Date(now - 45_000).toISOString();
    const replay = classifyBallMessage(
      { type: 'ball', seq: 41, createdAt, snapshot: {}, scorecard: {} },
      now
    );
    expect(replay).toEqual({ kind: 'replay', ageMs: 45_000 });
    expect(replay).not.toHaveProperty('latencyMs');

    // Even a very old ball with timestamps cannot pollute live latency.
    const mixed = [
      { type: 'ball', seq: 1, sentAt: now - 20 },
      { type: 'ball', seq: 2, sentAt: now - 40 },
      { type: 'ball', seq: 3, createdAt: new Date(now - 600_000).toISOString() },
      { type: 'commentary', seq: 1, text: 'Four!' },
    ];
    const liveSamples = mixed
      .map((msg) => classifyBallMessage(msg, now))
      .filter((sample) => sample.kind === 'live' && sample.latencyMs !== null)
      .map((sample) => sample.latencyMs);
    expect(liveSamples).toEqual([20, 40]);
    expect(percentile(liveSamples, 95)).toBe(40);
  });

  it('runs at least 3 minutes by default and clamps shorter requests unless explicitly allowed', () => {
    expect(MIN_LOADTEST_DURATION_SEC).toBe(180);
    expect(resolveLoadTestDuration(undefined)).toMatchObject({
      durationSec: 180,
      clamped: false,
    });
    expect(resolveLoadTestDuration('185')).toMatchObject({
      durationSec: 185,
      clamped: false,
    });
    expect(resolveLoadTestDuration('25')).toMatchObject({
      durationSec: 180,
      requestedSec: 25,
      clamped: true,
    });
    expect(resolveLoadTestDuration('10', { allowShort: true })).toMatchObject({
      durationSec: 10,
      clamped: false,
    });
  });
});
