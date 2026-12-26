import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { seedAdmin } from '../src/db/seedAdmin.js';
import { requireAuth, requireRole } from '../src/middleware/auth.js';
import { User } from '../src/models/User.js';
import { createAuthRouter } from '../src/routes/auth.js';
import { clearTestDb, startTestDb, stopTestDb } from './setup.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
  JWT_SECRET: 'stage1-test-secret-at-least-16-chars',
  JWT_EXPIRES_IN: '1h',
  ADMIN_EMAIL: 'admin@krikbuzz.test',
  ADMIN_PASSWORD: 'StrongAdminPassword123!',
  ADMIN_NAME: 'Match Admin',
});

function buildTestApp(authRateLimit) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ env: testEnv, ...authRateLimit }));

  app.get('/api/protected', requireAuth(testEnv), (req, res) => {
    res.json({ user: req.user });
  });

  app.post(
    '/api/admin-only',
    requireAuth(testEnv),
    requireRole('admin'),
    (_req, res) => {
      res.json({ ok: true });
    }
  );

  return app;
}

beforeAll(async () => {
  await startTestDb();
});

beforeEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await stopTestDb();
});

describe('Auth contract (Stage 1)', () => {
  it('signs up a user and returns { token, user } without passwordHash', async () => {
    const app = createApp({ env: testEnv });

    const res = await request(app).post('/api/auth/signup').send({
      email: 'FanOne@Example.com',
      password: 'password123',
      name: 'Fan One',
    });

    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user).toMatchObject({
      email: 'fanone@example.com',
      name: 'Fan One',
      role: 'fan',
    });
    expect(res.body.user.id).toBeTruthy();
    expect(res.body.user).not.toHaveProperty('passwordHash');
  });

  it('ignores role in signup body and always assigns fan', async () => {
    const app = buildTestApp();

    const signupRes = await request(app).post('/api/auth/signup').send({
      email: 'sneaky@example.com',
      password: 'password123',
      name: 'Sneaky Fan',
      role: 'admin',
    });

    expect(signupRes.status).toBe(201);
    expect(signupRes.body.user.role).toBe('fan');

    const stored = await User.findOne({ email: 'sneaky@example.com' }).lean();
    expect(stored.role).toBe('fan');

    const adminRes = await request(app)
      .post('/api/admin-only')
      .set('Authorization', `Bearer ${signupRes.body.token}`);

    expect(adminRes.status).toBe(403);
  });

  it('returns 409 on duplicate email signup', async () => {
    const app = createApp({ env: testEnv });
    const payload = {
      email: 'dup@example.com',
      password: 'password123',
      name: 'Dup User',
    };

    const first = await request(app).post('/api/auth/signup').send(payload);
    expect(first.status).toBe(201);

    const second = await request(app).post('/api/auth/signup').send(payload);
    expect(second.status).toBe(409);
  });

  it('returns 400 on invalid signup and login payloads', async () => {
    const app = createApp({ env: testEnv });

    const badSignup = await request(app).post('/api/auth/signup').send({
      email: 'not-an-email',
      password: '123',
      name: '',
    });
    expect(badSignup.status).toBe(400);

    const badLogin = await request(app).post('/api/auth/login').send({
      email: 'not-an-email',
      password: '',
    });
    expect(badLogin.status).toBe(400);
  });

  it('logs in with valid credentials and rejects wrong credentials with 401', async () => {
    const app = createApp({ env: testEnv });

    await request(app).post('/api/auth/signup').send({
      email: 'user@example.com',
      password: 'password123',
      name: 'Test User',
    });

    const okRes = await request(app).post('/api/auth/login').send({
      email: 'USER@example.com',
      password: 'password123',
    });
    expect(okRes.status).toBe(200);
    expect(typeof okRes.body.token).toBe('string');
    expect(okRes.body.user.email).toBe('user@example.com');
    expect(okRes.body.user).not.toHaveProperty('passwordHash');

    const wrongPass = await request(app).post('/api/auth/login').send({
      email: 'user@example.com',
      password: 'wrong-password',
    });
    expect(wrongPass.status).toBe(401);

    const unknownUser = await request(app).post('/api/auth/login').send({
      email: 'missing@example.com',
      password: 'password123',
    });
    expect(unknownUser.status).toBe(401);
  });

  it('returns 401 when Bearer token is missing or invalid', async () => {
    const app = buildTestApp();

    const noHeader = await request(app).get('/api/protected');
    expect(noHeader.status).toBe(401);

    const badScheme = await request(app)
      .get('/api/protected')
      .set('Authorization', 'Basic abc');
    expect(badScheme.status).toBe(401);

    const badToken = await request(app)
      .get('/api/protected')
      .set('Authorization', 'Bearer not-a-real-jwt');
    expect(badToken.status).toBe(401);
  });

  it('returns 403 for fan on admin route and 200 for seeded admin', async () => {
    await seedAdmin(testEnv);
    const app = buildTestApp();

    const fanRes = await request(app).post('/api/auth/signup').send({
      email: 'fan@example.com',
      password: 'password123',
      name: 'Regular Fan',
    });
    const fanAdminTry = await request(app)
      .post('/api/admin-only')
      .set('Authorization', `Bearer ${fanRes.body.token}`);
    expect(fanAdminTry.status).toBe(403);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: testEnv.ADMIN_EMAIL,
      password: testEnv.ADMIN_PASSWORD,
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.user.role).toBe('admin');

    const adminTry = await request(app)
      .post('/api/admin-only')
      .set('Authorization', `Bearer ${adminLogin.body.token}`);
    expect(adminTry.status).toBe(200);
    expect(adminTry.body).toEqual({ ok: true });
  });

  it('seedAdmin is idempotent and skips cleanly when env vars are unset', async () => {
    const first = await seedAdmin(testEnv);
    expect(first).toEqual({ seeded: true, email: testEnv.ADMIN_EMAIL, created: true });

    const second = await seedAdmin(testEnv);
    expect(second).toEqual({ seeded: true, email: testEnv.ADMIN_EMAIL, created: false });

    const count = await User.countDocuments({ email: testEnv.ADMIN_EMAIL });
    expect(count).toBe(1);

    const skipped = await seedAdmin({});
    expect(skipped).toEqual({ seeded: false });
  });

  it('does not block 50 auth requests from one IP and enforces 429 when limit exceeded', async () => {
    const generousApp = buildTestApp();
    for (let i = 0; i < 50; i += 1) {
      const res = await request(generousApp).post('/api/auth/login').send({
        email: 'nobody@example.com',
        password: 'password123',
      });
      expect(res.status).toBe(401);
    }

    const strictApp = buildTestApp({ rateLimitMax: 2, rateLimitWindowMs: 60_000 });
    const r1 = await request(strictApp).post('/api/auth/login').send({
      email: 'nobody@example.com',
      password: 'password123',
    });
    const r2 = await request(strictApp).post('/api/auth/login').send({
      email: 'nobody@example.com',
      password: 'password123',
    });
    const r3 = await request(strictApp).post('/api/auth/login').send({
      email: 'nobody@example.com',
      password: 'password123',
    });

    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    expect(r3.status).toBe(429);
    expect(r3.headers['retry-after']).toBeTruthy();
  });
});
