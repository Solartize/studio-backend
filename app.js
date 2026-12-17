import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';

export const ALLOWED_APPS = new Set(['deutsch', 'chinese', 'stem']);
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_COLLECTION = 'studio_sync';
export const MAX_SYNC_BYTES = 900 * 1024; // Margin under Firestore's 1 MiB document limit

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const MODEL_NAME_REGEX = /^[a-zA-Z0-9._-]{1,100}$/;
const PROD_ORIGIN = 'https://solartize.github.io';
const LOCALHOST_ORIGIN_REGEX = /^http:\/\/localhost(:\d+)?$/;
const DEFAULT_GEMINI_TIMEOUT_MS = 55_000;
const DIRECT_GEMINI_PAYLOAD_KEYS = [
  'contents',
  'systemInstruction',
  'generationConfig',
  'safetySettings',
  'tools',
  'cachedContent'
];
const STEM_ARRAY_KEYS = [
  'completedChapters',
  'wrongAnswers',
  'savedQuestions',
  'skippedQuestions',
  'masteredFormulas'
];
const STEM_OBJECT_KEYS = ['flashcardProgress', 'quizStats'];
const STEM_PROGRESS_KEYS = [...STEM_ARRAY_KEYS, ...STEM_OBJECT_KEYS];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  return origin === PROD_ORIGIN || LOCALHOST_ORIGIN_REGEX.test(origin);
}

function pinMatches(provided, expected) {
  if (typeof provided !== 'string' || !provided || !expected) return false;
  const providedHash = crypto.createHash('sha256').update(provided).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function validateSyncPayload(appName, body) {
  if (!isPlainObject(body)) {
    return 'Request body must be a JSON object.';
  }

  if (appName === 'stem') {
    const hasProgressKey = STEM_PROGRESS_KEYS.some((key) => body[key] !== undefined);
    if (!hasProgressKey) {
      return `Payload must contain at least one STEM progress field (${STEM_PROGRESS_KEYS.join(', ')}).`;
    }
    for (const key of STEM_ARRAY_KEYS) {
      if (body[key] !== undefined && !Array.isArray(body[key])) {
        return `"${key}" must be an array.`;
      }
    }
    for (const key of STEM_OBJECT_KEYS) {
      if (body[key] !== undefined && !isPlainObject(body[key])) {
        return `"${key}" must be an object.`;
      }
    }
    return null;
  }

  if (!Array.isArray(body.vocab) || !Array.isArray(body.grammar)) {
    return 'Payload must contain "vocab" and "grammar" arrays.';
  }
  if (body.topics !== undefined && !Array.isArray(body.topics)) {
    return '"topics" must be an array.';
  }

  if (appName === 'deutsch') {
    if (body.customVerbSets !== undefined && !Array.isArray(body.customVerbSets)) {
      return '"customVerbSets" must be an array.';
    }
    if (body.aiErrorLogs !== undefined && !Array.isArray(body.aiErrorLogs)) {
      return '"aiErrorLogs" must be an array.';
    }
    if (body.tableScores !== undefined && !isPlainObject(body.tableScores)) {
      return '"tableScores" must be an object.';
    }
    if (body.stats !== undefined && body.stats !== null && !isPlainObject(body.stats)) {
      return '"stats" must be an object or null.';
    }
  } else if (appName === 'chinese') {
    if (body.dailyStats !== undefined && body.dailyStats !== null && !isPlainObject(body.dailyStats)) {
      return '"dailyStats" must be an object or null.';
    }
  }

  return null;
}

function sanitizeMessage(message, secret) {
  const text = String(message || 'Unknown error');
  return secret ? text.split(secret).join('[REDACTED]') : text;
}

export function createApp({
  pin,
  geminiApiKey,
  firestore,
  collectionName = DEFAULT_COLLECTION,
  fetchImpl = globalThis.fetch,
  geminiTimeoutMs = DEFAULT_GEMINI_TIMEOUT_MS
} = {}) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Run CORS before PIN auth so browser OPTIONS preflights can succeed without x-app-pin.
  app.use(
    cors({
      origin(origin, callback) {
        callback(null, isAllowedOrigin(origin));
      },
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'x-app-pin'],
      maxAge: 86400
    })
  );

  app.use((req, res, next) => {
    if (!pin) {
      return res.status(503).json({ error: 'Server authentication is not configured.' });
    }
    const providedPin = req.get('x-app-pin');
    if (!pinMatches(providedPin, pin)) {
      return res.status(401).json({ error: 'Unauthorized: invalid or missing x-app-pin.' });
    }
    return next();
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Allow up to 15 MB for inline base64 audio used by pronunciation evaluation.
  const geminiJsonParser = express.json({ limit: '15mb' });
  app.post('/api/gemini', geminiJsonParser, async (req, res) => {
    if (!geminiApiKey) {
      return res.status(503).json({ error: { message: 'Gemini API key is not configured.' } });
    }
    if (!isPlainObject(req.body)) {
      return res.status(400).json({ error: { message: 'Request body must be a JSON object.' } });
    }

    let payload;
    let rawModel;

    if (req.body.payload !== undefined) {
      if (!isPlainObject(req.body.payload)) {
        return res.status(400).json({ error: { message: '"payload" must be a JSON object.' } });
      }
      payload = req.body.payload;
      rawModel = req.body.model;
    } else if (req.body.contents !== undefined) {
      if (typeof req.body.contents !== 'object' || req.body.contents === null) {
        return res.status(400).json({ error: { message: '"contents" must be a JSON array or object.' } });
      }
      payload = {};
      for (const key of DIRECT_GEMINI_PAYLOAD_KEYS) {
        if (req.body[key] !== undefined) {
          payload[key] = req.body[key];
        }
      }
      const bodyModel = req.body.model;
      const hasBodyModel = bodyModel !== undefined && bodyModel !== null && String(bodyModel).trim() !== '';
      rawModel = hasBodyModel ? bodyModel : req.query.model;
    } else {
      return res.status(400).json({
        error: { message: 'Request body must include "payload" or "contents".' }
      });
    }

    if (rawModel !== undefined && rawModel !== null && typeof rawModel !== 'string') {
      return res.status(400).json({ error: { message: 'Invalid Gemini model name.' } });
    }

    const model =
      rawModel === undefined || rawModel === null || rawModel.trim() === ''
        ? DEFAULT_GEMINI_MODEL
        : rawModel.trim();

    if (!MODEL_NAME_REGEX.test(model) || model.includes('..')) {
      return res.status(400).json({ error: { message: 'Invalid Gemini model name.' } });
    }

    const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), geminiTimeoutMs);

    try {
      const upstreamRes = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiApiKey
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      const rawText = await upstreamRes.text();
      const contentType = upstreamRes.headers?.get?.('content-type') || '';

      if (contentType.toLowerCase().includes('application/json')) {
        return res.status(upstreamRes.status).type('application/json').send(rawText);
      }

      try {
        JSON.parse(rawText);
        return res.status(upstreamRes.status).type('application/json').send(rawText);
      } catch {
        return res.status(upstreamRes.status >= 400 ? upstreamRes.status : 502).json({
          error: { message: 'Upstream Gemini API returned a non-JSON response.' }
        });
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        return res.status(504).json({ error: { message: 'Gemini API request timed out.' } });
      }
      console.error('[gemini] Upstream error:', sanitizeMessage(err?.message, geminiApiKey));
      return res.status(502).json({ error: { message: 'Failed to reach Gemini API.' } });
    } finally {
      clearTimeout(timer);
    }
  });

  app.get('/api/sync/:app', async (req, res, next) => {
    const appName = req.params.app;
    if (!ALLOWED_APPS.has(appName)) {
      return res.status(400).json({ error: 'Invalid app. Expected "deutsch", "chinese", or "stem".' });
    }

    try {
      const snapshot = await firestore.collection(collectionName).doc(appName).get();
      if (!snapshot.exists) {
        return res.json({ app: appName, exists: false, updatedAt: null, data: null });
      }
      const doc = snapshot.data() || {};
      return res.json({
        app: appName,
        exists: true,
        updatedAt: doc.updatedAt || null,
        data: doc.data ?? null
      });
    } catch (err) {
      return next(err);
    }
  });

  const syncJsonParser = express.json({ limit: '2mb' });
  app.post('/api/sync/:app', syncJsonParser, async (req, res, next) => {
    const appName = req.params.app;
    if (!ALLOWED_APPS.has(appName)) {
      return res.status(400).json({ error: 'Invalid app. Expected "deutsch", "chinese", or "stem".' });
    }

    let syncPayload = req.body;
    if (appName === 'stem') {
      if (!isPlainObject(req.body)) {
        return res.status(400).json({ error: 'Request body must be a JSON object.' });
      }
      if (req.body.data !== undefined) {
        if (!isPlainObject(req.body.data)) {
          return res.status(400).json({ error: '"data" must be a JSON object.' });
        }
        syncPayload = req.body.data;
      }
    }

    const validationError = validateSyncPayload(appName, syncPayload);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const updatedAt = new Date().toISOString();
    const record = {
      app: appName,
      updatedAt,
      data: {
        ...syncPayload,
        updatedAt
      }
    };

    const byteSize = Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (byteSize > MAX_SYNC_BYTES) {
      return res.status(413).json({
        error: 'Sync data exceeds the maximum supported size (close to Firestore 1 MiB document limit).'
      });
    }

    try {
      // Full replace so deleted vocab/grammar entries or tableScores do not linger.
      await firestore.collection(collectionName).doc(appName).set(record);
      return res.json({ ok: true, app: appName, updatedAt });
    } catch (err) {
      if (err?.code === 3 || err?.code === 'invalid-argument') {
        const msg = String(err?.message || '').toLowerCase();
        if (msg.includes('size') || msg.includes('maximum')) {
          return res.status(413).json({
            error: 'Sync data exceeds Firestore 1 MiB document limit.'
          });
        }
        return res.status(400).json({ error: 'Sync data contains unsupported Firestore values.' });
      }
      return next(err);
    }
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request payload is too large.' });
    }
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Malformed JSON body.' });
    }
    console.error('[server] Unhandled error:', sanitizeMessage(err?.message, geminiApiKey));
    return res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}
