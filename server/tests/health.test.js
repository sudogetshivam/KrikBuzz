import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';

const baseEnv = {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
  JWT_SECRET: 'test-secret-key-at-least-16-chars',
};

describe('loadEnv', () => {
  it('parses valid environment with defaults and llmEnabled=false when unset', () => {
    const env = loadEnv(baseEnv);
    expect(env.PORT).toBe(4000);
    expect(env.NODE_ENV).toBe('test');
    expect(env.llmEnabled).toBe(false);
  });

  it('sets llmEnabled=true when provider, key, and model are all provided', () => {
    const env = loadEnv({
      ...baseEnv,
      LLM_PROVIDER: 'gemini',
      LLM_API_KEY: 'test-key',
      LLM_MODEL: 'gemini-2.5-flash',
    });
    expect(env.llmEnabled).toBe(true);
  });

  it('fails fast when required vars are missing or invalid', () => {
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(/MONGODB_URI/);
    expect(() =>
      loadEnv({
        MONGODB_URI: 'mongodb://127.0.0.1:27017/test',
        JWT_SECRET: 'short',
      })
    ).toThrow(/JWT_SECRET/);
  });
});

describe('GET /api/health', () => {
  it('returns { status: "ok" }', async () => {
    const app = createApp({ env: loadEnv(baseEnv) });
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('returns 404 JSON for unknown /api routes', async () => {
    const app = createApp({ env: loadEnv(baseEnv) });
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not found' });
  });

  it('serves SPA index.html for non-API routes when clientDistPath exists', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-dist-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
      const app = createApp({ env: loadEnv(baseEnv), clientDistPath: tmpDir });
      const res = await request(app).get('/matches/demo');
      expect(res.status).toBe(200);
      expect(res.text).toContain('OK');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
