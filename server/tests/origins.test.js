import http from 'node:http';
import WebSocket from 'ws';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import {
  isOriginAllowed,
  parseAllowedOrigins,
  resolveAllowedOrigins,
} from '../src/config/origins.js';
import { createWsHub } from '../src/ws/hub.js';

const baseEnv = {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
  JWT_SECRET: 'origins-test-secret-at-least-16-chars',
};

function startWsServer(hubOptions = {}) {
  return new Promise((resolve) => {
    const server = http.createServer();
    const hub = createWsHub({ server, path: '/ws', ...hubOptions });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, hub, url: `ws://127.0.0.1:${port}/ws` });
    });
  });
}

function openWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(Object.assign(new Error(`Unexpected response ${res.statusCode}`), { statusCode: res.statusCode }));
    });
  });
}

function wsStatus(url, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    const finish = (status) => {
      try {
        ws.terminate();
      } catch {
        // ignore cleanup errors
      }
      resolve(status);
    };
    ws.once('open', () => finish(101));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      finish(res.statusCode);
    });
    ws.once('error', () => {
      // unexpected-response normally fires first; keep a fallback for handshake errors.
    });
  });
}

describe('CLIENT_ORIGIN parsing', () => {
  it('accepts a comma-separated list with whitespace and normalizes trailing slashes', () => {
    const origins = parseAllowedOrigins(
      ' https://frontend.example , http://localhost:4173/ , https://preview.example/path '
    );
    expect([...origins].sort()).toEqual([
      'http://localhost:4173',
      'https://frontend.example',
      'https://preview.example',
    ]);
    expect(isOriginAllowed('https://frontend.example', origins)).toBe(true);
    expect(isOriginAllowed('https://evil.example', origins)).toBe(false);
    expect(isOriginAllowed('', origins)).toBe(true);
    expect(isOriginAllowed('https://anything.example', new Set())).toBe(true);
  });

  it('prefers CLIENT_ORIGIN and falls back to legacy CORS_ORIGIN', () => {
    expect([...resolveAllowedOrigins({ CLIENT_ORIGIN: 'https://new.example' })].sort()).toEqual([
      'https://new.example',
    ]);
    expect([...resolveAllowedOrigins({ CORS_ORIGIN: 'https://old.example' })].sort()).toEqual([
      'https://old.example',
    ]);
    const env = loadEnv({
      ...baseEnv,
      CORS_ORIGIN: 'http://localhost:5173',
      CLIENT_ORIGIN: 'https://frontend.example, http://localhost:4173',
    });
    expect([...resolveAllowedOrigins(env)].sort()).toEqual([
      'http://localhost:4173',
      'https://frontend.example',
    ]);
  });
});

describe('CORS with CLIENT_ORIGIN', () => {
  const env = loadEnv({
    ...baseEnv,
    CLIENT_ORIGIN: 'https://frontend.example, http://localhost:4173',
  });
  const app = createApp({ env });

  it('sets CORS headers for allowed origins and preflight requests', async () => {
    const res = await request(app)
      .get('/api/health')
      .set('Origin', 'https://frontend.example');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('https://frontend.example');
    expect(res.headers.vary).toContain('Origin');

    const preflight = await request(app)
      .options('/api/auth/login')
      .set('Origin', 'http://localhost:4173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,authorization');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:4173');
    expect(preflight.headers['access-control-allow-methods']).toContain('POST');
    expect(preflight.headers['access-control-allow-headers']).toContain('Authorization');
  });

  it('omits CORS headers for origins outside the list', async () => {
    const res = await request(app)
      .get('/api/health')
      .set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows requests without an Origin header (tests/curl)', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('WebSocket origin check', () => {
  let ctx = null;
  const sockets = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    if (ctx) {
      await ctx.hub.close();
      await new Promise((resolve) => ctx.server.close(resolve));
      ctx = null;
    }
  });

  it('allows listed origins, missing Origin header, and rejects other origins with 403', async () => {
    ctx = await startWsServer({
      allowedOrigins: parseAllowedOrigins('https://frontend.example,http://localhost:4173'),
    });

    const allowed = await openWs(`${ctx.url}?matchId=demo`, {
      Origin: 'https://frontend.example',
    });
    sockets.push(allowed);
    expect(allowed.readyState).toBe(WebSocket.OPEN);

    const noOrigin = await openWs(`${ctx.url}?matchId=demo`);
    sockets.push(noOrigin);
    expect(noOrigin.readyState).toBe(WebSocket.OPEN);

    expect(await wsStatus(`${ctx.url}?matchId=demo`)).toBe(101);
    expect(
      await wsStatus(`${ctx.url}?matchId=demo`, { Origin: 'https://evil.example' })
    ).toBe(403);
    expect(
      await wsStatus(`${ctx.url}?matchId=demo`, { Origin: 'http://localhost:4173' })
    ).toBe(101);
  });

  it('allows any origin when CLIENT_ORIGIN is not configured', async () => {
    ctx = await startWsServer({ allowedOrigins: parseAllowedOrigins('') });
    expect(
      await wsStatus(`${ctx.url}?matchId=demo`, { Origin: 'https://anything.example' })
    ).toBe(101);
  });
});
