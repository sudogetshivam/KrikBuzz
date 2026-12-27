import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '../../client/src/lib/api.js';
import { resolveApiUrl, resolveWsBaseUrl } from '../../client/src/lib/config.js';
import { buildWsUrl } from '../../client/src/lib/wsHelpers.js';
import {
  installFakeWebSocketClass,
  makeJsonResponse,
  setupDom,
} from './helpers/dom.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(__dirname, '../../client');
const publicDir = path.join(clientDir, 'public');

describe('client split-deployment configuration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('defaults API and WebSocket URLs to the page origin when VITE_* vars are unset', () => {
    expect(resolveApiUrl('/api/health', {})).toBe('/api/health');
    expect(resolveApiUrl('/api/matches/demo/balls?since=5', { VITE_API_URL: '' })).toBe(
      '/api/matches/demo/balls?since=5'
    );
    expect(
      buildWsUrl('demo', 12, { protocol: 'https:', host: 'frontend.example' }, {})
    ).toBe('wss://frontend.example/ws?matchId=demo&since=12');
    expect(
      buildWsUrl('demo', null, { protocol: 'http:', host: 'localhost:5173' }, {})
    ).toBe('ws://localhost:5173/ws?matchId=demo');
  });

  it('applies VITE_API_URL to every apiFetch call and preserves absolute URLs', async () => {
    expect(
      resolveApiUrl('/api/auth/login', { VITE_API_URL: 'https://api.example.com/' })
    ).toBe('https://api.example.com/api/auth/login');
    expect(
      resolveApiUrl('/api/matches', { VITE_API_URL: 'https://api.example.com/backend' })
    ).toBe('https://api.example.com/backend/api/matches');
    expect(resolveApiUrl('https://other.example/x', { VITE_API_URL: 'https://api.example.com' })).toBe(
      'https://other.example/x'
    );

    vi.stubEnv('VITE_API_URL', 'https://api.example.com/');
    const fetchMock = vi.fn(async () => makeJsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      apiFetch('/api/auth/login', {
        method: 'POST',
        body: { email: 'fan@example.test', password: 'password123' },
      })
    ).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/api/auth/login');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
  });

  it('applies VITE_WS_URL to buildWsUrl, accepting origin and full /ws forms', () => {
    expect(
      buildWsUrl(
        'demo',
        42,
        { protocol: 'https:', host: 'frontend.vercel.app' },
        { VITE_WS_URL: 'wss://backend.onrender.com' }
      )
    ).toBe('wss://backend.onrender.com/ws?matchId=demo&since=42');

    expect(
      buildWsUrl(
        'demo',
        null,
        { protocol: 'https:', host: 'frontend.vercel.app' },
        { VITE_WS_URL: 'https://backend.onrender.com/ws/' }
      )
    ).toBe('wss://backend.onrender.com/ws?matchId=demo');

    expect(
      buildWsUrl(
        'demo',
        0,
        { protocol: 'http:', host: 'localhost:5173' },
        { VITE_WS_URL: 'http://localhost:4100' }
      )
    ).toBe('ws://localhost:4100/ws?matchId=demo&since=0');

    expect(
      resolveWsBaseUrl({ protocol: 'https:', host: 'frontend.vercel.app' }, { VITE_WS_URL: 'backend.example.com' }).toString()
    ).toBe('wss://backend.example.com/ws');
  });

  it('useMatchSocket routes fetches and the WebSocket through VITE_API_URL/VITE_WS_URL', async () => {
    const cleanupDom = setupDom({ url: 'https://frontend.vercel.app/' });
    const FakeWebSocket = installFakeWebSocketClass();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubEnv('VITE_API_URL', 'https://api.example.com');
    vi.stubEnv('VITE_WS_URL', 'wss://ws.example.com');

    const fetchMock = vi.fn(async (url) => {
      const target = String(url);
      if (target === 'https://api.example.com/api/matches') {
        return makeJsonResponse({
          matches: [
            {
              _id: 'demo',
              snapshot: { seq: 10, runs: 0, wickets: 0 },
              scorecard: {},
            },
          ],
        });
      }
      if (target.startsWith('https://api.example.com/api/matches/demo/balls')) {
        return makeJsonResponse({ balls: [] });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { createRoot } = await import('react-dom/client');
      const { useMatchSocket } = await import('../../client/src/hooks/useMatchSocket.js');

      function Probe() {
        const state = useMatchSocket('demo');
        return React.createElement('div', null, String(state.balls.length));
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(React.createElement(Probe));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });

      const fetched = fetchMock.mock.calls.map(([url]) => String(url));
      expect(fetched).toContain('https://api.example.com/api/matches');
      expect(fetched.some((url) => url.startsWith('https://api.example.com/api/matches/demo/balls'))).toBe(
        true
      );
      expect(fetched.some((url) => url.startsWith('/api/'))).toBe(false);

      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(FakeWebSocket.instances[0].url).toBe(
        'wss://ws.example.com/ws?matchId=demo&since=10'
      );

      await act(async () => {
        root.unmount();
      });
      container.remove();
    } finally {
      cleanupDom();
    }
  });
});

describe('service worker and Vercel deployment contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('guards API/WebSocket paths before the same-origin check so API calls on either origin are never cached', () => {
    const sw = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
    const apiGuard = sw.indexOf("url.pathname.startsWith('/api/')");
    const wsGuard = sw.indexOf("url.pathname.startsWith('/ws/')");
    const authGuard = sw.indexOf("request.headers.has('authorization')");
    const originGuard = sw.indexOf('url.origin !== self.location.origin');
    expect(apiGuard).toBeGreaterThan(-1);
    expect(wsGuard).toBeGreaterThan(-1);
    expect(authGuard).toBeGreaterThan(-1);
    expect(originGuard).toBeGreaterThan(-1);
    expect(apiGuard).toBeLessThan(originGuard);
    expect(wsGuard).toBeLessThan(originGuard);
    expect(authGuard).toBeLessThan(originGuard);
  });

  it('does not intercept API requests on the frontend or the API origin', () => {
    const listeners = {};
    const memoryCache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => undefined),
    };
    const caches = {
      open: vi.fn(async () => memoryCache),
      keys: vi.fn(async () => []),
      delete: vi.fn(async () => true),
    };
    const self = {
      location: { origin: 'https://frontend.example' },
      addEventListener: (type, fn) => {
        listeners[type] = fn;
      },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn() },
    };
    const context = vm.createContext({
      self,
      caches,
      fetch: vi.fn(async () => ({ ok: true, clone() { return this; } })),
      console,
      URL,
      Response,
      Request,
      Headers,
    });
    vm.runInContext(fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8'), context);

    const cases = [
      { url: 'https://frontend.example/api/matches', headers: new Headers() },
      { url: 'https://api.example.com/api/matches', headers: new Headers() },
      { url: 'https://api.example.com/api/matches/demo/chat', headers: new Headers() },
      { url: 'https://api.example.com/ws?matchId=demo', headers: new Headers() },
      { url: 'https://frontend.example/api/matches', headers: new Headers({ Authorization: 'Bearer x' }) },
    ];

    for (const testCase of cases) {
      const respondWith = vi.fn();
      listeners.fetch({
        request: {
          method: 'GET',
          url: testCase.url,
          headers: testCase.headers,
          mode: 'cors',
        },
        respondWith,
      });
      expect(respondWith, testCase.url).not.toHaveBeenCalled();
    }
    expect(caches.open).not.toHaveBeenCalled();

    // A same-origin static asset is still handled by the service worker.
    const staticRespondWith = vi.fn();
    listeners.fetch({
      request: {
        method: 'GET',
        url: 'https://frontend.example/assets/app.js',
        headers: new Headers(),
        mode: 'no-cors',
      },
      respondWith: staticRespondWith,
    });
    expect(staticRespondWith).toHaveBeenCalledTimes(1);
  });

  it('ships a Vercel SPA rewrite and Node engine constraints', () => {
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.join(clientDir, 'vercel.json'), 'utf8')
    );
    expect(vercelConfig.rewrites).toEqual([
      { source: '/(.*)', destination: '/index.html' },
    ]);

    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(clientDir, '..', 'package.json'), 'utf8')
    );
    const clientPkg = JSON.parse(
      fs.readFileSync(path.join(clientDir, 'package.json'), 'utf8')
    );
    const serverPkg = JSON.parse(
      fs.readFileSync(path.join(clientDir, '..', 'server', 'package.json'), 'utf8')
    );
    for (const pkg of [rootPkg, clientPkg, serverPkg]) {
      expect(pkg.engines?.node).toBe('>=22.13.0');
    }
    expect(rootPkg.scripts.build).toContain('--workspace=server');
    expect(rootPkg.scripts.build).toContain('--workspace=client');
    expect(rootPkg.scripts.start).toBe('npm run start --workspace=server');
    expect(clientPkg.scripts.build).toBe('vite build');
    expect(serverPkg.scripts.start).toBe('node src/index.js');
  });
});
