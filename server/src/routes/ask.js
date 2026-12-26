import express from 'express';
import { z } from 'zod';
import { answerMatchQuestion } from '../ai/ask.js';
import { requireAuth } from '../middleware/auth.js';

const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, 'Question cannot be empty')
    .max(240, 'Question must be 240 characters or fewer'),
});

export function createAskRouter({
  env,
  getMatchState = () => null,
  adapter = null,
}) {
  const router = express.Router();

  router.post('/matches/:id/ask', requireAuth(env), async (req, res, next) => {
    try {
      const state = getMatchState(req.params.id);
      if (!state) {
        return res.status(404).json({ error: 'Match not found' });
      }

      const parsed = askSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid question',
        });
      }

      const result = await answerMatchQuestion(parsed.data.question, state, {
        adapter,
      });

      return res.json({ answer: result.answer });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
