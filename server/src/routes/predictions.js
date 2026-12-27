import express from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { BUCKETS } from '../predictions/logic.js';
import { PredictionError } from '../predictions/service.js';

const submitSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(BUCKETS),
});

export function createPredictionRouter({ env, predictionService }) {
  const router = express.Router();

  router.get('/matches/:id/predictions/window', async (req, res, next) => {
    try {
      const window = await predictionService.getWindow(req.params.id);
      if (!window) {
        return res.status(404).json({ error: 'Match not found' });
      }
      return res.json({ window });
    } catch (err) {
      return next(err);
    }
  });

  router.get(
    '/matches/:id/predictions/me',
    requireAuth(env),
    async (req, res, next) => {
      try {
        const predictions = await predictionService.getUserPredictions({
          matchId: req.params.id,
          userId: req.user.id,
        });
        return res.json({ predictions });
      } catch (err) {
        if (err instanceof PredictionError) {
          return res.status(err.status).json({ error: err.message });
        }
        return next(err);
      }
    }
  );

  router.post(
    '/matches/:id/predictions',
    requireAuth(env),
    async (req, res, next) => {
      try {
        const parsed = submitSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: 'Invalid prediction input',
            details: parsed.error.issues.map((i) => ({
              field: i.path.join('.'),
              message: i.message,
            })),
          });
        }

        const prediction = await predictionService.submitPrediction({
          matchId: req.params.id,
          userId: req.user.id,
          ...parsed.data,
        });

        return res.status(201).json({ prediction });
      } catch (err) {
        if (err instanceof PredictionError) {
          return res.status(err.status).json({ error: err.message });
        }
        return next(err);
      }
    }
  );

  router.get('/matches/:id/leaderboard', async (req, res, next) => {
    try {
      const leaderboard = await predictionService.getLeaderboard(req.params.id);
      return res.json({ leaderboard });
    } catch (err) {
      if (err instanceof PredictionError) {
        return res.status(err.status).json({ error: err.message });
      }
      return next(err);
    }
  });

  return router;
}
