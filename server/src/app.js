import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { createAskRouter } from './routes/ask.js';
import { createAuthRouter } from './routes/auth.js';
import { createChatRouter } from './routes/chat.js';
import { createMatchesRouter } from './routes/matches.js';
import { createPredictionRouter } from './routes/predictions.js';
import { normalizeOrigin, resolveAllowedOrigins } from './config/origins.js';

export function createApp({
  env,
  clientDistPath,
  authRateLimit,
  matchesOptions,
  predictionService,
  chatOptions,
  askOptions,
} = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  // API responses are consumed by the Vercel frontend when split-deployed;
  // CORS still restricts which origins may read them.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

  const allowedOrigins = resolveAllowedOrigins(env);
  if (allowedOrigins.size > 0) {
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && allowedOrigins.has(normalizeOrigin(origin))) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        if (req.method === 'OPTIONS') return res.sendStatus(204);
      }
      return next();
    });
  }

  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  if (env) {
    app.use('/api/auth', createAuthRouter({ env, ...authRateLimit }));
  }

  if (env && matchesOptions) {
    app.use('/api', createMatchesRouter({ env, ...matchesOptions }));
  }

  if (env && predictionService) {
    app.use('/api', createPredictionRouter({ env, predictionService }));
  }

  if (env && chatOptions) {
    app.use('/api', createChatRouter({ env, ...chatOptions }));
  }

  if (env && askOptions) {
    app.use('/api', createAskRouter({ env, ...askOptions }));
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  if (clientDistPath && fs.existsSync(clientDistPath)) {
    const indexHtml = path.join(clientDistPath, 'index.html');
    app.use(express.static(clientDistPath));

    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        return next();
      }
      res.sendFile(indexHtml);
    });
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    const status = err.status || 500;
    const message =
      status >= 500 && env?.NODE_ENV === 'production'
        ? 'Internal server error'
        : err.message || 'Internal server error';
    res.status(status).json({ error: message });
  });

  return app;
}
