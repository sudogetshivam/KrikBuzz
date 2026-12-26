import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { signToken } from '../src/middleware/auth.js';
import {
  bucketForRuns,
  classifyOverOutcome,
  getOpenPredictionWindow,
  scorePrediction,
} from '../src/predictions/logic.js';
import { createPredictionService } from '../src/predictions/service.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
  JWT_SECRET: 'stage6-test-secret-at-least-16-chars',
  JWT_EXPIRES_IN: '1h',
});

/**
 * In-memory repo enforcing the exact same unique index and conditional-update
 * semantics as MongoDB ({ matchId, cycle, innings, over, userId }).
 */
function createInMemoryRepo(userNames = {}) {
  const docs = [];
  let seqId = 1;

  function uniqueKey(d) {
    return `${d.matchId}|${d.cycle}|${d.innings}|${d.over}|${d.userId}`;
  }

  return {
    docs,
    async create(doc) {
      const key = uniqueKey(doc);
      if (docs.some((d) => uniqueKey(d) === key)) {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      const created = { ...doc, _id: String(seqId++) };
      docs.push(created);
      return created;
    },
    async findOpenForOver({ matchId, cycle, innings, over }) {
      return docs.filter(
        (d) =>
          d.matchId === matchId &&
          d.cycle === cycle &&
          d.innings === innings &&
          d.over === over &&
          d.status === 'open'
      );
    },
    async markScoredById(id, { points, actualRuns, actualBucket }) {
      const doc = docs.find((d) => d._id === id && d.status === 'open');
      if (!doc) return 0;
      doc.status = 'scored';
      doc.points = points;
      doc.actualRuns = actualRuns;
      doc.actualBucket = actualBucket;
      return 1;
    },
    async voidByFilter(filter) {
      let modified = 0;
      for (const doc of docs) {
        if (doc.status !== 'open') continue;
        if (filter.matchId && doc.matchId !== filter.matchId) continue;
        if (filter.cycle !== undefined && doc.cycle !== filter.cycle) continue;
        if (filter.innings !== undefined && doc.innings !== filter.innings) continue;
        if (filter.over?.$gte !== undefined && doc.over < filter.over.$gte) continue;
        doc.status = 'void';
        doc.points = 0;
        modified += 1;
      }
      return modified;
    },
    async getLeaderboard(matchId) {
      const byUser = new Map();
      for (const d of docs) {
        if (d.matchId !== matchId || d.status !== 'scored') continue;
        const curr = byUser.get(d.userId) || {
          userId: d.userId,
          name: userNames[d.userId] || 'Fan',
          points: 0,
          exactCount: 0,
          closeCount: 0,
          predictions: 0,
        };
        curr.points += d.points;
        if (d.points === 10) curr.exactCount += 1;
        if (d.points === 3) curr.closeCount += 1;
        curr.predictions += 1;
        byUser.set(d.userId, curr);
      }
      return Array.from(byUser.values()).sort(
        (a, b) => b.points - a.points || b.exactCount - a.exactCount || a.name.localeCompare(b.name)
      );
    },
  };
}

function makeState({ cycle = 1, currentInnings = 1, legalBalls = 0, thisOver = [], status = 'live' }) {
  const innings = [];
  for (let i = 1; i <= currentInnings; i += 1) {
    innings.push({
      legalBalls: i === currentInnings ? legalBalls : 120,
      thisOver: i === currentInnings ? thisOver : [],
    });
  }
  return { matchId: 'demo', cycle, currentInnings, status, innings };
}

describe('Prediction logic (Stage 6)', () => {
  it('scores exact (10), adjacent (3), and miss (0) across buckets', () => {
    expect(bucketForRuns(0)).toBe('0-5');
    expect(bucketForRuns(5)).toBe('0-5');
    expect(bucketForRuns(6)).toBe('6-10');
    expect(bucketForRuns(10)).toBe('6-10');
    expect(bucketForRuns(11)).toBe('11+');

    expect(scorePrediction('0-5', 4)).toEqual({ points: 10, actualRuns: 4, actualBucket: '0-5' });
    expect(scorePrediction('0-5', 8)).toEqual({ points: 3, actualRuns: 8, actualBucket: '6-10' });
    expect(scorePrediction('0-5', 14)).toEqual({ points: 0, actualRuns: 14, actualBucket: '11+' });
    expect(scorePrediction('11+', 9)).toEqual({ points: 3, actualRuns: 9, actualBucket: '6-10' });
  });

  it('computes open window across start, mid-over, innings change, and loop change', () => {
    // Match start: over 1 not started
    expect(getOpenPredictionWindow(makeState({ cycle: 1, currentInnings: 1, legalBalls: 0, thisOver: [] })))
      .toEqual({ cycle: 1, innings: 1, over: 1 });

    // Ball 1 bowled: over 1 started -> open over 2
    expect(getOpenPredictionWindow(makeState({ cycle: 1, currentInnings: 1, legalBalls: 1, thisOver: ['1'] })))
      .toEqual({ cycle: 1, innings: 1, over: 2 });

    // Over 1 complete, over 2 not started -> still over 2
    expect(getOpenPredictionWindow(makeState({ cycle: 1, currentInnings: 1, legalBalls: 6, thisOver: [] })))
      .toEqual({ cycle: 1, innings: 1, over: 2 });

    // During over 20 of innings 1 -> innings 2, over 1
    expect(getOpenPredictionWindow(makeState({ cycle: 1, currentInnings: 1, legalBalls: 115, thisOver: ['4'] })))
      .toEqual({ cycle: 1, innings: 2, over: 1 });

    // During over 20 of innings 2 -> next loop (cycle 2), innings 1, over 1
    expect(getOpenPredictionWindow(makeState({ cycle: 1, currentInnings: 2, legalBalls: 118, thisOver: ['1', '0'] })))
      .toEqual({ cycle: 2, innings: 1, over: 1 });
  });

  it('classifies cut-short over as scored and unbowled over as void', () => {
    expect(classifyOverOutcome({ ballsBowledInOver: 3 })).toEqual({ score: true, void: false });
    expect(classifyOverOutcome({ ballsBowledInOver: 0 })).toEqual({ score: false, void: true });
  });
});

describe('Prediction service & contract (Stage 6)', () => {
  it('blocks duplicate and concurrent submissions with 409', async () => {
    const state = makeState({ cycle: 1, currentInnings: 1, legalBalls: 1, thisOver: ['1'] });
    const repo = createInMemoryRepo({ u1: 'Alice' });
    const service = createPredictionService({
      repo,
      getMatchState: (id) => (id === 'demo' ? state : null),
    });

    const results = await Promise.allSettled([
      service.submitPrediction({ matchId: 'demo', userId: 'u1', innings: 1, over: 2, bucket: '6-10' }),
      service.submitPrediction({ matchId: 'demo', userId: 'u1', innings: 1, over: 2, bucket: '11+' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.status).toBe(409);
  });

  it('rejects late submissions and wrong windows with 409', async () => {
    const state = makeState({ cycle: 1, currentInnings: 1, legalBalls: 13, thisOver: ['2'] });
    const repo = createInMemoryRepo();
    const service = createPredictionService({
      repo,
      getMatchState: (id) => (id === 'demo' ? state : null),
    });

    // Over 3 is in progress -> only over 4 is open
    await expect(
      service.submitPrediction({ matchId: 'demo', userId: 'u1', innings: 1, over: 3, bucket: '0-5' })
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      service.submitPrediction({ matchId: 'demo', userId: 'u1', innings: 1, over: 5, bucket: '0-5' })
    ).rejects.toMatchObject({ status: 409 });
  });

  it('scores idempotently, voids abandoned cycle on restart, and ranks cumulative leaderboard', async () => {
    let state = makeState({ cycle: 1, currentInnings: 1, legalBalls: 1, thisOver: ['1'] });
    const broadcasts = [];
    const repo = createInMemoryRepo({ u1: 'Alice', u2: 'Bob' });
    const service = createPredictionService({
      repo,
      getMatchState: (id) => (id === 'demo' ? state : null),
      broadcast: (matchId, msg) => broadcasts.push({ matchId, msg }),
    });

    // Predict over 2 of cycle 1
    await service.submitPrediction({ matchId: 'demo', userId: 'u1', innings: 1, over: 2, bucket: '6-10' });
    await service.submitPrediction({ matchId: 'demo', userId: 'u2', innings: 1, over: 2, bucket: '0-5' });

    // Score over 2 with 8 runs (including extras)
    const first = await service.scoreOver({ matchId: 'demo', cycle: 1, innings: 1, over: 2, actualRuns: 8 });
    expect(first.modifiedCount).toBe(2);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].msg.type).toBe('leaderboard');

    // Second call must be a no-op (idempotent!)
    const second = await service.scoreOver({ matchId: 'demo', cycle: 1, innings: 1, over: 2, actualRuns: 8 });
    expect(second.modifiedCount).toBe(0);
    expect(broadcasts).toHaveLength(1);

    // Simulate user predicting over 3, then match restarts mid-over -> void cycle 1
    state = makeState({ cycle: 1, currentInnings: 1, legalBalls: 7, thisOver: ['0'] });
    await service.submitPrediction({ matchId: 'demo', userId: 'u1', innings: 1, over: 3, bucket: '11+' });

    const voided = await service.voidCycle({ matchId: 'demo', cycle: 1 });
    expect(voided.modifiedCount).toBe(1);

    // Restarted cycle 2: Alice predicts again and earns 3 more points (total 13)
    state = makeState({ cycle: 2, currentInnings: 1, legalBalls: 0, thisOver: [] });
    await service.submitPrediction({ matchId: 'demo', userId: 'u1', innings: 1, over: 1, bucket: '0-5' });
    await service.scoreOver({ matchId: 'demo', cycle: 2, innings: 1, over: 1, actualRuns: 7 });

    const lb = await service.getLeaderboard('demo');
    expect(lb[0]).toMatchObject({ userId: 'u1', name: 'Alice', points: 13 });
    expect(lb[1]).toMatchObject({ userId: 'u2', name: 'Bob', points: 3 });
  });

  it('enforces HTTP contract on POST /predictions and GET /leaderboard', async () => {
    const state = makeState({ cycle: 1, currentInnings: 2, legalBalls: 115, thisOver: ['4'] });
    const repo = createInMemoryRepo({ u1: 'Alice' });
    const service = createPredictionService({
      repo,
      getMatchState: (id) => (id === 'demo' ? state : null),
    });
    const app = createApp({ env: testEnv, predictionService: service });
    const token = signToken({ _id: 'u1', email: 'a@example.com', name: 'Alice', role: 'fan' }, testEnv);

    // 401 without token
    expect(
      (await request(app).post('/api/matches/demo/predictions').send({ innings: 1, over: 1, bucket: '0-5' })).status
    ).toBe(401);

    // 400 bad bucket
    expect(
      (
        await request(app)
          .post('/api/matches/demo/predictions')
          .set('Authorization', `Bearer ${token}`)
          .send({ innings: 1, over: 1, bucket: '99+' })
      ).status
    ).toBe(400);

    // 404 unknown match
    expect(
      (
        await request(app)
          .post('/api/matches/unknown/predictions')
          .set('Authorization', `Bearer ${token}`)
          .send({ innings: 1, over: 1, bucket: '0-5' })
      ).status
    ).toBe(404);

    // 201 valid next-loop prediction (during over 20 of innings 2 -> cycle 2, inn 1, over 1)
    const okRes = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(okRes.status).toBe(201);
    expect(okRes.body.prediction.cycle).toBe(2);

    // 409 duplicate
    const dupRes = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(dupRes.status).toBe(409);

    // Public leaderboard wrapper
    const lbRes = await request(app).get('/api/matches/demo/leaderboard');
    expect(lbRes.status).toBe(200);
    expect(lbRes.body).toEqual({ leaderboard: [] });
  });
});
