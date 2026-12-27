import mongoose from 'mongoose';

function redactUri(uri) {
  return String(uri || '').replace(/\/\/[^@/]*@/, '//***:***@');
}

/**
 * Connect to MongoDB with bounded timeouts so a bad/unreachable URI fails fast
 * with an actionable error instead of hanging indefinitely.
 */
export async function connectDb(
  uri,
  { serverSelectionTimeoutMS = Number(process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS) || 8000 } = {}
) {
  mongoose.set('strictQuery', true);
  try {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS,
      connectTimeoutMS: Math.min(serverSelectionTimeoutMS, 10000),
    });
    return mongoose.connection;
  } catch (err) {
    const wrapped = new Error(
      `Could not connect to MongoDB at ${redactUri(uri)} within ${serverSelectionTimeoutMS}ms: ${err.message}. ` +
        'Check that MongoDB is running (for local dev: mongodb://127.0.0.1:27017/krikbuzz) and that MONGODB_URI is correct.'
    );
    wrapped.cause = err;
    throw wrapped;
  }
}

export async function disconnectDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
