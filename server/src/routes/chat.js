import express from 'express';
import { z } from 'zod';
import { moderateChatText } from '../chat/moderation.js';
import { requireAuth } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { Chat, toPublicChat } from '../models/Chat.js';

const chatBodySchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty')
    .max(300, 'Message must be 300 characters or fewer'),
});

export function createMongooseChatRepo() {
  return {
    async create({ matchId, userId, userName, text }) {
      const doc = await Chat.create({ matchId, userId, userName, text });
      return toPublicChat(doc);
    },
    async listRecent(matchId, limit = 50) {
      const docs = await Chat.find({ matchId })
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();
      return docs.reverse().map(toPublicChat);
    },
  };
}

export function createChatRouter({
  env,
  chatRepo = createMongooseChatRepo(),
  matchExists = (id) => id === 'demo',
  broadcast = () => {},
  llmModerate = null,
  moderationTimeoutMs,
  rateLimitMax = 5,
  rateLimitWindowMs = 10_000,
}) {
  const router = express.Router();

  // 5 messages per 10 s per user, counted BEFORE moderation.
  const chatLimiter = createRateLimiter({
    windowMs: rateLimitWindowMs,
    max: rateLimitMax,
    keyGenerator: (req) => req.user?.id || req.ip,
    message: 'Too many messages. Please wait before sending again.',
  });

  router.get('/matches/:id/chat', async (req, res, next) => {
    try {
      const matchId = req.params.id;
      if (!matchExists(matchId)) {
        return res.status(404).json({ error: 'Match not found' });
      }
      const messages = await chatRepo.listRecent(matchId, 50);
      return res.json({ messages });
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    '/matches/:id/chat',
    requireAuth(env),
    chatLimiter,
    async (req, res, next) => {
      try {
        const matchId = req.params.id;
        if (!matchExists(matchId)) {
          return res.status(404).json({ error: 'Match not found' });
        }

        const parsed = chatBodySchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: parsed.error.issues[0]?.message || 'Invalid chat message',
          });
        }

        const text = parsed.data.text;
        const verdict = await moderateChatText(text, {
          llmModerate,
          timeoutMs: moderationTimeoutMs,
        });

        if (!verdict.allow) {
          return res.status(422).json({
            error: verdict.reason || 'Message blocked by moderation',
            reason: verdict.reason || 'Message blocked by moderation',
          });
        }

        const message = await chatRepo.create({
          matchId,
          userId: req.user.id,
          userName: req.user.name,
          text,
        });

        broadcast(matchId, { type: 'chat', message });
        return res.status(201).json({ message });
      } catch (err) {
        return next(err);
      }
    }
  );

  return router;
}
