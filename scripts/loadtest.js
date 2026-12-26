/**
 * 50-client WebSocket load & reconnect replay test.
 *
 * Usage:
 *   node scripts/loadtest.js [wsUrl] [durationSeconds] [clientCount]
 *
 * Example (local):
 *   node scripts/loadtest.js ws://localhost:4000/ws?matchId=demo 30 50
 *
 * Example (live Render):
 *   node scripts/loadtest.js wss://<your-app>.onrender.com/ws?matchId=demo 30 50
 */
import WebSocket from 'ws';

const targetUrl = process.argv[2] || process.env.TARGET_URL || 'ws://localhost:4000/ws?matchId=demo';
const durationSec = Number(process.argv[3] || process.env.DURATION_SEC || 25);
const clientCount = Number(process.argv[4] || process.env.CLIENTS || 50);
const disconnectFraction = Number(process.env.DISCONNECT_FRACTION || 0.3);

function withSince(urlStr, sinceSeq) {
  const url = new URL(urlStr);
  if (sinceSeq !== null && sinceSeq >= 0) {
    url.searchParams.set('since', String(sinceSeq));
  } else {
    url.searchParams.delete('since');
  }
  return url.toString();
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function run() {
  console.log(
    `[loadtest] Opening ${clientCount} clients -> ${targetUrl} for ${durationSec}s (disconnect ${Math.round(
      disconnectFraction * 100
    )}%)`
  );

  const clients = [];
  const globalSeqs = new Set();
  const latencies = [];
  let totalErrors = 0;
  let totalReconnects = 0;
  let stopped = false;

  function connectClient(state, sinceSeq = null) {
    const url = withSince(targetUrl, sinceSeq);
    const ws = new WebSocket(url);
    state.ws = ws;

    ws.on('message', (raw) => {
      const now = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        totalErrors += 1;
        return;
      }

      if (msg?.type !== 'ball' || typeof msg.seq !== 'number') return;

      const seq = msg.seq;
      globalSeqs.add(seq);

      if (state.firstSeq === null) {
        state.firstSeq = seq;
      }

      if (state.seen.has(seq)) {
        state.duplicates += 1;
      } else {
        state.seen.add(seq);
      }

      if (state.lastSeq !== null && seq < state.lastSeq) {
        state.outOfOrder += 1;
      }
      if (state.lastSeq === null || seq > state.lastSeq) {
        state.lastSeq = seq;
      }

      // Compute delivery latency when the server includes a timestamp.
      const sentAt =
        typeof msg.sentAt === 'number'
          ? msg.sentAt
          : typeof msg.ts === 'number'
            ? msg.ts
            : typeof msg.createdAt === 'string'
              ? Date.parse(msg.createdAt)
              : null;

      if (sentAt && Number.isFinite(sentAt)) {
        const diff = now - sentAt;
        if (diff >= 0 && diff < 60_000) {
          latencies.push(diff);
        }
      }
    });

    ws.on('error', () => {
      totalErrors += 1;
    });

    ws.on('close', () => {
      if (!stopped && state.plannedDisconnect) {
        state.plannedDisconnect = false;
        const waitMs = 1500 + Math.floor(Math.random() * 3500);
        setTimeout(() => {
          if (stopped) return;
          totalReconnects += 1;
          connectClient(state, state.lastSeq);
        }, waitMs);
      }
    });
  }

  for (let i = 0; i < clientCount; i += 1) {
    const state = {
      id: i,
      ws: null,
      seen: new Set(),
      firstSeq: null,
      lastSeq: null,
      duplicates: 0,
      outOfOrder: 0,
      plannedDisconnect: false,
    };
    clients.push(state);
    connectClient(state, null);
  }

  // Randomly disconnect a subset mid-run to exercise replay with ?since=<lastSeq>.
  const chaosCount = Math.max(1, Math.floor(clientCount * disconnectFraction));
  const chaosTimer = setTimeout(() => {
    const shuffled = [...clients].sort(() => Math.random() - 0.5).slice(0, chaosCount);
    console.log(`[loadtest] Disconnecting ${shuffled.length} random clients for replay test...`);
    for (const c of shuffled) {
      if (c.ws && c.ws.readyState === WebSocket.OPEN && c.lastSeq !== null) {
        c.plannedDisconnect = true;
        c.ws.close(1000, 'Simulated drop');
      }
    }
  }, Math.floor((durationSec * 1000) * 0.35));

  await new Promise((resolve) => setTimeout(resolve, durationSec * 1000));
  clearTimeout(chaosTimer);
  stopped = true;

  for (const c of clients) {
    if (c.ws && (c.ws.readyState === WebSocket.OPEN || c.ws.readyState === WebSocket.CONNECTING)) {
      c.ws.close();
    }
  }

  let totalMissed = 0;
  let totalDuplicates = 0;
  let totalOutOfOrder = 0;

  const sortedGlobal = [...globalSeqs].sort((a, b) => a - b);
  for (const c of clients) {
    totalDuplicates += c.duplicates;
    totalOutOfOrder += c.outOfOrder;
    if (c.firstSeq !== null && sortedGlobal.length > 0) {
      const expected = sortedGlobal.filter((seq) => seq >= c.firstSeq);
      for (const seq of expected) {
        if (!c.seen.has(seq)) totalMissed += 1;
      }
    }
  }

  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const max = percentile(latencies, 100);

  console.log('\n--- Load Test Report ---');
  console.log(`Clients:        ${clientCount}`);
  console.log(`Reconnects:     ${totalReconnects}`);
  console.log(`Unique balls:   ${sortedGlobal.length}`);
  console.log(`Missed:         ${totalMissed}`);
  console.log(`Duplicates:     ${totalDuplicates}`);
  console.log(`Out-of-order:   ${totalOutOfOrder}`);
  console.log(`Errors:         ${totalErrors}`);
  if (p95 !== null) {
    console.log(`Latency p50:    ${p50} ms`);
    console.log(`Latency p95:    ${p95} ms`);
    console.log(`Latency max:    ${max} ms`);
  } else {
    console.log('Latency p95:    n/a (balls did not include sentAt/ts/createdAt)');
  }

  const failed = totalMissed > 0 || totalDuplicates > 0 || totalOutOfOrder > 0;
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error('[loadtest] Fatal error:', err);
  process.exit(1);
});
