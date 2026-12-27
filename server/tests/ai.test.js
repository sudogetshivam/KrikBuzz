import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerMatchQuestion } from '../src/ai/ask.js';
import {
  createCommentaryQueue,
  generateBallCommentary,
  generateCommentaryBatch,
  parseBatchCommentary,
} from '../src/ai/commentary.js';
import {
  allowedNumbersFromBall,
  extractNumbers,
  hasOnlyAllowedNumbers,
} from '../src/ai/guardrails.js';
import { createLlmAdapter } from '../src/ai/llmAdapter.js';
import { computeInningsHighlights, generateInningsSummary } from '../src/ai/summary.js';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { generateBall } from '../src/engine/generator.js';
import { applyBall, createInitialState } from '../src/engine/scoring.js';
import { DEMO_MATCH } from '../src/engine/teams.js';
import { signToken } from '../src/middleware/auth.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
  JWT_SECRET: 'stage8-test-secret-at-least-16-chars',
  JWT_EXPIRES_IN: '1h',
});

function buildSampleMatchState() {
  let state = createInitialState(DEMO_MATCH);
  const bowler = DEMO_MATCH.teams[1].bowlers[0];
  const makeBall = (overrides) => {
    const inn = state.innings[state.currentInnings - 1];
    return {
      matchId: 'demo',
      seq: state.seq + 1,
      cycle: 1,
      innings: state.currentInnings,
      over: Math.floor(inn.legalBalls / 6) + 1,
      ball: (inn.legalBalls % 6) + 1,
      batter: inn.striker,
      nonStriker: inn.nonStriker,
      bowler,
      runsBat: 0,
      extras: 0,
      extraType: null,
      wicket: null,
      ...overrides,
    };
  };

  state = applyBall(state, makeBall({ runsBat: 4 }));
  state = applyBall(state, makeBall({ runsBat: 6 }));
  state = applyBall(state, makeBall({ runsBat: 1 }));
  state = applyBall(
    state,
    makeBall({ wicket: { kind: 'bowled', playerOut: state.innings[0].striker } })
  );
  return state;
}

describe('AI guardrails (Stage 8)', () => {
  it('extracts integers, decimals, and fractions and rejects invented numbers', () => {
    expect(extractNumbers('4/22 in 3.2 overs')).toEqual([4, 22, 3.2]);
    const allowed = allowedNumbersFromBall({
      runsBat: 4,
      extras: 0,
      over: 2,
      ball: 3,
      innings: 1,
    });
    expect(hasOnlyAllowedNumbers('Superb boundary for 4!', allowed)).toBe(true);
    expect(hasOnlyAllowedNumbers('That takes him to 50 runs!', allowed)).toBe(false);
  });
});

describe('Commentary queue (Stage 8)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const sampleBall = {
    matchId: 'demo',
    seq: 1,
    over: 1,
    ball: 1,
    innings: 1,
    batter: 'Aarav Sharma',
    bowler: 'Tarun Murthy',
    runsBat: 4,
    extras: 0,
    extraType: null,
    wicket: null,
  };

  it('rejects hallucinated numbers from LLM, logs the numbers, and falls back to template', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapter = {
      enabled: true,
      generate: vi.fn().mockResolvedValue('FOUR! That brings up his 100 off 42 balls!'),
    };
    const res = await generateBallCommentary(sampleBall, {
      adapter,
      getViewerCount: () => 5,
    });
    expect(res.source).toBe('template');
    expect(res.text).toContain('FOUR');
    expect(res.text).not.toContain('100');
    const logged = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('seq=1');
    expect(logged).toContain('viewers=5');
    expect(logged).toContain('reason=number_guardrail');
    expect(logged).toContain('found=[100,42]');
  });

  it('logs viewer count and no_viewers reason when falling back to template', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const adapter = { enabled: true, generate: vi.fn() };
    const res = await generateBallCommentary(
      { matchId: 'demo', seq: 42, runsBat: 4, extras: 0, batter: 'A', bowler: 'B' },
      { adapter, getViewerCount: () => 0 }
    );
    expect(res.source).toBe('template');
    expect(adapter.generate).not.toHaveBeenCalled();
    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('[commentary] seq=42 viewers=0 source=template reason=no_viewers');
  });

  it('logs successful AI commentary with viewer count and latency', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const adapter = {
      enabled: true,
      generate: vi.fn().mockResolvedValue('A crisp four through the covers!'),
    };
    const res = await generateBallCommentary({ ...sampleBall, seq: 7 }, {
      adapter,
      getViewerCount: () => 3,
    });
    expect(res).toEqual({ text: 'A crisp four through the covers!', source: 'ai' });
    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('[commentary] seq=7 viewers=3 source=ai latencyMs=');
  });

  it('logs HTTP 429, timeout, and empty-content fallbacks with their reasons', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runWith = (err) =>
      generateBallCommentary({ ...sampleBall, seq: 9 }, {
        adapter: { enabled: true, generate: vi.fn().mockRejectedValue(err) },
        getViewerCount: () => 2,
      });

    await runWith(
      Object.assign(new Error('LLM HTTP 429: Rate limit reached'), {
        code: 'LLM_HTTP_429',
        status: 429,
      })
    );
    await runWith(
      Object.assign(new Error('LLM request timed out after 2500ms'), {
        code: 'LLM_TIMEOUT',
      })
    );
    await runWith(
      Object.assign(new Error('LLM returned empty content (finish_reason=length)'), {
        code: 'LLM_EMPTY_CONTENT',
        finishReason: 'length',
      })
    );
    await runWith(
      Object.assign(new Error('LLM commentary throttled (1500ms remaining)'), {
        code: 'LLM_COMMENTARY_THROTTLED',
      })
    );

    const logged = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('seq=9 viewers=2 source=template reason=http status=429');
    expect(logged).toContain('seq=9 viewers=2 source=template reason=timeout');
    expect(logged).toContain(
      'seq=9 viewers=2 source=template reason=empty_content finish_reason=length'
    );
    expect(logged).toContain('seq=9 viewers=2 source=template reason=throttled');
  });

  it('skips LLM when there are zero viewers', async () => {
    const adapter = {
      enabled: true,
      generate: vi.fn().mockResolvedValue('Nice four!'),
    };
    const res = await generateBallCommentary(
      { matchId: 'demo', runsBat: 4, extras: 0, batter: 'A', bowler: 'B' },
      { adapter, getViewerCount: () => 0 }
    );
    expect(res.source).toBe('template');
    expect(adapter.generate).not.toHaveBeenCalled();
  });

  it('keeps feed running with template commentary when LLM is disabled', async () => {
    const disabledAdapter = createLlmAdapter({});
    expect(disabledAdapter.enabled).toBe(false);

    const received = [];
    const queue = createCommentaryQueue({
      adapter: disabledAdapter,
      getViewerCount: () => 10,
      onCommentary: async (ball, commentary) => {
        received.push({ seq: ball.seq, ...commentary });
      },
    });

    let state = createInitialState(DEMO_MATCH);
    for (let i = 0; i < 6; i += 1) {
      const ball = generateBall(state, { seq: i + 1, rng: () => 0.5 });
      state = applyBall(state, ball);
      queue.enqueue(ball);
    }

    await queue.drain();
    // Wait a tick for setImmediate drain
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(6);
    expect(received.every((r) => r.source === 'template' && r.text.length > 0)).toBe(true);
  });
});

describe('Commentary batching (12s, JSON keyed by seq, per-ball guardrails)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function ball(seq, runsBat, extra = {}) {
    return {
      matchId: 'demo',
      seq,
      over: 1,
      ball: seq,
      innings: 1,
      batter: 'Aarav Sharma',
      bowler: 'Tarun Murthy',
      runsBat,
      extras: 0,
      extraType: null,
      wicket: null,
      ...extra,
    };
  }

  it('makes one call for all balls, checks numbers per ball, and falls back per ball', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapter = {
      enabled: true,
      generate: vi.fn().mockResolvedValue(
        JSON.stringify({
          1: 'FOUR! Cleanly struck for 4 runs.',
          // 4 is valid for ball 1 but NOT for this ball (runsBat=6), and 50 is invented.
          2: 'SIX! That is 50 off 42, with 4 added.',
          // seq 3 missing -> template
        })
      ),
    };

    const { items } = await generateCommentaryBatch([ball(1, 4), ball(2, 6), ball(3, 1)], {
      adapter,
      getViewerCount: () => 2,
    });

    expect(adapter.generate).toHaveBeenCalledTimes(1);
    const call = adapter.generate.mock.calls[0][0];
    expect(call.priority).toBe('commentary');
    expect(call.maxTokens).toBe(2048);
    expect(call.timeoutMs).toBe(10_000);
    expect(call.prompt).toContain('"seq":1');
    expect(call.prompt).toContain('"seq":3');
    expect(call.system).toContain('JSON object mapping each ball');

    expect(items.map((i) => [i.ball.seq, i.commentary.source])).toEqual([
      [1, 'ai'],
      [2, 'template'],
      [3, 'template'],
    ]);
    expect(items[0].commentary.text).toBe('FOUR! Cleanly struck for 4 runs.');
    expect(items[1].commentary.text).toContain('SIX');
    expect(items[2].commentary.text).toContain('Aarav Sharma');

    const warned = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(warned).toContain('seq=2 viewers=2 source=template reason=number_guardrail');
    expect(warned).toContain('found=[50,42,4]');
    expect(warned).toContain('allowed=[0,1,2,6]');
    expect(warned).toContain('seq=3 viewers=2 source=template reason=missing_in_batch');
    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('batch balls=3 seqs=1,2,3 ai=1 template=2');
  });

  it('treats an unwrapped/fenced JSON object as valid and rejects non-object JSON', () => {
    expect(parseBatchCommentary('```json\n{"10":"Four!"}\n```')).toEqual({ 10: 'Four!' });
    expect(parseBatchCommentary('[1,2,3]')).toBeNull();
    expect(parseBatchCommentary('not json')).toBeNull();
  });

  it('falls back every ball to template when the batch response is not valid JSON', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapter = { enabled: true, generate: vi.fn().mockResolvedValue('Sure! Here you go') };
    const { items } = await generateCommentaryBatch([ball(1, 4), ball(2, 2)], {
      adapter,
      getViewerCount: () => 1,
    });
    expect(adapter.generate).toHaveBeenCalledTimes(1);
    expect(items.every((i) => i.commentary.source === 'template')).toBe(true);
    expect(warnSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(
      'reason=invalid_batch_json'
    );
  });

  it('batches queued balls into one call per interval and delivers commentary later', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const delivered = [];
    const adapter = {
      enabled: true,
      generate: vi.fn(async ({ prompt }) => {
        const { balls } = JSON.parse(prompt);
        return JSON.stringify(
          Object.fromEntries(balls.map((b) => [String(b.seq), `Line for ${b.seq}.`]))
        );
      }),
    };
    const queue = createCommentaryQueue({
      adapter,
      getViewerCount: () => 1,
      batchIntervalMs: 30,
      timeoutMs: 500,
      onCommentary: async (b, commentary) => {
        delivered.push({ seq: b.seq, ...commentary });
      },
    });

    queue.enqueue(ball(1, 4));
    queue.enqueue(ball(2, 2));
    queue.enqueue(ball(3, 0));

    // Nothing is delivered synchronously; ball broadcast is independent.
    expect(delivered).toHaveLength(0);
    expect(adapter.generate).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(delivered).toHaveLength(3), { timeout: 1000 });
    expect(adapter.generate).toHaveBeenCalledTimes(1);
    expect(delivered.map((d) => [d.seq, d.source, d.text])).toEqual([
      [1, 'ai', 'Line for 1.'],
      [2, 'ai', 'Line for 2.'],
      [3, 'ai', 'Line for 3.'],
    ]);

    queue.enqueue(ball(4, 6));
    await vi.waitFor(() => expect(delivered).toHaveLength(4), { timeout: 1000 });
    expect(adapter.generate).toHaveBeenCalledTimes(2);
    expect(delivered[3]).toMatchObject({ seq: 4, source: 'ai', text: 'Line for 4.' });
    queue.close();
  });

  it('respects 429 retryAfterMs: templates during backoff, then resumes AI when it clears', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const delivered = [];
    const callAt = [];
    const adapter = {
      enabled: true,
      generate: vi.fn(async ({ prompt }) => {
        callAt.push(Date.now());
        if (callAt.length === 1) {
          const err = new Error('LLM HTTP 429: rate limited');
          err.code = 'LLM_HTTP_429';
          err.status = 429;
          err.retryAfterMs = 150;
          throw err;
        }
        const { balls } = JSON.parse(prompt);
        return JSON.stringify(
          Object.fromEntries(balls.map((b) => [String(b.seq), `Line for ${b.seq}.`]))
        );
      }),
    };
    const queue = createCommentaryQueue({
      adapter,
      getViewerCount: () => 1,
      batchIntervalMs: 10,
      timeoutMs: 500,
      onCommentary: async (b, commentary) => {
        delivered.push({ seq: b.seq, ...commentary });
      },
    });

    queue.enqueue(ball(1, 4));
    await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 1000 });
    expect(delivered[0]).toMatchObject({ seq: 1, source: 'template' });
    expect(callAt).toHaveLength(1);

    // While backoff is active, new balls get templates immediately and no LLM call is made.
    queue.enqueue(ball(2, 6));
    await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 300 });
    expect(delivered[1]).toMatchObject({ seq: 2, source: 'template' });
    expect(callAt).toHaveLength(1);

    // After retryAfterMs (+100ms guard), commentary resumes with the next ball.
    await new Promise((resolve) => setTimeout(resolve, 280));
    queue.enqueue(ball(3, 1));
    await vi.waitFor(() => expect(delivered).toHaveLength(3), { timeout: 1500 });
    expect(callAt).toHaveLength(2);
    expect(callAt[1] - callAt[0]).toBeGreaterThanOrEqual(240);
    expect(delivered[2]).toMatchObject({ seq: 3, source: 'ai', text: 'Line for 3.' });

    const warned = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(warned).toContain('reason=http status=429 retryAfterMs=150');
    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('reason=rate_limited retryAfterMs=');
    expect(logged).toContain('backoff active retryAfterMs=');
    queue.close();
  });

  it('uses templates while adapter availability is blocked and resumes when it clears', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const delivered = [];
    let available = false;
    const adapter = {
      enabled: true,
      getCommentaryAvailability: vi.fn(() =>
        available
          ? { available: true, reason: null, retryAfterMs: 0 }
          : { available: false, reason: 'rate_limited', retryAfterMs: 60 }
      ),
      generate: vi.fn(async ({ prompt }) => {
        const { balls } = JSON.parse(prompt);
        return JSON.stringify(
          Object.fromEntries(balls.map((b) => [String(b.seq), `Line for ${b.seq}.`]))
        );
      }),
    };
    const queue = createCommentaryQueue({
      adapter,
      getViewerCount: () => 1,
      batchIntervalMs: 10,
      timeoutMs: 500,
      onCommentary: async (b, commentary) => {
        delivered.push({ seq: b.seq, ...commentary });
      },
    });

    queue.enqueue(ball(1, 4));
    await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 500 });
    expect(delivered[0]).toMatchObject({ seq: 1, source: 'template' });
    expect(adapter.generate).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 180));
    available = true;
    queue.enqueue(ball(2, 6));
    await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 1000 });
    expect(delivered[1]).toMatchObject({ seq: 2, source: 'ai', text: 'Line for 2.' });
    expect(adapter.generate).toHaveBeenCalledTimes(1);

    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('reason=rate_limited retryAfterMs=60');
    expect(warnSpy).not.toHaveBeenCalled();
    queue.close();
  });

  it('uses templates immediately when the daily commentary cap is reached', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const delivered = [];
    const adapter = {
      enabled: true,
      getCommentaryAvailability: vi.fn(() => ({
        available: false,
        reason: 'daily_commentary_cap',
        retryAfterMs: 3_600_000,
      })),
      generate: vi.fn(),
    };
    const queue = createCommentaryQueue({
      adapter,
      getViewerCount: () => 1,
      batchIntervalMs: 10,
      onCommentary: async (b, commentary) => {
        delivered.push({ seq: b.seq, ...commentary });
      },
    });
    queue.enqueue(ball(1, 4));
    await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 500 });
    expect(delivered[0]).toMatchObject({ seq: 1, source: 'template' });
    expect(adapter.generate).not.toHaveBeenCalled();
    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('reason=daily_commentary_cap retryAfterMs=3600000');
    queue.close();
  });

  it('delivers template immediately and never calls the LLM with zero viewers', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const delivered = [];
    const adapter = { enabled: true, generate: vi.fn() };
    const queue = createCommentaryQueue({
      adapter,
      getViewerCount: () => 0,
      batchIntervalMs: 30,
      onCommentary: async (b, commentary) => {
        delivered.push({ seq: b.seq, ...commentary });
      },
    });
    queue.enqueue(ball(1, 4));
    await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 1000 });
    expect(delivered[0]).toMatchObject({ seq: 1, source: 'template' });
    expect(adapter.generate).not.toHaveBeenCalled();
    queue.close();
  });

  it('marks a 429 innings summary as retryable once with the retry delay', async () => {
    const state = buildSampleMatchState();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapter = {
      enabled: true,
      generate: vi.fn().mockRejectedValue(
        Object.assign(new Error('LLM HTTP 429: rate limited'), {
          code: 'LLM_HTTP_429',
          status: 429,
          retryAfterMs: 1234,
        })
      ),
    };
    const result = await generateInningsSummary({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      inningsState: state.innings[0],
      adapter,
    });
    expect(result.source).toBe('template');
    expect(result.retryable).toBe(true);
    expect(result.retryAfterMs).toBe(1234);
    expect(result.errorCode).toBe('LLM_HTTP_429');
    expect(warnSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(
      'will retry once after 1234ms'
    );

    const nonRetryable = await generateInningsSummary({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      inningsState: state.innings[0],
      adapter: {
        enabled: true,
        generate: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('boom'), { code: 'LLM_HTTP_500' })),
      },
    });
    expect(nonRetryable.source).toBe('template');
    expect(nonRetryable.retryable).toBeUndefined();
  });
});

describe('Ask the match (Stage 8)', () => {
  it('returns only grounded numbers from match state and refuses unanswerable or unknown questions', async () => {
    const state = buildSampleMatchState();
    const disabledAdapter = createLlmAdapter({});

    // Score is 11/1 in 0.4 overs
    const scoreAns = await answerMatchQuestion('What is the score?', state, {
      adapter: disabledAdapter,
    });
    expect(scoreAns.answer).toContain('11/1');
    expect(scoreAns.answer).toContain('0.4');
    // Verify every number in the answer comes from the match state
    expect(
      hasOnlyAllowedNumbers(scoreAns.answer, [11, 1, 0.4, 1])
    ).toBe(true);

    // Top scorer: Aarav Sharma (11 runs off 3 balls)
    const topAns = await answerMatchQuestion('Who is the top scorer?', state, {
      adapter: disabledAdapter,
    });
    expect(topAns.answer).toContain('Aarav Sharma');
    expect(topAns.answer).toContain('11');

    // Unanswerable question
    const refused = await answerMatchQuestion('Who will win the World Cup in 2030?', state, {
      adapter: disabledAdapter,
    });
    expect(refused.intent).toBe('unsupported');
    expect(refused.answer).toMatch(/sorry|only answer/i);

    // Unknown player via LLM intent mapping
    const llmAdapter = {
      enabled: true,
      generate: vi
        .fn()
        .mockResolvedValue('{"intent":"batter_runs","player":"Virat Kohli"}'),
    };
    const unknownPlayer = await answerMatchQuestion('How many runs has Virat Kohli scored?', state, {
      adapter: llmAdapter,
    });
    expect(unknownPlayer.intent).toBe('unsupported');
    expect(unknownPlayer.answer).toContain('Virat Kohli');
  });

  it('answers top scorer and batter runs across both innings, names the innings, and uses singular units', async () => {
    const state = buildSampleMatchState();
    state.currentInnings = 2;
    state.innings.push({
      battingTeam: DEMO_MATCH.teams[1].name,
      bowlingTeam: DEMO_MATCH.teams[0].name,
      runs: 8,
      wickets: 0,
      legalBalls: 5,
      target: 12,
      extras: { total: 0, wides: 0, noballs: 0, byes: 0, legbyes: 0 },
      striker: DEMO_MATCH.teams[1].squad[0],
      nonStriker: DEMO_MATCH.teams[1].squad[1],
      currentBowler: DEMO_MATCH.teams[0].bowlers[0],
      battingStats: {
        [DEMO_MATCH.teams[1].squad[0]]: {
          name: DEMO_MATCH.teams[1].squad[0],
          runs: 7,
          balls: 4,
          fours: 1,
          sixes: 0,
          out: false,
          dismissal: 'not out',
        },
        [DEMO_MATCH.teams[1].squad[1]]: {
          name: DEMO_MATCH.teams[1].squad[1],
          runs: 1,
          balls: 1,
          fours: 0,
          sixes: 0,
          out: false,
          dismissal: 'not out',
        },
        [DEMO_MATCH.teams[1].squad[2]]: {
          name: DEMO_MATCH.teams[1].squad[2],
          runs: 0,
          balls: 0,
          fours: 0,
          sixes: 0,
          out: false,
          dismissal: null,
        },
      },
      bowlingStats: {},
      lastOver: [],
      thisOver: [],
      completed: false,
    });

    const disabledAdapter = createLlmAdapter({});

    // Innings 1's batter (11 runs off 3 balls) is still the match top scorer
    // while innings 2 is live, and the answer names the innings.
    const top = await answerMatchQuestion('Who is the top scorer?', state, {
      adapter: disabledAdapter,
    });
    expect(top.intent).toBe('top_scorer');
    expect(top.answer).toContain('Aarav Sharma');
    expect(top.answer).toContain('11 runs off 3 balls');
    expect(top.answer).toContain('in innings 1');

    // A batter in innings 2 is explicitly labeled as innings 2, with
    // singular "1 run" and "1 ball" wording.
    const singular = await answerMatchQuestion(
      'How many runs has Harish Menon scored?',
      state,
      { adapter: disabledAdapter }
    );
    expect(singular.intent).toBe('batter_runs');
    expect(singular.answer).toContain('Harish Menon');
    expect(singular.answer).toContain('1 run off 1 ball in innings 2');
    expect(singular.answer).not.toContain('1 runs');
    expect(singular.answer).not.toContain('1 balls');

    const secondInnings = await answerMatchQuestion(
      'How many runs has Karthik Subramanian scored?',
      state,
      { adapter: disabledAdapter }
    );
    expect(secondInnings.intent).toBe('batter_runs');
    expect(secondInnings.answer).toContain('7 runs off 4 balls in innings 2');
  });

  it('reports whole-match totals with an innings breakdown when a batter batted in both innings', async () => {
    const state = buildSampleMatchState();
    state.currentInnings = 2;
    const sharedName = 'Aarav Sharma';
    state.innings[0].battingStats[sharedName] = {
      name: sharedName,
      runs: 11,
      balls: 3,
      fours: 2,
      sixes: 0,
      out: false,
      dismissal: 'not out',
    };
    state.innings.push({
      battingTeam: DEMO_MATCH.teams[1].name,
      bowlingTeam: DEMO_MATCH.teams[0].name,
      runs: 4,
      wickets: 0,
      legalBalls: 2,
      extras: { total: 0 },
      battingStats: {
        [sharedName]: {
          name: sharedName,
          runs: 4,
          balls: 5,
          fours: 1,
          sixes: 0,
          out: false,
          dismissal: 'not out',
        },
      },
      bowlingStats: {},
    });

    const ans = await answerMatchQuestion(
      'How many runs has Aarav Sharma scored?',
      state,
      { adapter: createLlmAdapter({}) }
    );
    expect(ans.intent).toBe('batter_runs');
    expect(ans.answer).toContain('15 runs off 8 balls');
    expect(ans.answer).toContain('across the match');
    expect(ans.answer).toContain('innings 1: 11 runs off 3 balls');
    expect(ans.answer).toContain('innings 2: 4 runs off 5 balls');
  });

  it('enforces HTTP contract on POST /api/matches/:id/ask', async () => {
    const state = buildSampleMatchState();
    const app = createApp({
      env: testEnv,
      askOptions: { getMatchState: (id) => (id === 'demo' ? state : null) },
    });
    const token = signToken(
      { _id: 'u1', email: 'fan@example.com', name: 'Fan', role: 'fan' },
      testEnv
    );

    expect(
      (await request(app).post('/api/matches/demo/ask').send({ question: 'score?' })).status
    ).toBe(401);

    expect(
      (
        await request(app)
          .post('/api/matches/demo/ask')
          .set('Authorization', `Bearer ${token}`)
          .send({ question: '   ' })
      ).status
    ).toBe(400);

    expect(
      (
        await request(app)
          .post('/api/matches/unknown/ask')
          .set('Authorization', `Bearer ${token}`)
          .send({ question: 'score?' })
      ).status
    ).toBe(404);

    const ok = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'What is the score?' });
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty('answer');
    expect(ok.body.answer).toContain('11/1');
  });
});

describe('Innings summary (Stage 8)', () => {
  it('uses singular units in highlights for 1 run off 1 ball', () => {
    const { highlights } = computeInningsHighlights({
      battingTeam: 'Test XI',
      runs: 1,
      wickets: 0,
      legalBalls: 1,
      extras: { total: 0 },
      battingStats: {
        'Solo Opener': { name: 'Solo Opener', runs: 1, balls: 1, fours: 0, sixes: 0 },
      },
      bowlingStats: {},
      runOuts: 0,
    });
    expect(highlights[1]).toBe('Top scorer: Solo Opener with 1 run off 1 ball.');
  });

  it('computes 3 highlights and rejects LLM summary with invented numbers', async () => {
    const state = buildSampleMatchState();
    const badAdapter = {
      enabled: true,
      generate: vi.fn().mockResolvedValue('They scored 250/3 with a brilliant century.'),
    };

    const fallbackSummary = await generateInningsSummary({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      inningsState: state.innings[0],
      adapter: badAdapter,
    });
    expect(fallbackSummary.highlights).toHaveLength(3);
    expect(fallbackSummary.source).toBe('template');
    expect(fallbackSummary.text).not.toContain('250');

    const goodAdapter = {
      enabled: true,
      generate: vi
        .fn()
        .mockResolvedValue('Mumbai Meteors reached 11/1 in 0.4 overs with Aarav Sharma hitting 11 off 3 balls.'),
    };
    const aiSummary = await generateInningsSummary({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      inningsState: state.innings[0],
      adapter: goodAdapter,
    });
    expect(aiSummary.source).toBe('ai');
  });
});
