import request from 'supertest';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeServer } from '../src/compose.js';
import { loadEnv } from '../src/config/env.js';
import { signToken } from '../src/middleware/auth.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
  JWT_SECRET: 'e2e-test-secret-at-least-16-chars',
  JWT_EXPIRES_IN: '1h',
});

function createMemoryRepos() {
  const matches = new Map();
  const balls = [];
  const predictions = [];
  const chats = [];
  const summaries = [];
  let pId = 1;
  let cId = 1;

  const matchRepo = {
    balls,
    async ensureMatch(cfg) {
      if (!matches.has(cfg._id)) {
        matches.set(cfg._id, {
          _id: cfg._id,
          teams: cfg.teams,
          cycle: 1,
          status: 'live',
        });
      }
      return { ...matches.get(cfg._id) };
    },
    async updateMatch(matchId, patch) {
      const next = { ...matches.get(matchId), ...patch };
      matches.set(matchId, next);
      return { ...next };
    },
    async getGlobalLastSeq(matchId) {
      const list = balls.filter((b) => b.matchId === matchId);
      return list.length ? Math.max(...list.map((b) => b.seq)) : 0;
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
      const saved = { ...ball };
      balls.push(saved);
      return saved;
    },
    async updateBallCommentary(matchId, seq, commentary) {
      const found = balls.find((b) => b.matchId === matchId && b.seq === seq);
      if (found) found.commentary = commentary;
    },
  };

  const predictionRepo = {
    async create(doc) {
      const dup = predictions.some(
        (p) =>
          p.matchId === doc.matchId &&
          p.cycle === doc.cycle &&
          p.innings === doc.innings &&
          p.over === doc.over &&
          p.userId === doc.userId
      );
      if (dup) {
        const err = new Error('E11000 duplicate');
        err.code = 11000;
        throw err;
      }
      const created = { ...doc, _id: String(pId++) };
      predictions.push(created);
      return created;
    },
    async findOpenForOver({ matchId, cycle, innings, over }) {
      return predictions.filter(
        (p) =>
          p.matchId === matchId &&
          p.cycle === cycle &&
          p.innings === innings &&
          p.over === over &&
          p.status === 'open'
      );
    },
    async markScoredById(id, { points, actualRuns, actualBucket }) {
      const p = predictions.find((d) => d._id === id && d.status === 'open');
      if (!p) return 0;
      p.status = 'scored';
      p.points = points;
      p.actualRuns = actualRuns;
      p.actualBucket = actualBucket;
      return 1;
    },
    async voidByFilter(filter) {
      let count = 0;
      for (const p of predictions) {
        if (p.status !== 'open') continue;
        if (filter.matchId && p.matchId !== filter.matchId) continue;
        if (filter.cycle !== undefined && p.cycle !== filter.cycle) continue;
        if (filter.innings !== undefined && p.innings !== filter.innings) continue;
        if (filter.over?.$gte !== undefined && p.over < filter.over.$gte) continue;
        p.status = 'void';
        p.points = 0;
        count += 1;
      }
      return count;
    },
    async findByUser(matchId, userId, limit = 30) {
      return predictions
        .filter((p) => p.matchId === matchId && String(p.userId) === String(userId))
        .sort(
          (a, b) =>
            b.cycle - a.cycle || b.innings - a.innings || b.over - a.over
        )
        .slice(0, limit);
    },
    async getLeaderboard(matchId) {
      const byUser = new Map();
      for (const p of predictions) {
        if (p.matchId !== matchId || p.status !== 'scored') continue;
        const row = byUser.get(p.userId) || {
          userId: p.userId,
          name: 'Fan',
          points: 0,
          exactCount: 0,
          closeCount: 0,
          predictions: 0,
        };
        row.points += p.points;
        if (p.points === 10) row.exactCount += 1;
        if (p.points === 3) row.closeCount += 1;
        row.predictions += 1;
        byUser.set(p.userId, row);
      }
      return Array.from(byUser.values()).sort((a, b) => b.points - a.points);
    },
  };

  const chatRepo = {
    async create({ matchId, userId, userName, text }) {
      const msg = {
        id: String(cId++),
        matchId,
        userId,
        userName,
        text,
        createdAt: new Date().toISOString(),
      };
      chats.push(msg);
      return msg;
    },
    async listRecent(matchId, limit = 50) {
      return chats.filter((c) => c.matchId === matchId).slice(-limit);
    },
  };

  const summaryRepo = {
    async save(summary) {
      const existing = summaries.find(
        (s) =>
          s.matchId === summary.matchId &&
          s.cycle === summary.cycle &&
          s.innings === summary.innings
      );
      if (existing) Object.assign(existing, summary);
      else summaries.push(summary);
      return summary;
    },
    async exists({ matchId, cycle, innings }) {
      return summaries.some(
        (s) => s.matchId === matchId && s.cycle === cycle && s.innings === innings
      );
    },
    async listByMatch(matchId) {
      return summaries.filter((s) => s.matchId === matchId);
    },
  };

  return { matchRepo, predictionRepo, chatRepo, summaryRepo, summaries };
}

describe('End-to-end composition (Step B)', () => {
  let composed = null;

  afterEach(async () => {
    if (composed) {
      await composed.close();
      composed = null;
    }
  });

  it('boots composeServer and hits every contract endpoint + WebSocket with zero 404s', async () => {
    const repos = createMemoryRepos();
    composed = composeServer({
      env: testEnv,
      ...repos,
      intervalMs: 60_000,
    });
    await composed.init();

    await new Promise((resolve) => composed.server.listen(0, '127.0.0.1', resolve));
    const { port } = composed.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const fanToken = signToken(
      { _id: 'fan1', email: 'fan@example.com', name: 'Fan One', role: 'fan' },
      testEnv
    );
    const adminToken = signToken(
      { _id: 'adm1', email: 'admin@example.com', name: 'Admin', role: 'admin' },
      testEnv
    );

    // 1. Health
    const health = await request(baseUrl).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });

    // 2. Auth routes mounted (validation returns 400, NOT 404)
    expect((await request(baseUrl).post('/api/auth/signup').send({})).status).toBe(400);
    expect((await request(baseUrl).post('/api/auth/login').send({})).status).toBe(400);

    // 3. Matches & Match detail
    const matchesRes = await request(baseUrl).get('/api/matches');
    expect(matchesRes.status).toBe(200);
    expect(matchesRes.body.matches).toHaveLength(1);

    const detailRes = await request(baseUrl).get('/api/matches/demo');
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.match._id).toBe('demo');
    expect(detailRes.body.scorecard.innings).toHaveLength(1);

    // 4. Predictions window & submit + Leaderboard
    const winRes = await request(baseUrl).get('/api/matches/demo/predictions/window');
    expect(winRes.status).toBe(200);
    const { innings, over } = winRes.body.window;

    const predRes = await request(baseUrl)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings, over, bucket: '6-10' });
    expect(predRes.status).toBe(201);

    const lbRes = await request(baseUrl).get('/api/matches/demo/leaderboard');
    expect(lbRes.status).toBe(200);
    expect(Array.isArray(lbRes.body.leaderboard)).toBe(true);

    // User's own predictions include their picks (auth required)
    expect(
      (await request(baseUrl).get('/api/matches/demo/predictions/me')).status
    ).toBe(401);
    const myPreds = await request(baseUrl)
      .get('/api/matches/demo/predictions/me')
      .set('Authorization', `Bearer ${fanToken}`);
    expect(myPreds.status).toBe(200);
    expect(myPreds.body.predictions).toHaveLength(1);
    expect(myPreds.body.predictions[0]).toMatchObject({
      innings,
      over,
      bucket: '6-10',
      status: 'open',
    });

    // Stored summaries endpoint
    const summariesRes = await request(baseUrl).get('/api/matches/demo/summaries');
    expect(summariesRes.status).toBe(200);
    expect(Array.isArray(summariesRes.body.summaries)).toBe(true);

    // 5. Simulate ball (fan 403, admin 200)
    expect(
      (
        await request(baseUrl)
          .post('/api/matches/demo/simulate')
          .set('Authorization', `Bearer ${fanToken}`)
          .send({ action: 'ball' })
      ).status
    ).toBe(403);

    const sim1 = await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'ball' });
    expect(sim1.status).toBe(200);
    expect(sim1.body).toMatchObject({ action: 'ball' });
    expect(sim1.body.ball.seq).toBe(1);
    expect(sim1.body.snapshot).toBeTruthy();
    expect(sim1.body.scorecard).toBeTruthy();

    // 6. Balls endpoint
    const ballsRes = await request(baseUrl).get('/api/matches/demo/balls?since=0');
    expect(ballsRes.status).toBe(200);
    expect(ballsRes.body.balls.map((b) => b.seq)).toEqual([1]);

    // 7. WebSocket replay (?since=0) + live ball broadcast
    const wsMessages = [];
    const ws = new WebSocket(`${wsUrl}?matchId=demo&since=0`);
    await new Promise((resolve, reject) => {
      ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'ball' });

    await new Promise((r) => setTimeout(r, 80));
    ws.close();

    const ballSeqs = wsMessages
      .filter((m) => m.type === 'ball')
      .map((m) => m.seq);
    expect(ballSeqs).toEqual([1, 2]);
    expect(wsMessages.find((m) => m.type === 'ball' && m.seq === 2)?.sentAt).toBeTypeOf('number');

    // 8. Chat POST + GET
    const chatPost = await request(baseUrl)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Great match!' });
    expect(chatPost.status).toBe(201);
    expect(chatPost.body.message.text).toBe('Great match!');

    const chatGet = await request(baseUrl).get('/api/matches/demo/chat');
    expect(chatGet.status).toBe(200);
    expect(chatGet.body.messages).toHaveLength(1);

    // 9. Ask
    const askRes = await request(baseUrl)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: 'What is the score?' });
    expect(askRes.status).toBe(200);
    expect(typeof askRes.body.answer).toBe('string');
  });

  it('retries a 429 innings summary once later and replaces the stored template summary', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const repos = createMemoryRepos();
      const summaryPrompts = [];
      const adapter = {
        enabled: true,
        generate: vi.fn(async ({ prompt }) => {
          summaryPrompts.push(prompt);
          if (summaryPrompts.length === 1) {
            throw Object.assign(new Error('LLM HTTP 429: rate limited'), {
              code: 'LLM_HTTP_429',
              status: 429,
              retryAfterMs: 30,
            });
          }
          const { highlights } = JSON.parse(prompt);
          return highlights.join(' ');
        }),
      };
      composed = composeServer({
        env: testEnv,
        ...repos,
        adapter,
        intervalMs: 60_000,
        rng: () => 0.5, // no wickets, exactly 20 overs in innings 1
      });
      await composed.init();

      for (let i = 0; i < 120; i += 1) {
        await composed.simulator.stepBall();
      }

      // First attempt stored the template fallback immediately.
      expect(repos.summaries).toHaveLength(1);
      expect(repos.summaries[0]).toMatchObject({
        matchId: 'demo',
        cycle: 1,
        innings: 1,
        source: 'template',
      });
      expect(adapter.generate).toHaveBeenCalledTimes(1);

      // Retry runs once after the retry delay and overwrites the same summary.
      await vi.waitFor(
        () => {
          expect(repos.summaries[0].source).toBe('ai');
        },
        { timeout: 2000 }
      );
      expect(adapter.generate).toHaveBeenCalledTimes(2);
      expect(repos.summaries).toHaveLength(1);
      expect(repos.summaries[0].text).toContain('Mumbai Meteors finished on');

      // No further retries are scheduled.
      await new Promise((r) => setTimeout(r, 400));
      expect(adapter.generate).toHaveBeenCalledTimes(2);
      const warned = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warned).toContain('scheduling one retry');
      expect(logSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(
        'retry succeeded'
      );
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('wires CLIENT_ORIGIN into CORS and the WebSocket origin check', async () => {
    const repos = createMemoryRepos();
    const env = loadEnv({
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
      JWT_SECRET: 'e2e-origin-secret-at-least-16-chars',
      JWT_EXPIRES_IN: '1h',
      CLIENT_ORIGIN: 'https://frontend.example, http://localhost:4173',
    });
    composed = composeServer({ env, ...repos, intervalMs: 60_000 });
    await composed.init();
    await new Promise((resolve) => composed.server.listen(0, '127.0.0.1', resolve));
    const { port } = composed.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=demo`;

    const allowedCors = await request(baseUrl)
      .get('/api/health')
      .set('Origin', 'https://frontend.example');
    expect(allowedCors.status).toBe(200);
    expect(allowedCors.headers['access-control-allow-origin']).toBe('https://frontend.example');

    const deniedCors = await request(baseUrl)
      .get('/api/health')
      .set('Origin', 'https://evil.example');
    expect(deniedCors.status).toBe(200);
    expect(deniedCors.headers['access-control-allow-origin']).toBeUndefined();

    const noOrigin = await request(baseUrl).get('/api/health');
    expect(noOrigin.status).toBe(200);

    const wsOpen = (headers = {}) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
        ws.once('unexpected-response', (_req, res) => {
          res.resume();
          reject(Object.assign(new Error('rejected'), { statusCode: res.statusCode }));
        });
      });

    const allowedWs = await wsOpen({ Origin: 'https://frontend.example' });
    allowedWs.terminate();
    const noOriginWs = await wsOpen();
    noOriginWs.terminate();
    await expect(wsOpen({ Origin: 'https://evil.example' })).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('wires LLM_COMMENTARY_INTERVAL_MS into the queue and daily cap/fallback into the adapter', async () => {
    const repos = createMemoryRepos();
    const env = loadEnv({
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
      JWT_SECRET: 'e2e-test-secret-at-least-16-chars',
      JWT_EXPIRES_IN: '1h',
      LLM_PROVIDER: 'groq',
      LLM_API_KEY: 'test-key',
      LLM_MODEL: 'openai/gpt-oss-20b',
      LLM_COMMENTARY_INTERVAL_MS: '5000',
      LLM_DAILY_COMMENTARY_CAP: '17',
      LLM_FALLBACK_PROVIDER: 'gemini',
      LLM_FALLBACK_API_KEY: 'fallback-test-key',
      LLM_FALLBACK_MODEL: 'gemini-2.0-flash',
    });
    composed = composeServer({
      env,
      ...repos,
      intervalMs: 60_000,
    });
    expect(composed.commentaryQueue.getBatchIntervalMs()).toBe(5000);
    expect(composed.adapter.getStats().dailyCommentary).toMatchObject({
      cap: 17,
      capSource: 'env',
      intervalMs: 5000,
      estimatedMinutes: 1.42,
    });
    expect(composed.adapter.fallback).toMatchObject({ enabled: true, provider: 'gemini' });
  });
});
