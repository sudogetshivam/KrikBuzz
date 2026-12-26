import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { answerMatchQuestion } from '../src/ai/ask.js';
import {
  createCommentaryQueue,
  generateBallCommentary,
} from '../src/ai/commentary.js';
import {
  allowedNumbersFromBall,
  extractNumbers,
  hasOnlyAllowedNumbers,
} from '../src/ai/guardrails.js';
import { createLlmAdapter } from '../src/ai/llmAdapter.js';
import { generateInningsSummary } from '../src/ai/summary.js';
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
  it('rejects hallucinated numbers from LLM and falls back to template', async () => {
    const adapter = {
      enabled: true,
      generate: vi.fn().mockResolvedValue('FOUR! That brings up his 100 off 42 balls!'),
    };
    const res = await generateBallCommentary(
      {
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
      },
      { adapter, getViewerCount: () => 5 }
    );
    expect(res.source).toBe('template');
    expect(res.text).toContain('FOUR');
    expect(res.text).not.toContain('100');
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
