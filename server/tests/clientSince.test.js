import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBallsUrl,
  buildWsUrl,
  computeInitialBallsSince,
  DEFAULT_MAX_BALLS,
} from '../../client/src/lib/wsHelpers.js';
import {
  installFakeWebSocketClass,
  makeJsonResponse,
  setupDom,
} from './helpers/dom.js';

describe('client catch-up cursor never requests since=0 as history grows', () => {
  it('uses a bounded sliding window for the initial HTTP balls request', () => {
    expect(computeInitialBallsSince(0, DEFAULT_MAX_BALLS)).toBe(0);
    expect(computeInitialBallsSince(null, DEFAULT_MAX_BALLS)).toBe(0);
    expect(computeInitialBallsSince(300, DEFAULT_MAX_BALLS)).toBe(0);
    expect(computeInitialBallsSince(301, DEFAULT_MAX_BALLS)).toBe(1);
    expect(computeInitialBallsSince(1000, DEFAULT_MAX_BALLS)).toBe(700);
    expect(computeInitialBallsSince(5000, DEFAULT_MAX_BALLS)).toBe(4700);
    expect(computeInitialBallsSince(1_000_000, DEFAULT_MAX_BALLS)).toBe(999700);

    for (const latestSeq of [301, 500, 1000, 5000, 1_000_000]) {
      const url = buildBallsUrl('demo', computeInitialBallsSince(latestSeq, DEFAULT_MAX_BALLS));
      expect(url).not.toContain('since=0');
      expect(url).toBe(`/api/matches/demo/balls?since=${latestSeq - DEFAULT_MAX_BALLS}`);
    }

    const wsUrl = buildWsUrl('demo', 1000, {
      protocol: 'https:',
      host: 'example.test',
    });
    expect(wsUrl).toBe('wss://example.test/ws?matchId=demo&since=1000');
  });

  describe('useMatchSocket network calls', () => {
    let cleanupDom;
    let FakeWebSocket;

    beforeEach(() => {
      cleanupDom = setupDom();
      FakeWebSocket = installFakeWebSocketClass();
      vi.stubGlobal('WebSocket', FakeWebSocket);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      cleanupDom?.();
      cleanupDom = null;
    });

    it('fetches the latest 300-ball window and reconnects with the last seq (never since=0)', async () => {
      const fetchMock = vi.fn(async (url) => {
        const target = String(url);
        if (target === '/api/matches') {
          return makeJsonResponse({
            matches: [
              {
                _id: 'demo',
                snapshot: { seq: 1000, runs: 120, wickets: 3 },
                scorecard: {},
              },
            ],
          });
        }
        if (target.includes('/balls')) {
          return makeJsonResponse({ balls: [] });
        }
        return makeJsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      const { createRoot } = await import('react-dom/client');
      const { useMatchSocket } = await import('../../client/src/hooks/useMatchSocket.js');

      let latestHook;
      function Probe() {
        latestHook = useMatchSocket('demo');
        return React.createElement('div', { id: 'ball-count' }, String(latestHook.balls.length));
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

      expect(FakeWebSocket.instances).toHaveLength(1);
      const firstWs = FakeWebSocket.instances[0];
      expect(firstWs.url).toContain('matchId=demo');
      expect(firstWs.url).toContain('since=1000');

      const initialFetchUrls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(initialFetchUrls).toContain('/api/matches/demo/balls?since=700');
      expect(initialFetchUrls.some((url) => url.includes('since=0'))).toBe(false);

      // Open the socket: it runs a gap HTTP fetch using lastSeqRef (1000).
      firstWs.readyState = FakeWebSocket.OPEN;
      await act(async () => {
        await firstWs.onopen();
      });
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(
        '/api/matches/demo/balls?since=1000'
      );

      // Receive one live ball (seq 1001), then simulate a disconnect.
      await act(async () => {
        await firstWs.onmessage({
          data: JSON.stringify({
            type: 'ball',
            seq: 1001,
            runsBat: 4,
            sentAt: Date.now(),
            snapshot: { seq: 1001 },
            scorecard: {},
          }),
        });
      });

      firstWs.readyState = FakeWebSocket.CLOSED;
      await act(async () => {
        firstWs.onclose();
      });
      // Reconnect backoff is ~1-1.5s for the first attempt.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1700));
      });

      expect(FakeWebSocket.instances).toHaveLength(2);
      const secondWs = FakeWebSocket.instances[1];
      expect(secondWs.url).toContain('since=1001');
      expect(secondWs.url).not.toContain('since=0');

      secondWs.readyState = FakeWebSocket.OPEN;
      await act(async () => {
        await secondWs.onopen();
      });
      const allFetchUrls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(allFetchUrls).toContain('/api/matches/demo/balls?since=1001');
      expect(allFetchUrls.some((url) => url.includes('since=0'))).toBe(false);

      await act(async () => {
        root.unmount();
      });
      container.remove();
    });
  });
});
