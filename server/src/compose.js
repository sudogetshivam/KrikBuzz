import http from 'node:http';
import { createCommentaryQueue } from './ai/commentary.js';
import { createLlmAdapter } from './ai/llmAdapter.js';
import { generateInningsSummary } from './ai/summary.js';
import { createApp } from './app.js';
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
    onInningsComplete: async ({ matchId, cycle, innings, inningsState }) => {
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

      const summary = await generateInningsSummary({
        matchId,
        cycle,
        innings,
        inningsState,
        adapter,
      });
      await summaryRepo.save(summary);
      broadcast(matchId, { type: 'summary', summary });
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
          priority: 'high',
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
  });

  async function init() {
    await simulator.init();
  }

  function start() {
    simulator.start();
  }

  async function close() {
    simulator.stop();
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
