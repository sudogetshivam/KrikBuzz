import { WebSocket, WebSocketServer } from 'ws';
import { isOriginAllowed, parseAllowedOrigins } from '../config/origins.js';

const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_MAX_BUFFER = 500;
const DEFAULT_MAX_BUFFERED_AMOUNT = 1024 * 1024; // 1 MiB

function parseSince(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { hasSince: false, value: null };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    return { hasSince: false, invalid: true, value: null };
  }
  return { hasSince: true, value: num };
}

function getRoom(rooms, matchId) {
  let room = rooms.get(matchId);
  if (!room) {
    room = new Set();
    rooms.set(matchId, room);
  }
  return room;
}

/**
 * Create a native `ws` hub mounted at `/ws` on the given HTTP server.
 *
 * Replay algorithm when `?since=<seq>` is provided:
 *  1. Add socket to the room in `buffering` mode.
 *  2. Stream balls with `seq > since` in ascending order via `getBallsAfter`.
 *  3. Flush buffered live messages, dropping any `ball` with `seq <= lastSentSeq`.
 *  4. Transition socket to `live` mode.
 */
export function createWsHub({
  server,
  path = '/ws',
  getBallsAfter = async function* () {},
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
  maxBufferSize = DEFAULT_MAX_BUFFER,
  maxBufferedAmount = DEFAULT_MAX_BUFFERED_AMOUNT,
  maxPayload = 64 * 1024,
  matchExists = null,
  allowedOrigins = null,
} = {}) {
  const origins =
    allowedOrigins instanceof Set ? allowedOrigins : parseAllowedOrigins(allowedOrigins);
  const verifyClient = (info, callback) => {
    const origin = info?.origin || info?.req?.headers?.origin || '';
    if (isOriginAllowed(origin, origins)) {
      callback(true);
    } else {
      callback(false, 403, 'Forbidden origin');
    }
  };
  const wss = new WebSocketServer({ server, path, maxPayload, verifyClient });
  const rooms = new Map(); // matchId -> Set<clientState>

  function removeClient(client) {
    const room = rooms.get(client.matchId);
    if (!room) return;
    room.delete(client);
    if (room.size === 0) {
      rooms.delete(client.matchId);
    }
  }

  function safeSend(client, encoded) {
    const { ws } = client;
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > maxBufferedAmount) {
      ws.terminate();
      removeClient(client);
      return false;
    }
    try {
      ws.send(encoded);
      return true;
    } catch {
      ws.terminate();
      removeClient(client);
      return false;
    }
  }

  function sendToClientOrBuffer(client, encoded, seq) {
    if (client.mode === 'buffering') {
      if (client.buffer.length >= maxBufferSize) {
        client.ws.close(1013, 'Replay buffer overflow');
        removeClient(client);
        return;
      }
      client.buffer.push({ encoded, seq });
      return;
    }

    if (typeof seq === 'number' && seq <= client.lastSentSeq) {
      return;
    }
    if (safeSend(client, encoded) && typeof seq === 'number') {
      client.lastSentSeq = seq;
    }
  }

  function broadcast(matchId, payload) {
    const room = rooms.get(matchId);
    if (!room || room.size === 0) return 0;

    // Serialize once per broadcast for the entire room.
    const encoded = JSON.stringify(payload);
    const seq = payload?.type === 'ball' && typeof payload.seq === 'number' ? payload.seq : null;

    let delivered = 0;
    for (const client of Array.from(room)) {
      if (client.mode === 'buffering') {
        sendToClientOrBuffer(client, encoded, seq);
        delivered += 1;
      } else {
        if (seq !== null && seq <= client.lastSentSeq) {
          continue;
        }
        if (safeSend(client, encoded)) {
          if (seq !== null) client.lastSentSeq = seq;
          delivered += 1;
        }
      }
    }
    return delivered;
  }

  function getViewerCount(matchId) {
    if (matchId) {
      return rooms.get(matchId)?.size ?? 0;
    }
    let total = 0;
    for (const room of rooms.values()) total += room.size;
    return total;
  }

  async function runReplay(client, sinceSeq) {
    try {
      const stream = await getBallsAfter(client.matchId, sinceSeq);
      for await (const ball of stream) {
        if (client.ws.readyState !== WebSocket.OPEN) {
          removeClient(client);
          return;
        }
        const seq = ball.seq;
        if (typeof seq === 'number' && seq <= client.lastSentSeq) {
          continue;
        }
        const msg = ball.type ? ball : { type: 'ball', ...ball };
        const encoded = JSON.stringify(msg);
        if (!safeSend(client, encoded)) {
          return;
        }
        if (typeof seq === 'number') {
          client.lastSentSeq = seq;
        }
      }

      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(client);
        return;
      }

      // Drain buffered live messages synchronously before switching to live mode.
      while (client.buffer.length > 0) {
        const item = client.buffer.shift();
        if (typeof item.seq === 'number' && item.seq <= client.lastSentSeq) {
          continue;
        }
        if (!safeSend(client, item.encoded)) {
          return;
        }
        if (typeof item.seq === 'number') {
          client.lastSentSeq = item.seq;
        }
      }

      client.mode = 'live';
    } catch {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.close(1011, 'Replay failed');
      }
      removeClient(client);
    }
  }

  wss.on('connection', (ws, req) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      ws.close(1008, 'Invalid URL');
      return;
    }

    const matchId = url.searchParams.get('matchId')?.trim();
    if (!matchId) {
      ws.close(1008, 'Missing matchId');
      return;
    }
    if (typeof matchExists === 'function' && !matchExists(matchId)) {
      ws.close(1008, 'Unknown match');
      return;
    }

    const sinceInfo = parseSince(url.searchParams.get('since'));
    if (sinceInfo.invalid) {
      ws.close(1008, 'Invalid since parameter');
      return;
    }

    const client = {
      ws,
      matchId,
      isAlive: true,
      mode: sinceInfo.hasSince ? 'buffering' : 'live',
      lastSentSeq: sinceInfo.hasSince ? sinceInfo.value : -1,
      buffer: [],
    };

    getRoom(rooms, matchId).add(client);

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('close', () => {
      removeClient(client);
    });

    ws.on('error', () => {
      removeClient(client);
    });

    if (sinceInfo.hasSince) {
      runReplay(client, sinceInfo.value);
    }
  });

  const heartbeatTimer = setInterval(() => {
    for (const room of Array.from(rooms.values())) {
      for (const client of Array.from(room)) {
        if (!client.isAlive) {
          client.ws.terminate();
          removeClient(client);
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          client.ws.terminate();
          removeClient(client);
        }
      }
    }
  }, heartbeatIntervalMs);

  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  function close() {
    clearInterval(heartbeatTimer);
    for (const room of rooms.values()) {
      for (const client of room) {
        client.ws.terminate();
      }
    }
    rooms.clear();
    return new Promise((resolve) => wss.close(resolve));
  }

  return {
    wss,
    broadcast,
    getViewerCount,
    close,
  };
}
