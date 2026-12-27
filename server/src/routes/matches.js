import express from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth.js';

const simulateSchema = z.object({
  action: z.enum(['ball', 'restart']).default('ball'),
});

export function createMatchesRouter({
  env,
  simulators,
  ballRepo,
  summaryRepo,
}) {
  const router = express.Router();

  function getSim(matchId) {
    return simulators.get(matchId) || null;
  }

  router.get('/matches', (_req, res) => {
    const matches = Array.from(simulators.values()).map((sim) =>
      sim.getMatchSummary()
    );
    return res.json({ matches });
  });

  router.get('/matches/:id', (req, res) => {
    const sim = getSim(req.params.id);
    if (!sim) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const summary = sim.getMatchSummary();
    return res.json({
      match: {
        _id: summary._id,
        teams: summary.teams,
        cycle: summary.cycle,
        status: summary.status,
      },
      snapshot: summary.snapshot,
      scorecard: summary.scorecard,
    });
  });

  router.get('/matches/:id/summaries', async (req, res, next) => {
    try {
      if (!getSim(req.params.id)) {
        return res.status(404).json({ error: 'Match not found' });
      }
      const summaries =
        summaryRepo && typeof summaryRepo.listByMatch === 'function'
          ? await summaryRepo.listByMatch(req.params.id)
          : [];
      return res.json({ summaries });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/matches/:id/balls', async (req, res, next) => {
    try {
      const sim = getSim(req.params.id);
      if (!sim) {
        return res.status(404).json({ error: 'Match not found' });
      }

      const rawSince = req.query.since;
      let sinceSeq = 0;
      if (rawSince !== undefined && rawSince !== '') {
        const parsed = Number(rawSince);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return res.status(400).json({ error: 'since must be a non-negative integer' });
        }
        sinceSeq = parsed;
      }

      const balls = await ballRepo.getBallsAfter(req.params.id, sinceSeq);
      return res.json({ balls });
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    '/matches/:id/simulate',
    requireAuth(env),
    requireRole('admin'),
    async (req, res, next) => {
      try {
        const sim = getSim(req.params.id);
        if (!sim) {
          return res.status(404).json({ error: 'Match not found' });
        }

        const parsed = simulateSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return res.status(400).json({ error: 'action must be "ball" or "restart"' });
        }

        if (parsed.data.action === 'restart') {
          const result = await sim.restartMatch();
          return res.json({
            action: 'restart',
            snapshot: result.snapshot,
            scorecard: result.scorecard,
          });
        }

        const result = await sim.stepBall();
        return res.json({
          action: 'ball',
          ball: result.ball,
          snapshot: result.snapshot,
          scorecard: result.scorecard,
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  return router;
}
