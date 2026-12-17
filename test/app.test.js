import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../app.js';

function createFakeFirestore() {
  const store = new Map();
  return {
    store,
    collection(colName) {
      return {
        doc(docId) {
          const key = `${colName}/${docId}`;
          return {
            async get() {
              if (!store.has(key)) return { exists: false, data: () => undefined };
              return { exists: true, data: () => structuredClone(store.get(key)) };
            },
            async set(value) {
              store.set(key, structuredClone(value));
            }
          };
        }
      };
    }
  };
}

describe('studio-backend', () => {
  const PIN = 'secret-pin-1234';
  const API_KEY = 'fake-gemini-key-xyz';
  let server;
  let baseUrl;
  let firestore;
  let lastFetchCall;
  let nextFetchHandler;

  before(async () => {
    firestore = createFakeFirestore();
    const fetchImpl = async (url, init) => {
      lastFetchCall = { url, init };
      if (nextFetchHandler) {
        const handler = nextFetchHandler;
        nextFetchHandler = null;
        return handler(url, init);
      }
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hallo' }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }
      );
    };

    const app = createApp({
      pin: PIN,
      geminiApiKey: API_KEY,
      firestore,
      fetchImpl,
      geminiTimeoutMs: 150
    });

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('rejects requests with missing or wrong x-app-pin', async () => {
    const noPin = await fetch(`${baseUrl}/health`);
    assert.equal(noPin.status, 401);

    const wrongPin = await fetch(`${baseUrl}/api/sync/deutsch`, {
      headers: { 'x-app-pin': 'wrong' }
    });
    assert.equal(wrongPin.status, 401);

    const okPin = await fetch(`${baseUrl}/health`, {
      headers: { 'x-app-pin': PIN }
    });
    assert.equal(okPin.status, 200);
    assert.deepEqual(await okPin.json(), { ok: true });
    assert.equal(okPin.headers.get('x-powered-by'), null);
  });

  it('allows CORS preflight for GitHub Pages and localhost without PIN, rejects other origins', async () => {
    const prod = await fetch(`${baseUrl}/api/gemini`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://solartize.github.io',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-app-pin'
      }
    });
    assert.equal(prod.status, 204);
    assert.equal(prod.headers.get('access-control-allow-origin'), 'https://solartize.github.io');

    const local = await fetch(`${baseUrl}/api/gemini`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5500',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(local.status, 204);
    assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:5500');

    const evil = await fetch(`${baseUrl}/api/gemini`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost.evil.com',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);

    const evilSub = await fetch(`${baseUrl}/api/gemini`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://solartize.github.io.evil.com',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(evilSub.headers.get('access-control-allow-origin'), null);
  });

  it('proxies POST /api/gemini with default model and passes x-goog-api-key header', async () => {
    const payload = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
    const res = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ payload })
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.candidates[0].content.parts[0].text, 'Hallo');
    assert.equal(
      lastFetchCall.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent'
    );
    assert.equal(lastFetchCall.init.headers['x-goog-api-key'], API_KEY);
    assert.equal(lastFetchCall.url.includes(API_KEY), false);
    assert.deepEqual(JSON.parse(lastFetchCall.init.body), payload);
  });

  it('proxies POST /api/gemini when frontend sends contents directly', async () => {
    const directBody = {
      model: 'gemini-3.8-flash',
      contents: [{ role: 'user', parts: [{ text: 'Hallo' }] }],
      systemInstruction: { parts: [{ text: 'You are a tutor.' }] },
      generationConfig: { temperature: 0.3 },
      safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
      tools: [{ googleSearch: {} }],
      cachedContent: 'cachedContents/abc',
      ignoredField: 'should-not-forward'
    };

    const res = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify(directBody)
    });

    assert.equal(res.status, 200);
    assert.equal(
      lastFetchCall.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'
    );
    const forwarded = JSON.parse(lastFetchCall.init.body);
    assert.deepEqual(forwarded, {
      contents: directBody.contents,
      systemInstruction: directBody.systemInstruction,
      generationConfig: directBody.generationConfig,
      safetySettings: directBody.safetySettings,
      tools: directBody.tools,
      cachedContent: directBody.cachedContent
    });

    // Supports model from query string when omitted in body.
    const queryRes = await fetch(`${baseUrl}/api/gemini?model=gemini-3.8-flash`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] })
    });
    assert.equal(queryRes.status, 200);
    assert.equal(
      lastFetchCall.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'
    );

    // Falls back to default model when omitted in both body and query.
    const defaultRes = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ contents: { role: 'user', parts: [{ text: 'Single object' }] } })
    });
    assert.equal(defaultRes.status, 200);
    assert.equal(
      lastFetchCall.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent'
    );
  });

  it('validates Gemini model name and payload', async () => {
    const badModel = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ model: '../files', payload: { contents: [] } })
    });
    assert.equal(badModel.status, 400);

    const badQueryModel = await fetch(`${baseUrl}/api/gemini?model=../files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ contents: [] })
    });
    assert.equal(badQueryModel.status, 400);

    const missingPayload = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ model: 'gemini-3.8-flash' })
    });
    assert.equal(missingPayload.status, 400);

    const invalidPayload = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ payload: 'not-an-object' })
    });
    assert.equal(invalidPayload.status, 400);

    const invalidContents = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ contents: 'not-an-object' })
    });
    assert.equal(invalidContents.status, 400);
  });

  it('forwards Gemini upstream error status/JSON and handles timeouts', async () => {
    nextFetchHandler = async () =>
      new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' }
      });

    const rateLimited = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ model: 'gemini-3.8-flash', payload: { contents: [] } })
    });
    assert.equal(rateLimited.status, 429);
    assert.equal((await rateLimited.json()).error.message, 'Quota exceeded');

    nextFetchHandler = async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const timedOut = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ payload: { contents: [] } })
    });
    assert.equal(timedOut.status, 504);
  });

  it('returns exists: false before first sync and rejects unknown apps', async () => {
    const empty = await fetch(`${baseUrl}/api/sync/deutsch`, {
      headers: { 'x-app-pin': PIN }
    });
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), {
      app: 'deutsch',
      exists: false,
      updatedAt: null,
      data: null
    });

    const invalid = await fetch(`${baseUrl}/api/sync/japanese`, {
      headers: { 'x-app-pin': PIN }
    });
    assert.equal(invalid.status, 400);

    const emptyStem = await fetch(`${baseUrl}/api/sync/stem`, {
      headers: { 'x-app-pin': PIN }
    });
    assert.equal(emptyStem.status, 200);
    assert.deepEqual(await emptyStem.json(), {
      app: 'stem',
      exists: false,
      updatedAt: null,
      data: null
    });
  });

  it('saves and loads stem progress for both flat and wrapped { data } payloads', async () => {
    const stemProgress = {
      completedChapters: ['math-ch1'],
      wrongAnswers: [{ questionId: 'q1', subjectId: 'math', chapterId: 'math-ch1' }],
      savedQuestions: [{ questionId: 'q2', subjectId: 'phys', chapterId: 'phys-ch1', savedAt: '2026-12-17T00:00:00.000Z' }],
      skippedQuestions: [],
      masteredFormulas: ['f1'],
      flashcardProgress: { v1: 'mastered', v2: 'review' },
      quizStats: { correctQuestions: ['q3'], completedProcessTasks: ['t1'] }
    };

    const postFlat = await fetch(`${baseUrl}/api/sync/stem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify(stemProgress)
    });
    assert.equal(postFlat.status, 200);
    const savedFlat = await postFlat.json();
    assert.equal(savedFlat.ok, true);
    assert.equal(savedFlat.app, 'stem');
    assert.ok(!Number.isNaN(Date.parse(savedFlat.updatedAt)));

    const getFlat = await (await fetch(`${baseUrl}/api/sync/stem`, { headers: { 'x-app-pin': PIN } })).json();
    assert.equal(getFlat.app, 'stem');
    assert.equal(getFlat.exists, true);
    assert.equal(getFlat.updatedAt, savedFlat.updatedAt);
    assert.deepEqual(getFlat.data, { ...stemProgress, updatedAt: savedFlat.updatedAt });
    assert.deepEqual(firestore.store.get('studio_sync/stem'), {
      app: 'stem',
      updatedAt: savedFlat.updatedAt,
      data: { ...stemProgress, updatedAt: savedFlat.updatedAt }
    });

    const updatedProgress = {
      ...stemProgress,
      completedChapters: ['math-ch1', 'math-ch2'],
      flashcardProgress: { v1: 'mastered' }
    };
    const postWrapped = await fetch(`${baseUrl}/api/sync/stem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ data: updatedProgress })
    });
    assert.equal(postWrapped.status, 200);
    const savedWrapped = await postWrapped.json();
    assert.equal(savedWrapped.ok, true);
    assert.equal(savedWrapped.app, 'stem');

    const getWrapped = await (await fetch(`${baseUrl}/api/sync/stem`, { headers: { 'x-app-pin': PIN } })).json();
    assert.deepEqual(getWrapped.data, { ...updatedProgress, updatedAt: savedWrapped.updatedAt });

    const invalidStemCases = [
      [],
      {},
      { vocab: [], grammar: [] },
      { data: null },
      { data: [] },
      { data: {} },
      { completedChapters: 'not-an-array' },
      { flashcardProgress: [] },
      { data: { quizStats: 'bad' } }
    ];
    for (const payload of invalidStemCases) {
      const res = await fetch(`${baseUrl}/api/sync/stem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
        body: JSON.stringify(payload)
      });
      assert.equal(res.status, 400, `Expected 400 for stem payload: ${JSON.stringify(payload)}`);
    }
  });

  it('saves and loads deutsch and chinese payloads with server updatedAt and full replace', async () => {
    const deutschData = {
      version: 2,
      topics: ['Essen & Trinken'],
      vocab: [{ id: 'v_1', article: 'das', word: 'Brot', meaning: 'bánh mì', srsLevel: 1 }],
      grammar: [{ id: 'g_1', title: 'Akkusativ', examples: ['Ich esse Brot.'] }],
      customVerbSets: [{ id: 'vs_1', name: 'Test', verbs: ['sein'], rows: { ich: ['bin'] } }],
      tableScores: { t1: { correct: 5, total: 5, pct: 100 } },
      stats: { streak: 3, dailyGoal: 20 },
      aiErrorLogs: []
    };

    const postDe = await fetch(`${baseUrl}/api/sync/deutsch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify(deutschData)
    });
    assert.equal(postDe.status, 200);
    const savedDe = await postDe.json();
    assert.equal(savedDe.ok, true);
    assert.equal(savedDe.app, 'deutsch');
    assert.ok(!Number.isNaN(Date.parse(savedDe.updatedAt)));

    const getDe = await fetch(`${baseUrl}/api/sync/deutsch`, {
      headers: { 'x-app-pin': PIN }
    });
    const loadedDe = await getDe.json();
    assert.equal(loadedDe.exists, true);
    assert.equal(loadedDe.updatedAt, savedDe.updatedAt);
    assert.equal(loadedDe.data.vocab[0].word, 'Brot');
    assert.deepEqual(loadedDe.data.tableScores, deutschData.tableScores);

    // Replace without old tableScores key to confirm deleted keys are removed.
    const postDe2 = await fetch(`${baseUrl}/api/sync/deutsch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ ...deutschData, tableScores: {} })
    });
    assert.equal(postDe2.status, 200);
    const getDe2 = await (await fetch(`${baseUrl}/api/sync/deutsch`, { headers: { 'x-app-pin': PIN } })).json();
    assert.deepEqual(getDe2.data.tableScores, {});

    const chineseData = {
      version: 1,
      exportedAt: '2026-12-16T10:00:00.000Z',
      vocab: [{ id: 'v_1', hanzi: '学习', pinyin: 'xuéxí', meaning: 'học tập', repetitions: 2 }],
      grammar: [{ id: 'g_1', name: 'Vì... nên...', formula: '因为...所以...', sentences: [] }],
      topics: ['Học tập'],
      dailyStats: { date: '2026-12-16', count: 10, goal: 20, streak: 2, history: { '2026-12-16': 10 } }
    };
    const postZh = await fetch(`${baseUrl}/api/sync/chinese`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify(chineseData)
    });
    assert.equal(postZh.status, 200);
    const getZh = await (await fetch(`${baseUrl}/api/sync/chinese`, { headers: { 'x-app-pin': PIN } })).json();
    assert.equal(getZh.data.vocab[0].hanzi, '学习');
    assert.equal(getZh.data.dailyStats.streak, 2);
  });

  it('rejects invalid or oversized sync payloads cleanly', async () => {
    const bad = await fetch(`${baseUrl}/api/sync/chinese`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ vocab: 'not-an-array', grammar: [] })
    });
    assert.equal(bad.status, 400);

    const malformed = await fetch(`${baseUrl}/api/sync/chinese`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: '{bad json'
    });
    assert.equal(malformed.status, 400);

    const huge = await fetch(`${baseUrl}/api/sync/deutsch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': PIN },
      body: JSON.stringify({ vocab: [{ word: 'a'.repeat(950 * 1024) }], grammar: [] })
    });
    assert.equal(huge.status, 413);
  });
});
