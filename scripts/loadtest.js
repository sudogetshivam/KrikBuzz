/**
 * 50-client WebSocket load & reconnect replay test.
 *
 * Usage:
 *   node scripts/loadtest.js [wsUrl] [durationSeconds] [clientCount]
 *
 * Example (local, 3-minute minimum):
 *   node scripts/loadtest.js ws://localhost:4000/ws?matchId=demo 185 50
 *
 * Example (live Render):
 *   node scripts/loadtest.js wss://<your-app>.onrender.com/ws?matchId=demo 185 50
 *
 * Latency is measured ONLY for live ball broadcasts (messages carrying the
 * server-generated `sentAt` timestamp). Replayed balls from MongoDB (`createdAt`
 * but no `sentAt`) are reported separately and excluded from live latency.
 *
 * The run defaults to 180s and refuses shorter durations unless
 * LOADTEST_ALLOW_SHORT=1 (intended only for a quick local smoke check).
 */
import WebSocket from 'ws';
import {
  classifyBallMessage,
  MIN_LOADTEST_DURATION_SEC,
  percentile,
  resolveLoadTestDuration,
} from './loadtest-lib.js';

const targetUrl =
  process.argv[2] || process.env.TARGET_URL || 'ws://localhost:4000/ws?matchId=demo';
const durationArg =
  process.argv[3] || process.env.DURATION_SEC || String(MIN_LOADTEST_DURATION_SEC);
const { durationSec, requestedSec, clamped } = resolveLoadTestDuration(durationArg, {
  allowShort: process.env.LOADTEST_ALLOW_SHORT === '1',
});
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

async function run() {
  if (clamped) {
    console.log(
      `[loadtest] Requested ${requestedSec}s is below the ${MIN_LOADTEST_DURATION_SEC}s minimum; running ${durationSec}s instead.`
    );
  }
  console.log(
    `[loadtest] Opening ${clientCount} clients -> ${targetUrl} for ${durationSec}s (disconnect ${Math.round(
      disconnectFraction * 100
    )}%)`
  );

  const clients = [];
  const globalSeqs = new Set();
  const liveSeqs = new Set();
  const replaySeqs = new Set();
  const liveLatencies = [];
  const replayAges = [];
  let liveMessages = 0;
  let replayMessages = 0;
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

      const sample = classifyBallMessage(msg, now);
      if (sample.kind === 'other') return;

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

      if (sample.kind === 'live') {
        liveMessages += 1;
        liveSeqs.add(seq);
        if (typeof sample.latencyMs === 'number') {
          liveLatencies.push(sample.latencyMs);
        }
      } else {
        // Replay from MongoDB: reported separately, never in live latency.
        replayMessages += 1;
        replaySeqs.add(seq);
        if (typeof sample.ageMs === 'number') {
          replayAges.push(sample.ageMs);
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
  }, Math.floor(durationSec * 1000 * 0.35));

  await new Promise((resolve) => setTimeout(resolve, durationSec * 1000));
  clearTimeout(chaosTimer);
  stopped = true;

  for (const c of clients) {
    if (
      c.ws &&
      (c.ws.readyState === WebSocket.OPEN || c.ws.readyState === WebSocket.CONNECTING)
    ) {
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

  const liveP50 = percentile(liveLatencies, 50);
  const liveP95 = percentile(liveLatencies, 95);
  const liveMax = percentile(liveLatencies, 100);
  const replayAgeP50 = percentile(replayAges, 50);
  const replayAgeP95 = percentile(replayAges, 95);
  const replayAgeMax = percentile(replayAges, 100);

  console.log('\n--- Load Test Report ---');
  console.log(`Duration:          ${durationSec}s`);
  console.log(`Clients:           ${clientCount}`);
  console.log(`Reconnects:        ${totalReconnects}`);
  console.log(
    `Unique balls:      ${sortedGlobal.length} (live seqs: ${liveSeqs.size}, replay-only seqs: ${[...replaySeqs].filter((s) => !liveSeqs.has(s)).length})`
  );
  console.log(`Live messages:     ${liveMessages} (measured for latency)`);
  console.log(`Replay messages:   ${replayMessages} (excluded from live latency)`);
  console.log(`Missed:            ${totalMissed}`);
  console.log(`Duplicates:        ${totalDuplicates}`);
  console.log(`Out-of-order:      ${totalOutOfOrder}`);
  console.log(`Errors:            ${totalErrors}`);
  if (liveP95 !== null) {
    console.log(`Live latency p50:  ${liveP50} ms`);
    console.log(`Live latency p95:  ${liveP95} ms`);
    console.log(`Live latency max:  ${liveMax} ms`);
  } else {
    console.log(
      'Live latency p95:  n/a (no live ball broadcasts with sentAt were received)'
    );
  }
  if (replayMessages > 0) {
    console.log(
      `Replay age p50:    ${replayAgeP50 === null ? 'n/a' : `${replayAgeP50} ms`} (createdAt -> delivery, informational)`
    );
    console.log(
      `Replay age p95:    ${replayAgeP95 === null ? 'n/a' : `${replayAgeP95} ms`}`
    );
    console.log(
      `Replay age max:    ${replayAgeMax === null ? 'n/a' : `${replayAgeMax} ms`}`
    );
  }

  const failed = totalMissed > 0 || totalDuplicates > 0 || totalOutOfOrder > 0;
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error('[loadtest] Fatal error:', err);
  process.exit(1);
});
