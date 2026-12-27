import { generateBall } from './generator.js';
import {
  applyBall,
  createInitialState,
  getScorecard,
  getScoreSnapshot,
} from './scoring.js';
import { DEMO_MATCH } from './teams.js';
import { Ball } from '../models/Ball.js';
import { Match } from '../models/Match.js';

export function createMongooseMatchRepo() {
  return {
    async ensureMatch(matchConfig = DEMO_MATCH) {
      const existing = await Match.findById(matchConfig._id).lean();
      if (existing) return existing;
      const created = await Match.create({
        _id: matchConfig._id,
        teams: matchConfig.teams,
        cycle: 1,
        status: 'live',
      });
      return created.toObject();
    },

    async updateMatch(matchId, patch) {
      return Match.findByIdAndUpdate(matchId, { $set: patch }, { new: true }).lean();
    },

    async getGlobalLastSeq(matchId) {
      const last = await Ball.findOne({ matchId }).sort({ seq: -1 }).select('seq').lean();
      return last?.seq ?? 0;
    },

    async getBallsForCycle(matchId, cycle) {
      return Ball.find({ matchId, cycle }).sort({ seq: 1 }).lean();
    },

    async getBallsAfter(matchId, sinceSeq) {
      return Ball.find({ matchId, seq: { $gt: sinceSeq } }).sort({ seq: 1 }).lean();
    },

    streamBallsAfter(matchId, sinceSeq) {
      return Ball.find({ matchId, seq: { $gt: sinceSeq } })
        .sort({ seq: 1 })
        .lean()
        .cursor();
    },

    async saveBall(ball) {
      const created = await Ball.create(ball);
      return created.toObject();
    },

    async updateBallCommentary(matchId, seq, commentary) {
      await Ball.updateOne({ matchId, seq }, { $set: { commentary } });
    },
  };
}

/**
 * Looping T20 match simulator.
 * - Single serialized promise queue guarantees two balls can never be produced at once.
 * - Recursive setTimeout guarantees no overlapping intervals.
 * - Order per ball: generate -> save -> apply -> broadcast -> queue commentary.
 * - Rebuilds state from DB on boot; `seq` never resets across innings, loops, or restarts.
 */
export function createMatchSimulator({
  matchConfig = DEMO_MATCH,
  repo = createMongooseMatchRepo(),
  intervalMs = 2500,
  rng = Math.random,
  broadcast = () => {},
  onCommentaryQueue = () => {},
  onOverComplete = async () => {},
  onInningsComplete = async () => {},
  onRestart = async () => {},
  onPredictionWindow = () => {},
  getPredictionWindow = () => null,
} = {}) {
  const matchId = matchConfig._id;
  let state = createInitialState(matchConfig, { cycle: 1, seq: 0 });
  let running = false;
  let timer = null;
  let queueTail = Promise.resolve();
  const overRuns = new Map(); // `${cycle}-${innings}-${over}` -> total runs
  let lastWindowKey = null;

  function announceWindow(win) {
    if (!win) return;
    const key = `${win.cycle}-${win.innings}-${win.over}`;
    if (key === lastWindowKey) return;
    lastWindowKey = key;
    onPredictionWindow(matchId, win);
  }

  function trackOverRuns(ball) {
    const key = `${ball.cycle}-${ball.innings}-${ball.over}`;
    const prev = overRuns.get(key) || 0;
    const total = prev + (ball.runsBat || 0) + (ball.extras || 0);
    overRuns.set(key, total);
    return total;
  }

  function enqueue(task) {
    const run = queueTail.then(task, task);
    queueTail = run.catch(() => {});
    return run;
  }

  async function init() {
    const matchDoc = await repo.ensureMatch(matchConfig);
    const globalSeq = await repo.getGlobalLastSeq(matchId);
    const cycleBalls = await repo.getBallsForCycle(matchId, matchDoc.cycle);

    overRuns.clear();
    let rebuilt = createInitialState(
      { _id: matchDoc._id, teams: matchDoc.teams },
      { cycle: matchDoc.cycle, seq: 0 }
    );

    const completedOvers = [];
    const completedInnings = [];

    for (const b of cycleBalls) {
      const prevInnings = rebuilt.currentInnings;
      const prevCycle = rebuilt.cycle;
      const prevOverCount = rebuilt.innings[prevInnings - 1]?.legalBalls ?? 0;
      const prevOver = Math.floor(prevOverCount / 6) + 1;

      trackOverRuns(b);
      rebuilt = applyBall(rebuilt, b);

      const innAfter = rebuilt.innings[prevInnings - 1];
      const overEnded =
        innAfter &&
        (innAfter.completed || Math.floor(innAfter.legalBalls / 6) + 1 > prevOver);

      if (overEnded) {
        const key = `${prevCycle}-${prevInnings}-${prevOver}`;
        completedOvers.push({
          matchId,
          cycle: prevCycle,
          innings: prevInnings,
          over: prevOver,
          actualRuns: overRuns.get(key) || 0,
          inningsCompleted: Boolean(innAfter.completed),
        });
        if (innAfter.completed) {
          completedInnings.push({
            matchId,
            cycle: prevCycle,
            innings: prevInnings,
            inningsState: innAfter,
          });
        }
      }
    }

    rebuilt.seq = Math.max(globalSeq, rebuilt.seq);
    state = rebuilt;
    const bootWindow = getPredictionWindow(state);
    lastWindowKey = bootWindow
      ? `${bootWindow.cycle}-${bootWindow.innings}-${bootWindow.over}`
      : null;

    // Reconcile over/innings completion hooks after a crash/restart so any open
    // predictions for overs that finished just before the crash are scored/voided
    // (both hooks are idempotent).
    for (const ov of completedOvers) {
      try {
        await onOverComplete(ov);
      } catch (err) {
        console.error('[sim] boot reconcile over error:', err.message);
      }
    }
    for (const inn of completedInnings) {
      try {
        await onInningsComplete({ ...inn, reconcile: true });
      } catch (err) {
        console.error('[sim] boot reconcile innings error:', err.message);
      }
    }

    return state;
  }

  async function produceNextBall() {
    // If previous match loop completed, roll over to the next cycle keeping global `seq`
    if (state.status === 'completed') {
      const nextCycle = state.cycle + 1;
      const prevSeq = state.seq;
      await repo.updateMatch(matchId, { cycle: nextCycle, status: 'live' });
      state = createInitialState(
        { _id: state.matchId, teams: state.teams },
        { cycle: nextCycle, seq: prevSeq }
      );
      announceWindow(getPredictionWindow(state));
    }

    const prevInnings = state.currentInnings;
    const prevCycle = state.cycle;
    const prevOverCount = state.innings[prevInnings - 1]?.legalBalls ?? 0;
    const prevOver = Math.floor(prevOverCount / 6) + 1;

    // 1. Generate
    const nextSeq = state.seq + 1;
    const ball = generateBall(state, { seq: nextSeq, rng });

    // 2. Save (unique { matchId, seq } protects against duplicates)
    await repo.saveBall(ball);
    const totalOverRuns = trackOverRuns(ball);

    // 3. Apply
    const nextState = applyBall(state, ball);
    state = nextState;

    const snapshot = getScoreSnapshot(state);
    const scorecard = getScorecard(state);

    // 4. Broadcast (includes score snapshot, scorecard, and sentAt for latency tracking)
    const wsPayload = {
      type: 'ball',
      ...ball,
      sentAt: Date.now(),
      snapshot,
      scorecard,
    };
    broadcast(matchId, wsPayload);

    announceWindow(getPredictionWindow(state));

    // Notify over / innings completion hooks (errors never stop simulator)
    const innAfter = state.innings[prevInnings - 1];
    const overEnded =
      innAfter &&
      (innAfter.completed || Math.floor(innAfter.legalBalls / 6) + 1 > prevOver);

    if (overEnded) {
      try {
        await onOverComplete({
          matchId,
          cycle: prevCycle,
          innings: prevInnings,
          over: prevOver,
          actualRuns: totalOverRuns,
          inningsCompleted: Boolean(innAfter.completed),
        });
      } catch (err) {
        console.error('[sim] onOverComplete error:', err.message);
      }
    }

    if (innAfter?.completed) {
      try {
        await onInningsComplete({
          matchId,
          cycle: prevCycle,
          innings: prevInnings,
          inningsState: innAfter,
        });
      } catch (err) {
        console.error('[sim] onInningsComplete error:', err.message);
      }
    }

    // 5. Queue commentary asynchronously (never blocks feed)
    try {
      onCommentaryQueue(ball);
    } catch (err) {
      console.error('[sim] onCommentaryQueue error:', err.message);
    }

    return { ball, snapshot, scorecard };
  }

  function stepBall() {
    return enqueue(() => produceNextBall());
  }

  function restartMatch() {
    return enqueue(async () => {
      const oldCycle = state.cycle;
      const nextCycle = oldCycle + 1;
      const preservedSeq = state.seq;

      await repo.updateMatch(matchId, { cycle: nextCycle, status: 'live' });
      state = createInitialState(
        { _id: state.matchId, teams: state.teams },
        { cycle: nextCycle, seq: preservedSeq }
      );

      try {
        await onRestart({ matchId, oldCycle, newCycle: nextCycle });
      } catch (err) {
        console.error('[sim] onRestart error:', err.message);
      }

      announceWindow(getPredictionWindow(state));

      return {
        snapshot: getScoreSnapshot(state),
        scorecard: getScorecard(state),
      };
    });
  }

  function scheduleNext() {
    if (!running) return;
    timer = setTimeout(async () => {
      if (!running) return;
      try {
        await stepBall();
      } catch (err) {
        console.error('[sim] Tick error (continuing loop):', err.message);
      } finally {
        scheduleNext();
      }
    }, intervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function start() {
    if (running) return;
    running = true;
    scheduleNext();
  }

  function stop() {
    running = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function getState() {
    return state;
  }

  function getMatchSummary() {
    return {
      _id: state.matchId,
      matchId: state.matchId,
      teams: state.teams,
      cycle: state.cycle,
      status: state.status,
      snapshot: getScoreSnapshot(state),
      scorecard: getScorecard(state),
    };
  }

  return {
    init,
    start,
    stop,
    stepBall,
    restartMatch,
    getState,
    getMatchSummary,
  };
}
