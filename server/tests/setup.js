import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const LOCAL_TEST_URI = 'mongodb://127.0.0.1:27017/krikbuzz_test';
let mongoServer;
let externalUri = null;

async function tryConnect(uri, timeoutMS) {
  mongoose.set('strictQuery', true);
  try {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: timeoutMS,
      connectTimeoutMS: timeoutMS,
    });
    return true;
  } catch {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect().catch(() => {});
    }
    return false;
  }
}

export async function startTestDb() {
  // Prefer an explicitly configured test database, then a locally running
  // MongoDB service (works offline), then fall back to mongodb-memory-server.
  if (process.env.MONGODB_TEST_URI) {
    if (!(await tryConnect(process.env.MONGODB_TEST_URI, 5000))) {
      throw new Error('MONGODB_TEST_URI is set but not reachable');
    }
    externalUri = process.env.MONGODB_TEST_URI;
    return externalUri;
  }

  if (await tryConnect(LOCAL_TEST_URI, 1200)) {
    externalUri = LOCAL_TEST_URI;
    return externalUri;
  }

  mongoServer = await MongoMemoryServer.create();
  const uri = mongoServer.getUri();
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  return uri;
}

export async function clearTestDb() {
  if (mongoose.connection.readyState !== 1) return;
  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({});
  }
}

export async function stopTestDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (externalUri === LOCAL_TEST_URI) {
    externalUri = null;
    const cleanup = await mongoose.createConnection(LOCAL_TEST_URI).asPromise().catch(() => null);
    if (cleanup) {
      await cleanup.dropDatabase().catch(() => {});
      await cleanup.close().catch(() => {});
    }
  } else {
    externalUri = null;
  }
  if (mongoServer) {
    await mongoServer.stop();
    mongoServer = undefined;
  }
}
