import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { composeServer } from './compose.js';
import { loadEnv } from './config/env.js';
import { connectDb, disconnectDb } from './db/connect.js';
import { seedAdmin } from './db/seedAdmin.js';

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

  console.log('[db] Connecting to MongoDB...');
  await connectDb(env.MONGODB_URI, {
    serverSelectionTimeoutMS: env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
  });
  console.log('[db] Connected to MongoDB');

  const adminResult = await seedAdmin(env);
  if (adminResult.seeded) {
    console.log(
      `[auth] Admin account ${adminResult.created ? 'created' : 'verified'}: ${adminResult.email}`
    );
  }

  const clientDistPath = path.join(rootDir, 'client', 'dist');
  const composed = composeServer({ env, clientDistPath });
  await composed.init();
  composed.start();

  composed.server.listen(env.PORT, '0.0.0.0', () => {
    console.log(`[server] Listening on http://0.0.0.0:${env.PORT} (${env.NODE_ENV})`);
  });

  const shutdown = async (signal) => {
    console.log(`[server] Received ${signal}, shutting down...`);
    await composed.close();
    await disconnectDb();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal]', err.message);
  process.exit(1);
});
