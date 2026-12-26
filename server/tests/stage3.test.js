import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createMatchSimulator } from '../src/engine/simulator.js';
import { DEMO_MATCH } from '../src/engine/teams.js';
import { signToken } from '../src/middleware/auth.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
  JWT_SECRET: 'stage3-test-secret-at-least-16-chars',
  JWT_EXPIRES_IN: '1h',
});

function createInMemoryMatchRepo() {
  const matches = new Map();
  const balls = [];

  return {
    matches,
    balls,
    async ensureMatch(matchConfig) {
      if (!matches.has(matchConfig._id)) {
        matches.set(matchConfig._id, {
          _id: matchConfig._id,
          teams: matchConfig.teams,
          cycle: 1,
          status: 'live',
        });
      }
      return { ...matches.get(matchConfig._id) };
    },
    async updateMatch(matchId, patch) {
      const curr = matches.get(matchId);
      const next = { ...curr, ...patch };
      matches.set(matchId, next);
      return { ...next };
    },
    async getGlobalLastSeq(matchId) {
      const forMatch = balls.filter((b) => b.matchId === matchId);
      return forMatch.length === 0 ? 0 : Math.max(...forMatch.map((b) => b.seq));
    },
    async getBallsForCycle(matchId, cycle) {
      return balls
        .filter((b) => b.matchId === matchId && b.cycle === cycle)
        .sort((a, b) => a.seq - b.seq);
    },
    async getBallsAfter(matchId, sinceSeq) {
      return balls
        .filter((b) => b.matchId === matchId && b.seq > sinceSeq)
        .sort((a, b) => a.seq - b.seq);
    },
    async saveBall(ball) {
      if (balls.some((b) => b.matchId === ball.matchId && b.seq === ball.seq)) {
        const err = new Error('E11000 duplicate seq');
        err.code = 11000;
        throw err;
      }
      balls.push({ ...ball });
      return { ...ball };
    },
    async updateBallCommentary(matchId, seq, commentary) {
      const found = balls.find((b) => b.matchId === matchId && b.seq === seq);
      if (found) found.commentary = commentary;
    },
  };
}

function makeRng(seed = 42) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

describe('Stage 3: Simulator, boot rebuild & match routes', () => {
  it('rebuilds state after kill & restart with zero duplicate or missing seq', async () => {
    const repo = createInMemoryMatchRepo();
    const rng1 = makeRng(10);

    // Instance #1 produces 8 balls, then is "killed" (stopped)
    const sim1 = createMatchSimulator({
      matchConfig: DEMO_MATCH,
      repo,
      rng: rng1,
    });
    await sim1.init();
    for (let i = 0; i < 8; i += 1) {
      await sim1.stepBall();
    }
    const snapshotBeforeKill = sim1.getMatchSummary().snapshot;
    sim1.stop();

    // Instance #2 boots fresh from the same persistent repo
    const sim2 = createMatchSimulator({
      matchConfig: DEMO_MATCH,
      repo,
      rng: makeRng(20),
    });
    await sim2.init();
    const rebuiltSnapshot = sim2.getMatchSummary().snapshot;
    expect(rebuiltSnapshot.seq).toBe(snapshotBeforeKill.seq);
    expect(rebuiltSnapshot.runs).toBe(snapshotBeforeKill.runs);
    expect(rebuiltSnapshot.wickets).toBe(snapshotBeforeKill.wickets);
    expect(rebuiltSnapshot.legalBalls).toBe(snapshotBeforeKill.legalBalls);

    // Produce 5 more balls after restart
    for (let i = 0; i < 5; i += 1) {
      await sim2.stepBall();
    }

    const allSeqs = repo.balls.map((b) => b.seq);
    expect(allSeqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

    // Restart mid-over: cycle increments to 2, seq continues monotonically at 14
    await sim2.restartMatch();
    const afterRestart = await sim2.stepBall();
    expect(afterRestart.ball.cycle).toBe(2);
    expect(afterRestart.ball.seq).toBe(14);
  });

  it('serializes concurrent stepBall calls via single queue with no duplicate seq', async () => {
    const repo = createInMemoryMatchRepo();
    const sim = createMatchSimulator({
      matchConfig: DEMO_MATCH,
      repo,
      rng: makeRng(99),
    });
    await sim.init();

    await Promise.all([sim.stepBall(), sim.stepBall(), sim.stepBall(), sim.stepBall()]);
    expect(repo.balls.map((b) => b.seq)).toEqual([1, 2, 3, 4]);
  });

  it('serves GET /matches, GET /matches/:id, GET /matches/:id/balls and guards POST /simulate', async () => {
    const repo = createInMemoryMatchRepo();
    const sim = createMatchSimulator({
      matchConfig: DEMO_MATCH,
      repo,
      rng: makeRng(7),
    });
    await sim.init();
    await sim.stepBall();
    await sim.stepBall();

    const simulators = new Map([['demo', sim]]);
    const app = createApp({
      env: testEnv,
      matchesOptions: { simulators, ballRepo: repo },
    });

    const fanToken = signToken(
      { _id: 'f1', email: 'fan@example.com', name: 'Fan', role: 'fan' },
      testEnv
    );
    const adminToken = signToken(
      { _id: 'a1', email: 'admin@example.com', name: 'Admin', role: 'admin' },
      testEnv
    );

    const listRes = await request(app).get('/api/matches');
    expect(listRes.status).toBe(200);
    expect(listRes.body.matches).toHaveLength(1);
    expect(listRes.body.matches[0]._id).toBe('demo');

    const detailRes = await request(app).get('/api/matches/demo');
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.match._id).toBe('demo');
    expect(detailRes.body.snapshot.seq).toBe(2);
    expect(detailRes.body.scorecard.innings).toHaveLength(1);

    expect((await request(app).get('/api/matches/nope')).status).toBe(404);

    const ballsRes = await request(app).get('/api/matches/demo/balls?since=1');
    expect(ballsRes.status).toBe(200);
    expect(ballsRes.body.balls.map((b) => b.seq)).toEqual([2]);

    expect((await request(app).get('/api/matches/demo/balls?since=abc')).status).toBe(400);

    // /simulate auth & role checks
    expect((await request(app).post('/api/matches/demo/simulate')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/matches/demo/simulate')
          .set('Authorization', `Bearer ${fanToken}`)
      ).status
    ).toBe(403);

    const simBallRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'ball' });
    expect(simBallRes.status).toBe(200);
    expect(simBallRes.body.ball.seq).toBe(3);

    const simRestartRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'restart' });
    expect(simRestartRes.status).toBe(200);
    expect(simRestartRes.body.snapshot.cycle).toBe(2);
    expect(simRestartRes.body.snapshot.seq).toBe(3);
  });
});
