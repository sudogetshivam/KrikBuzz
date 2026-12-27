import http from 'node:http';
import { createCommentaryQueue } from './ai/commentary.js';
import { createLlmAdapter } from './ai/llmAdapter.js';
import { generateInningsSummary, toPublicSummary } from './ai/summary.js';
import { createApp } from './app.js';
import { resolveAllowedOrigins } from './config/origins.js';
import { createMatchSimulator, createMongooseMatchRepo } from './engine/simulator.js';
import { DEMO_MATCH } from './engine/teams.js';
import { Summary } from './models/Summary.js';
import { getOpenPredictionWindow } from './predictions/logic.js';
import {
  createMongoosePredictionRepo,
  createPredictionService,
} from './predictions/service.js';
import { createMongooseChatRepo } from './routes/chat.js';
import { createWsHub } from './ws/hub.js';

function createMongooseSummaryRepo() {
  return {
    async save(summary) {
      await Summary.findOneAndUpdate(
        {
          matchId: summary.matchId,
          cycle: summary.cycle,
          innings: summary.innings,
        },
        { $set: summary },
        { upsert: true, new: true }
      );
      return summary;
    },
    async exists({ matchId, cycle, innings }) {
      const found = await Summary.exists({ matchId, cycle, innings });
      return Boolean(found);
    },
    async listByMatch(matchId) {
      const docs = await Summary.find({ matchId })
        .sort({ cycle: 1, innings: 1 })
        .lean();
      return docs.map(({ _id, __v, ...rest }) => rest);
    },
  };
}

/**
 * Single composition root used by BOTH production (`index.js`) and e2e tests.
 * Wires HTTP routes, WebSocket hub, match simulator, predictions, chat, and AI.
 */
export function composeServer({
  env,
  clientDistPath,
  matchConfig = DEMO_MATCH,
  matchRepo = createMongooseMatchRepo(),
  predictionRepo = createMongoosePredictionRepo(),
  chatRepo = createMongooseChatRepo(),
  summaryRepo = createMongooseSummaryRepo(),
  adapter = createLlmAdapter(env),
  intervalMs = 2500,
  rng = Math.random,
  authRateLimit,
  chatRateLimit,
  heartbeatIntervalMs,
} = {}) {
  const simulators = new Map();
  const summaryRetryTimers = new Set();
  let wsHub = null;

  const broadcast = (matchId, payload) => {
    if (wsHub) return wsHub.broadcast(matchId, payload);
    return 0;
  };

  const getViewerCount = (matchId) => (wsHub ? wsHub.getViewerCount(matchId) : 0);

  const getMatchState = (matchId) => {
    const sim = simulators.get(matchId);
    return sim ? sim.getState() : null;
  };

  const matchExists = (matchId) => simulators.has(matchId);

  const predictionService = createPredictionService({
    repo: predictionRepo,
    getMatchState,
    broadcast,
  });

  const commentaryQueue = createCommentaryQueue({
    adapter,
    getViewerCount,
    batchIntervalMs: env?.LLM_COMMENTARY_INTERVAL_MS,
    onCommentary: async (ball, commentary) => {
      await matchRepo.updateBallCommentary(ball.matchId, ball.seq, commentary);
      broadcast(ball.matchId, {
        type: 'commentary',
        seq: ball.seq,
        text: commentary.text,
        source: commentary.source,
      });
    },
  });

  function scheduleSummaryRetry({ matchId, cycle, innings, inningsState, retryAfterMs, errorCode }) {
    const delayMs = Math.max(0, Number(retryAfterMs) || 0) + 250;
    console.warn(
      `[summary] scheduling one retry matchId=${matchId} cycle=${cycle} innings=${innings} ` +
        `delayMs=${delayMs} reason=${errorCode || 'rate_limited'}`
    );
    const timer = setTimeout(async () => {
      summaryRetryTimers.delete(timer);
      try {
        const retried = await generateInningsSummary({
          matchId,
          cycle,
          innings,
          inningsState,
          adapter,
        });
        if (retried.source === 'ai') {
          const stored = toPublicSummary(retried);
          await summaryRepo.save(stored);
          broadcast(matchId, { type: 'summary', summary: stored });
          console.log(
            `[summary] retry succeeded matchId=${matchId} cycle=${cycle} innings=${innings} source=ai`
          );
        } else {
          console.warn(
            `[summary] retry did not produce AI summary matchId=${matchId} cycle=${cycle} innings=${innings}; keeping template`
          );
        }
      } catch (err) {
        console.warn(
          `[summary] retry failed matchId=${matchId} cycle=${cycle} innings=${innings}: ` +
            `${err?.message || 'unknown error'}`
        );
      }
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    summaryRetryTimers.add(timer);
  }

  const simulator = createMatchSimulator({
    matchConfig,
    repo: matchRepo,
    intervalMs,
    rng,
    broadcast,
    onCommentaryQueue: (ball) => commentaryQueue.enqueue(ball),
    onPredictionWindow: (matchId, window) => {
      if (window) {
        broadcast(matchId, { type: 'prediction_window', window });
      }
    },
    getPredictionWindow: (state) => getOpenPredictionWindow(state),
    onOverComplete: async ({ matchId, cycle, innings, over, actualRuns }) => {
      await predictionService.scoreOver({
        matchId,
        cycle,
        innings,
        over,
        actualRuns,
      });
    },
    onInningsComplete: async ({
      matchId,
      cycle,
      innings,
      inningsState,
      reconcile = false,
    }) => {
      const lastOverBowled = Math.floor((inningsState.legalBalls || 0) / 6) + (
        (inningsState.legalBalls || 0) % 6 > 0 ? 1 : 0
      );
      if (lastOverBowled < 20) {
        await predictionService.voidUnbowledOvers({
          matchId,
          cycle,
          innings,
          fromOver: lastOverBowled + 1,
        });
      }

      // On boot reconciliation, do not regenerate an already-stored summary.
      if (reconcile && typeof summaryRepo.exists === 'function') {
        const already = await summaryRepo.exists({ matchId, cycle, innings });
        if (already) return;
      }

      const summary = await generateInningsSummary({
        matchId,
        cycle,
        innings,
        inningsState,
        adapter,
      });
      const storedSummary = toPublicSummary(summary);
      await summaryRepo.save(storedSummary);
      broadcast(matchId, { type: 'summary', summary: storedSummary });
      if (summary.retryable) {
        scheduleSummaryRetry({
          matchId,
          cycle,
          innings,
          inningsState,
          retryAfterMs: summary.retryAfterMs,
          errorCode: summary.errorCode,
        });
      }
    },
    onRestart: async ({ matchId, oldCycle }) => {
      await predictionService.voidCycle({ matchId, cycle: oldCycle });
    },
  });

  simulators.set(matchConfig._id, simulator);

  const llmModerate = adapter?.enabled
    ? async ({ system, data }) =>
        adapter.generate({
          system,
          prompt: data,
          priority: 'moderation',
          timeoutMs: 1500,
          temperature: 0,
        })
    : null;

  const app = createApp({
    env,
    clientDistPath,
    authRateLimit,
    matchesOptions: {
      simulators,
      ballRepo: matchRepo,
      summaryRepo,
    },
    predictionService,
    chatOptions: {
      chatRepo,
      matchExists,
      broadcast,
      llmModerate,
      ...chatRateLimit,
    },
    askOptions: {
      getMatchState,
      adapter,
    },
  });

  const server = http.createServer(app);

  const getBallsAfter = async function* (matchId, sinceSeq) {
    if (typeof matchRepo.streamBallsAfter === 'function') {
      const cursor = matchRepo.streamBallsAfter(matchId, sinceSeq);
      for await (const ball of cursor) {
        yield ball;
      }
      return;
    }
    const balls = await matchRepo.getBallsAfter(matchId, sinceSeq);
    for (const ball of balls) {
      yield ball;
    }
  };

  wsHub = createWsHub({
    server,
    path: '/ws',
    getBallsAfter,
    heartbeatIntervalMs,
    matchExists,
    allowedOrigins: resolveAllowedOrigins(env),
  });

  async function init() {
    await simulator.init();
  }

  function start() {
    simulator.start();
  }

  async function close() {
    simulator.stop();
    if (typeof commentaryQueue.close === 'function') {
      commentaryQueue.close();
    }
    for (const timer of summaryRetryTimers) {
      clearTimeout(timer);
    }
    summaryRetryTimers.clear();
    await wsHub.close();
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  return {
    app,
    server,
    wsHub,
    simulator,
    simulators,
    predictionService,
    commentaryQueue,
    adapter,
    init,
    start,
    close,
  };
}
