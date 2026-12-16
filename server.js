import { Firestore } from '@google-cloud/firestore';
import { createApp, DEFAULT_COLLECTION } from './app.js';

const PORT = Number(process.env.PORT) || 8080;
const APP_PIN = (process.env.APP_PIN || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const FIRESTORE_COLLECTION = (process.env.FIRESTORE_COLLECTION || DEFAULT_COLLECTION).trim() || DEFAULT_COLLECTION;

if (!APP_PIN) {
  console.error('Missing required environment variable: APP_PIN');
  process.exit(1);
}
if (!GEMINI_API_KEY) {
  console.error('Missing required environment variable: GEMINI_API_KEY');
  process.exit(1);
}

// Uses Application Default Credentials automatically on Google Cloud Run.
const firestore = new Firestore({ ignoreUndefinedProperties: true });

const app = createApp({
  pin: APP_PIN,
  geminiApiKey: GEMINI_API_KEY,
  firestore,
  collectionName: FIRESTORE_COLLECTION
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`studio-backend listening on port ${PORT}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  server.close(async () => {
    await firestore.terminate().catch(() => {});
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
