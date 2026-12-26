import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { loadEnv } from './config/env.js';
import { connectDb, disconnectDb } from './db/connect.js';
import { seedAdmin } from './db/seedAdmin.js';
import { createApp } from './app.js';
import { createWsHub } from './ws/hub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

dotenv.config({ path: path.join(rootDir, '.env') });

async function main() {
  const env = loadEnv(process.env);

  if (!env.llmEnabled) {
    console.warn(
      '[warn] LLM env vars (LLM_PROVIDER, LLM_API_KEY, LLM_MODEL) are not fully configured. ' +
        'Falling back to template commentary, local moderation list, and keyword intent matching for Ask.'
    );
  }

  await connectDb(env.MONGODB_URI);
  console.log('[db] Connected to MongoDB');

  const adminResult = await seedAdmin(env);
  if (adminResult.seeded) {
    console.log(
      `[auth] Admin account ${adminResult.created ? 'created' : 'verified'}: ${adminResult.email}`
    );
  }

  const clientDistPath = path.join(rootDir, 'client', 'dist');
  const app = createApp({ env, clientDistPath });
  const server = http.createServer(app);
  const wsHub = createWsHub({ server, path: '/ws' });

  server.listen(env.PORT, '0.0.0.0', () => {
    console.log(`[server] Listening on http://0.0.0.0:${env.PORT} (${env.NODE_ENV})`);
  });

  const shutdown = async (signal) => {
    console.log(`[server] Received ${signal}, shutting down...`);
    await wsHub.close();
    server.close(async () => {
      await disconnectDb();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal]', err.message);
  process.exit(1);
});
