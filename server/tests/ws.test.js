import http from 'node:http';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { createWsHub } from '../src/ws/hub.js';

function startServer(hubOptions = {}) {
  return new Promise((resolve) => {
    const server = http.createServer();
    const hub = createWsHub({ server, path: '/ws', ...hubOptions });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        hub,
        url: `ws://127.0.0.1:${port}/ws`,
      });
    });
  });
}

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()));
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

function waitFor(predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const id = setInterval(() => {
      if (predicate()) {
        clearInterval(id);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(id);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 10);
  });
}

function closeAll(clients, hub, server) {
  return Promise.all([
    ...clients.map(
      (c) =>
        new Promise((resolve) => {
          if (c.ws.readyState === WebSocket.CLOSED) return resolve();
          c.ws.once('close', resolve);
          c.ws.close();
        })
    ),
    hub.close(),
    new Promise((resolve) => server.close(resolve)),
  ]);
}

describe('WebSocket hub (Stage 4)', () => {
  let cleanup = null;

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = null;
    }
  });

  it('handles the race where live balls arrive during replay with zero missed, duplicate, or out-of-order seqs', async () => {
    let releaseReplay;
    const replayGate = new Promise((resolve) => {
      releaseReplay = resolve;
    });

    let replayStartedResolve;
    const replayStarted = new Promise((resolve) => {
      replayStartedResolve = resolve;
    });

    const ctx = await startServer({
      getBallsAfter: async function* (_matchId, sinceSeq) {
        // Yield first replayed ball (seq 3)
        if (sinceSeq < 3) {
          yield { type: 'ball', seq: 3, runsBat: 1 };
        }
        replayStartedResolve();
        // Pause while live balls 4, 5, 6 are broadcast!
        await replayGate;
        // Also yield overlapping seq 4 from DB cursor to verify dedupe
        yield { type: 'ball', seq: 4, runsBat: 4 };
      },
    });

    const client = await connectClient(`${ctx.url}?matchId=demo&since=2`);
    cleanup = () => closeAll([client], ctx.hub, ctx.server);

    await replayStarted;

    // Live balls arrive while client is still in buffering mode
    ctx.hub.broadcast('demo', { type: 'ball', seq: 4, runsBat: 4 });
    ctx.hub.broadcast('demo', { type: 'ball', seq: 5, runsBat: 0 });
    ctx.hub.broadcast('demo', { type: 'ball', seq: 6, runsBat: 6 });

    // Release replay cursor and allow buffer flush
    releaseReplay();

    await waitFor(() => client.messages.length >= 4);
    await new Promise((r) => setTimeout(r, 50));

    const seqs = client.messages.map((m) => m.seq);
    expect(seqs).toEqual([3, 4, 5, 6]);
  });

  it('delivers live broadcasts without replay when since is omitted', async () => {
    let replayCalled = false;
    const ctx = await startServer({
      getBallsAfter: async function* () {
        replayCalled = true;
      },
    });

    const client = await connectClient(`${ctx.url}?matchId=demo`);
    cleanup = () => closeAll([client], ctx.hub, ctx.server);

    expect(ctx.hub.getViewerCount('demo')).toBe(1);
    ctx.hub.broadcast('demo', { type: 'ball', seq: 10, runsBat: 2 });
    await waitFor(() => client.messages.length === 1);

    expect(replayCalled).toBe(false);
    expect(client.messages[0]).toEqual({ type: 'ball', seq: 10, runsBat: 2 });
  });

  it('terminates dead sockets on heartbeat timeout', async () => {
    const ctx = await startServer({ heartbeatIntervalMs: 60 });
    const rawWs = new WebSocket(`${ctx.url}?matchId=demo`, { autoPong: false });

    const closed = new Promise((resolve) => rawWs.once('close', resolve));
    cleanup = async () => {
      await ctx.hub.close();
      await new Promise((r) => ctx.server.close(r));
    };

    await closed;
    await waitFor(() => ctx.hub.getViewerCount('demo') === 0);
    expect(ctx.hub.getViewerCount('demo')).toBe(0);
  });

  it('closes connections with 1008 for missing matchId or invalid since', async () => {
    const ctx = await startServer();
    cleanup = () => closeAll([], ctx.hub, ctx.server);

    const noMatchCode = await new Promise((resolve) => {
      const ws = new WebSocket(`${ctx.url}`);
      ws.once('close', (code) => resolve(code));
    });
    expect(noMatchCode).toBe(1008);

    const badSinceCode = await new Promise((resolve) => {
      const ws = new WebSocket(`${ctx.url}?matchId=demo&since=abc`);
      ws.once('close', (code) => resolve(code));
    });
    expect(badSinceCode).toBe(1008);
  });

  it('closes buffering client when replay buffer overflows', async () => {
    let releaseReplay;
    const replayGate = new Promise((resolve) => {
      releaseReplay = resolve;
    });

    const ctx = await startServer({
      maxBufferSize: 2,
      getBallsAfter: async function* () {
        await replayGate;
      },
    });
    cleanup = () => closeAll([], ctx.hub, ctx.server);

    const ws = new WebSocket(`${ctx.url}?matchId=demo&since=0`);
    const closedCode = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
    await new Promise((resolve) => ws.once('open', resolve));

    ctx.hub.broadcast('demo', { type: 'ball', seq: 1 });
    ctx.hub.broadcast('demo', { type: 'ball', seq: 2 });
    ctx.hub.broadcast('demo', { type: 'ball', seq: 3 });

    const code = await closedCode;
    releaseReplay();
    expect(code).toBe(1013);
  });

  it('broadcasts every ball to 50 connected clients', async () => {
    const ctx = await startServer();
    const clients = await Promise.all(
      Array.from({ length: 50 }, () => connectClient(`${ctx.url}?matchId=demo`))
    );
    cleanup = () => closeAll(clients, ctx.hub, ctx.server);

    expect(ctx.hub.getViewerCount('demo')).toBe(50);

    for (let seq = 1; seq <= 3; seq += 1) {
      ctx.hub.broadcast('demo', { type: 'ball', seq, runsBat: seq });
    }

    await waitFor(() => clients.every((c) => c.messages.length === 3));
    for (const c of clients) {
      expect(c.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    }
  });
});
