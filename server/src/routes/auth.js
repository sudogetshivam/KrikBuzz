import bcrypt from 'bcrypt';
import express from 'express';
import { z } from 'zod';
import { BCRYPT_ROUNDS } from '../db/seedAdmin.js';
import { signToken } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { toPublicUser, User } from '../models/User.js';

const signupSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters'),
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(80, 'Name must be at most 80 characters'),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(1, 'Password is required').max(128),
});

function formatZodError(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));
}

export function createAuthRouter({ env, rateLimitMax = 300, rateLimitWindowMs = 60_000 }) {
  const router = express.Router();

  // Generous per-IP limit so 50+ test users from one IP are never blocked.
  const authLimiter = createRateLimiter({
    windowMs: rateLimitWindowMs,
    max: rateLimitMax,
    message: 'Too many auth attempts, please try again later',
  });

  router.use(authLimiter);

  router.post('/signup', async (req, res, next) => {
    try {
      const parsed = signupSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: 'Invalid input',
          details: formatZodError(parsed.error),
        });
      }

      // Unknown fields (including any client-supplied `role`) are stripped by zod.
      const { email, password, name } = parsed.data;
      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

      const user = await User.create({
        email,
        passwordHash,
        name,
        role: 'fan',
      });

      const token = signToken(user, env);
      return res.status(201).json({
        token,
        user: toPublicUser(user),
      });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({ error: 'Email is already registered' });
      }
      return next(err);
    }
  });

  router.post('/login', async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: 'Invalid input',
          details: formatZodError(parsed.error),
        });
      }

      const { email, password } = parsed.data;
      const user = await User.findOne({ email });
      if (!user) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const ok = await bcrypt.compare(password, user.passwordHash);
      if (!ok) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const token = signToken(user, env);
      return res.json({
        token,
        user: toPublicUser(user),
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
